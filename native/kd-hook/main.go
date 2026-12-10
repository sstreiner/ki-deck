// kd-hook forwards one Kiro hook event (JSON on stdin) to the ki-deck bridge.
//
//	kd-hook observe            Report only. Prints nothing and always exits 0.
//	kd-hook gate <category>    PreToolUse gate for shell, write or mcp.
//	kd-hook version            Prints the version (for `ki-deck doctor`).
//	kd-hook endpoint           Prints the bridge address it talks to.
//	kd-hook _idle              Windows: milliseconds since the last input (for the plugin).
//	kd-hook _dialog T M S      Windows: asks question M titled T; prints yes, no, or later after S seconds.
//
// Gate decisions, in order:
//  1. Lockdown file present          -> deny (works even when Stream Deck is not running)
//  2. Category not gated             -> exit 0: Kiro decides exactly as it would without us
//  3. Bridge allows or denies        -> exit 0, or exit 2 with the reason for the agent
//  4. Bridge unreachable or timeout  -> "ask": Kiro shows its own approval prompt
//
// Never fails open: no path here allows more than Kiro's own permission rules do.
//
// Kiro runs a tool call's hooks one after another and waits for each, so this program is on
// the agent's critical path: a category that is not gated costs one file read, and nothing
// starts another process.
package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"
)

// Set at build time: -ldflags "-X main.version=0.14.0".
var version = "dev"

var (
	// Observers never wait long: they only report.
	observeTimeout = 1 * time.Second
	// Kiro's hook timeout for gates is 600 s; answer before it does.
	gateTimeout = 590 * time.Second
)

const (
	// File writes carry the whole file in tool_input; the bridge refuses more than 8 MB anyway.
	maxEvent = 16 << 20

	lockdownReason = "Blocked by Stream Deck lockdown. Stop, tell the user, and do not retry until they lift it."
)

// sys is what the hook needs from the machine, so tests can replace all of it.
type sys struct {
	args   []string
	getenv func(string) string
	home   string
	goos   string // the transport: socket or named pipe
	// Whose rules tell an IDE harness from a CLI one; the same as goos, except in test builds.
	originOS string
	stdin    io.Reader
	stdout   io.Writer
	stderr   io.Writer
	ppid     int
	procs    procTable
	dial     func(endpoint string, timeout time.Duration) (io.ReadWriteCloser, error)
}

func main() {
	home, _ := os.UserHomeDir()
	s := &sys{
		args:     os.Args[1:],
		getenv:   os.Getenv,
		home:     home,
		goos:     runtime.GOOS,
		originOS: originOS(),
		stdin:    os.Stdin,
		stdout:   os.Stdout,
		stderr:   os.Stderr,
		ppid:     os.Getppid(),
		procs:    systemProcs(),
		dial:     dial,
	}
	os.Exit(run(s))
}

// run returns the exit code Kiro sees.
func run(s *sys) int {
	mode, category := "observe", ""
	if len(s.args) > 0 {
		mode = s.args[0]
	}
	if len(s.args) > 1 {
		category = s.args[1]
	}
	base := s.getenv("KI_DECK_HOME")
	if base == "" {
		base = filepath.Join(s.home, ".ki-deck")
	}

	switch mode {
	case "version", "--version":
		fmt.Fprintln(s.stdout, version)
		return 0
	case "endpoint":
		fmt.Fprintln(s.stdout, endpointFor(base, s.goos))
		return 0
	case "_idle", "_dialog":
		return helper(s, mode)
	case "observe":
	case "gate":
		// Gate checks first: a category that is not gated costs no connection at all.
		switch category {
		case "shell", "write", "mcp":
		default:
			return pass(s)
		}
		if exists(filepath.Join(base, "lockdown")) {
			return deny(s, lockdownReason)
		}
		if !isGated(filepath.Join(base, "gated"), category) {
			return pass(s)
		}
	default:
		return pass(s)
	}

	event, _ := io.ReadAll(io.LimitReader(s.stdin, maxEvent))
	drain(s)
	rules := s.originOS
	if rules == "" {
		rules = s.goos
	}
	o := resolveOrigin(rules, s.getenv, s.ppid, s.procs)
	headers := o.headers(s.getenv)
	headers = append([][2]string{{"X-KD-Mode", mode}, {"X-KD-Category", category}}, headers...)
	endpoint := endpointFor(base, s.goos)

	if mode == "observe" {
		// Marker so `ki-deck doctor` can prove Kiro calls the hooks on each surface.
		if f, err := os.Create(filepath.Join(base, "run", "seen-"+o.surface)); err == nil {
			f.Close()
		}
		post(s, endpoint, headers, event, observeTimeout)
		return 0 // observers never influence Kiro
	}

	status, body := post(s, endpoint, headers, event, gateTimeout)
	switch status {
	case 200: // allowed (no body), or the bridge's own "ask" answer: Kiro continues its evaluation
		s.stdout.Write(body)
		return 0
	case 403: // denied: Kiro blocks the tool and passes the reason to the agent
		s.stderr.Write(body)
		return 2
	default:
		return ask(s, fmt.Sprintf("Stream Deck did not answer (HTTP %03d). Decide in Kiro.", status))
	}
}

// drain reads the event to EOF so Kiro never hits a broken pipe on large payloads.
func drain(s *sys) {
	io.Copy(io.Discard, s.stdin)
}

func pass(s *sys) int {
	drain(s)
	return 0
}

func deny(s *sys, reason string) int {
	drain(s)
	fmt.Fprintln(s.stderr, reason)
	return 2
}

// ask hands the decision to Kiro's own approval prompt.
func ask(s *sys, reason string) int {
	drain(s)
	type decision struct {
		PermissionDecision       string `json:"permissionDecision"`
		PermissionDecisionReason string `json:"permissionDecisionReason"`
	}
	var out bytes.Buffer
	enc := json.NewEncoder(&out)
	enc.SetEscapeHTML(false)
	enc.Encode(struct {
		HookSpecificOutput decision `json:"hookSpecificOutput"`
	}{decision{"ask", reason}})
	s.stdout.Write(out.Bytes())
	return 0
}

func exists(path string) bool {
	_, err := os.Lstat(path)
	return err == nil
}

// isGated reads the `gated` file the bridge and the CLI write: one category per line.
func isGated(path, category string) bool {
	data, err := readShared(path)
	if err != nil {
		return false // no file: nothing is gated
	}
	for _, line := range strings.Split(string(data), "\n") {
		if strings.TrimSpace(line) == category {
			return true
		}
	}
	return false
}

// post sends the event and returns the bridge's status and body; status 0 when it did not
// answer in time or could not be reached.
func post(s *sys, endpoint string, headers [][2]string, event []byte, timeout time.Duration) (int, []byte) {
	type result struct {
		status int
		body   []byte
	}
	done := make(chan result, 1)
	go func() {
		conn, err := s.dial(endpoint, timeout)
		if err != nil {
			done <- result{}
			return
		}
		defer conn.Close()
		status, body, err := exchange(conn, "/v1/hook", headers, event)
		if err != nil {
			done <- result{}
			return
		}
		done <- result{status, body}
	}()
	timer := time.NewTimer(timeout)
	defer timer.Stop()
	select {
	case r := <-done:
		return r.status, r.body
	case <-timer.C:
		return 0, nil
	}
}
