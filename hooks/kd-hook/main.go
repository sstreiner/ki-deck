// kd-hook forwards one agent hook event (JSON on stdin) to the ki-deck bridge.
//
//	kd-hook pretool            PreToolUse: reports the call and, when its category is gated, holds
//	                           it for the deck (agents.go has the tool lists). The hook files of
//	                           Claude Code and Copilot use it, and Kiro's since the combined hook.
//	kd-hook observe            Report only. Prints nothing and always exits 0.
//	kd-hook permission         Claude Code's PermissionRequest: its own prompt is about to show.
//	                           The deck shows the same question, and either side answers it (the
//	                           VS Code panel and the terminal both show their prompt meanwhile).
//	kd-hook gate <category>    PreToolUse gate for shell, write or mcp (Kiro hook files before the
//	                           combined hook; kept so chats that loaded them keep working).
//	... --agent kiro|claude|copilot   Whose hook format and rules (default kiro).
//	kd-hook version            Prints the version (for `ki-deck doctor`).
//	kd-hook endpoint           Prints the bridge address it talks to.
//	kd-hook _idle              Windows: milliseconds since the last input (for the plugin).
//	kd-hook _dialog T M S      Windows: asks question M titled T; prints yes, no, or later after S seconds.
//	kd-hook _open TARGET       Windows: opens a file or link in its app (for the plugin, instead of PowerShell).
//	kd-hook _skip              Does nothing: the `exec` of the Copilot hook file's entry for VS Code's
//	                           Local harness, which the Copilot runtime refuses to start
//	                           (copilotHooks in scripts/install/core.mjs).
//
// Every report and gate request leaves a line in ~/.ki-deck/logs/kd-hook.log (trace.go).
//
// Gate decisions, in order:
//  1. Lockdown file present          -> deny (works even when Stream Deck is not running)
//  2. Category not gated             -> no decision: the agent decides exactly as it would without us
//  3. Bridge allows or denies        -> allow, or deny with the reason for the agent
//  4. Bridge unreachable or timeout  -> "ask": the agent shows its own approval prompt
//
// An allow from pretool approves the call (the agent does not ask again); from gate, Kiro's own
// rules continue, as before the combined hook. Never fails open: "allow" comes only from a press
// on the deck, and anything unclear asks.
//
// Agents wait for their hooks, so this program is on the agent's critical path: it starts no
// other process, an ungated call costs two file reads and one short report to the bridge, and
// an old `gate` hook for a category that is not gated costs one file read.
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
	// Claude Code's own prompt in VS Code waits for the user as long as it takes, so the deck holds
	// it as long as its hook may run (8 h in the hook file, permissionHookSeconds in
	// scripts/install/core.mjs). This clock pauses while the Mac sleeps; Claude Code's does not.
	permissionTimeout = 8*time.Hour - 10*time.Second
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
	// For the trace (trace.go): when kd-hook's first line ran (zero in tests, which then keep no
	// times), when the system created the process (zero where unknown), and the steps so far.
	start   time.Time
	created time.Time
	steps   []step
}

func main() {
	start := time.Now()
	home, _ := os.UserHomeDir()
	s := &sys{
		start:    start,
		created:  processCreated(),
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
	os.Exit(safeRun(s))
}

// safeRun is run, except that a crash still answers: a crashing hook blocks the call in
// Copilot, so a gate asks instead and an observer stays silent.
func safeRun(s *sys) (code int) {
	defer func() {
		if recover() != nil {
			agent, args := splitAgent(s.args)
			code = 0
			if len(args) > 0 && (args[0] == "pretool" || args[0] == "gate") {
				code = answer(s.stdout, s.stderr, agent, decision{kind: "ask", reason: "kd-hook failed. Decide in " + appName(agent) + "."})
			}
		}
	}()
	return run(s)
}

// splitAgent takes `--agent <name>` (or `--agent=<name>`) out of the arguments.
func splitAgent(args []string) (string, []string) {
	agent := agentKiro
	var rest []string
	for i := 0; i < len(args); i++ {
		switch {
		case args[i] == "--agent" && i+1 < len(args):
			agent = parseAgent(args[i+1])
			i++
		case strings.HasPrefix(args[i], "--agent="):
			agent = parseAgent(strings.TrimPrefix(args[i], "--agent="))
		default:
			rest = append(rest, args[i])
		}
	}
	return agent, rest
}

// run returns the exit code the agent sees.
func run(s *sys) int {
	agent, args := splitAgent(s.args)
	mode, category := "observe", ""
	if len(args) > 0 {
		mode = args[0]
	}
	if len(args) > 1 {
		category = args[1]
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
	case "_idle", "_dialog", "_open":
		return helper(s, mode)
	case "_tools":
		return printTools(s)
	case "pretool":
		return pretool(s, agent, base)
	case "permission":
		return permission(s, agent, base)
	case "_skip":
		return pass(s) // never report: the same event also reaches the entry that does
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

	t := time.Now()
	event, _ := io.ReadAll(io.LimitReader(s.stdin, maxEvent))
	drain(s)
	s.took("stdin", t)
	t = time.Now()
	o := s.origin(agent)
	s.took("procs", t)
	if o.foreign {
		s.trace(base, agent, o, mode, event, "foreign: another agent ran this hook file, not reported")
		return 0 // another agent ran this hook file: not ours to report
	}
	if mode == "observe" && isProbe(s) {
		return 0 // ki-deck's own usage check: no session for the deck
	}
	if mode == "observe" && o.unattended {
		s.trace(base, agent, o, mode, event, "unattended: started by another Claude Code session, not reported")
		return 0
	}
	headers := o.headers(s.getenv)
	headers = append([][2]string{{"X-KD-Mode", mode}, {"X-KD-Category", category}, {"X-KD-Agent", agent}}, headers...)
	endpoint := endpointFor(base, s.goos)

	if mode == "observe" {
		s.markSeen(base, agent, o)
		status, _, why := post(s, endpoint, headers, event, observeTimeout)
		s.trace(base, agent, o, mode, event, outcome(status, why))
		return 0 // observers never influence the agent
	}

	status, body, why := post(s, endpoint, headers, event, gateTimeout)
	s.trace(base, agent, o, mode+" "+category, event, outcome(status, why))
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

// pretool is the combined PreToolUse hook: one process reports the call and, when a gate or
// lockdown covers it, holds it for the deck. Categories come from the agent's tool list
// (agents.go): a tool known to be harmless always passes; a tool the list does not know is held
// while any gate or lockdown is on, so a new tool cannot slip past them.
func pretool(s *sys, agent, base string) int {
	t := time.Now()
	event, _ := io.ReadAll(io.LimitReader(s.stdin, maxEvent))
	drain(s)
	s.took("stdin", t)
	var ev struct {
		ToolName  string          `json:"tool_name"`
		ToolInput json.RawMessage `json:"tool_input"`
	}
	json.Unmarshal(event, &ev) // unreadable: an unknown tool, held while anything is gated
	category := toolCategory(agent, ev.ToolName, ev.ToolInput)

	t = time.Now()
	o := s.origin(agent)
	s.took("procs", t)
	if o.foreign {
		s.trace(base, agent, o, "pretool", event, "foreign: another agent ran this hook file, not reported")
		return 0
	}
	if category != catPass && exists(filepath.Join(base, "lockdown")) {
		s.trace(base, agent, o, "pretool "+category, event, "denied: lockdown")
		return answer(s.stdout, s.stderr, agent, decision{kind: "deny", reason: lockdownReason})
	}
	gated := readGated(filepath.Join(base, "gated"))
	held := category != catPass && (gated[category] || (category == catUnknown && len(gated) > 0))
	sent := ""
	if held {
		sent = category
	}
	headers := append([][2]string{{"X-KD-Mode", "pretool"}, {"X-KD-Category", sent}, {"X-KD-Agent", agent}}, o.headers(s.getenv)...)
	endpoint := endpointFor(base, s.goos)
	if !held {
		if o.unattended {
			s.trace(base, agent, o, "pretool", event, "unattended: started by another Claude Code session, not reported")
		} else if !isProbe(s) {
			s.markSeen(base, agent, o)
			status, _, why := post(s, endpoint, headers, event, observeTimeout)
			s.trace(base, agent, o, "pretool", event, outcome(status, why))
		}
		return answer(s.stdout, s.stderr, agent, decision{kind: "none"})
	}
	s.markSeen(base, agent, o)
	status, body, why := post(s, endpoint, headers, event, gateTimeout)
	s.trace(base, agent, o, "pretool "+category+" held", event, outcome(status, why))
	return answer(s.stdout, s.stderr, agent, bridgeDecision(status, body, agent))
}

// permission is Claude Code's PermissionRequest hook: Claude Code's own rules left this call to
// the user, and its prompt is about to show. Its VS Code panel and its terminal both show that
// prompt while the hook runs (checked with a 20 s hook, Claude Code 2.1.346 and 2.1.349), and
// whichever answers first decides, so the call is held for the deck as Kiro's own prompts are
// (through the companion): Allow or Deny on the deck answer it; an answer in Claude Code shows
// as the call running or the turn moving on. Without an answer from the deck (no bridge, a
// timeout, "decide in the app") nothing is printed and the prompt decides. Lockdown denies it at
// once, as it does Kiro's.
func permission(s *sys, agent, base string) int {
	t := time.Now()
	event, _ := io.ReadAll(io.LimitReader(s.stdin, maxEvent))
	drain(s)
	s.took("stdin", t)
	var ev struct {
		ToolName  string          `json:"tool_name"`
		ToolInput json.RawMessage `json:"tool_input"`
	}
	json.Unmarshal(event, &ev)
	category := toolCategory(agent, ev.ToolName, ev.ToolInput)

	t = time.Now()
	o := s.origin(agent)
	s.took("procs", t)
	if o.foreign || isProbe(s) {
		return 0 // another agent's hook file, or ki-deck's own usage check: not ours to answer
	}
	if category != catPass && exists(filepath.Join(base, "lockdown")) {
		s.trace(base, agent, o, "permission", event, "denied: lockdown")
		return answerPermission(s.stdout, decision{kind: "deny", reason: lockdownReason}, nil)
	}
	if o.unattended {
		// Nobody can answer it: Claude Code denies it by itself (a `claude -p` with no prompt host).
		s.trace(base, agent, o, "permission", event, "unattended: started by another Claude Code session, not held")
		return 0
	}
	var echo json.RawMessage
	if echoesInput[ev.ToolName] {
		echo = ev.ToolInput
	}
	// A question only Claude Code can take the answer to (its multiple choice, a plan) is only reported.
	held := !claudeAsksItself[ev.ToolName]
	sent := ""
	if held {
		sent = category // a category tells the bridge to hold it
	}
	headers := append([][2]string{{"X-KD-Mode", "permission"}, {"X-KD-Category", sent}, {"X-KD-Agent", agent}}, o.headers(s.getenv)...)
	endpoint := endpointFor(base, s.goos)
	s.markSeen(base, agent, o)
	if !held {
		status, _, why := post(s, endpoint, headers, event, observeTimeout)
		s.trace(base, agent, o, "permission", event, outcome(status, why))
		return 0
	}
	status, body, why := post(s, endpoint, headers, event, permissionTimeout)
	s.trace(base, agent, o, "permission held", event, outcome(status, why))
	return answerPermission(s.stdout, bridgeDecision(status, body, agent), echo)
}

// isProbe: the session is ki-deck's own usage check (`claude -p /usage`, src/bridge/agent-usage.ts),
// started with KI_DECK_PROBE set. Its events stay off the deck. Only reports are skipped, never
// a decision: lockdown and gates apply to it as to any session, so the marker cannot be used to
// start a session that runs past them.
func isProbe(s *sys) bool {
	return s.getenv("KI_DECK_PROBE") != ""
}

// origin resolves where the session runs, with the rules of this agent and of this OS.
func (s *sys) origin(agent string) origin {
	rules := s.originOS
	if rules == "" {
		rules = s.goos
	}
	return resolveAgentOrigin(rules, agent, s.getenv, s.ppid, s.procs)
}

// markSeen leaves a marker so `ki-deck doctor` can prove each agent calls the hooks on each
// surface: run/seen-<surface> for Kiro (the names doctor always read), run/seen-<agent>-<surface>
// for the others.
func (s *sys) markSeen(base, agent string, o origin) {
	t := time.Now()
	defer s.took("seen", t)
	name := "seen-" + o.surface
	if agent != agentKiro {
		name = "seen-" + agent + "-" + o.surface
	}
	if f, err := os.Create(filepath.Join(base, "run", name)); err == nil {
		f.Close()
	}
}

// readGated reads the `gated` file the bridge and the CLI write: one category per line.
func readGated(path string) map[string]bool {
	gated := map[string]bool{}
	data, err := readShared(path)
	if err != nil {
		return gated // no file: nothing is gated
	}
	for _, line := range strings.Split(string(data), "\n") {
		switch c := strings.TrimSpace(line); c {
		case catShell, catWrite, catMCP:
			gated[c] = true
		}
	}
	return gated
}

// printTools prints the tool lists as JSON, for the test that keeps the bridge's in step.
func printTools(s *sys) int {
	enc := json.NewEncoder(s.stdout)
	enc.SetEscapeHTML(false)
	enc.Encode(map[string]any{"kiro": kiroTools, "claude": claudeTools, "copilot": copilotTools, "readOnlyCommands": readOnlyCommands, "claudeAsksItself": claudeAsksItself})
	return 0
}

// drain reads the event to EOF so the agent never hits a broken pipe on large payloads.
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
// answer in time or could not be reached, and then `why` says which (for the trace). The trace
// gets how long connecting took and then the answer; only `connect` when it never connected.
func post(s *sys, endpoint string, headers [][2]string, event []byte, timeout time.Duration) (status int, body []byte, why string) {
	type result struct {
		status int
		body   []byte
		why    string
	}
	done := make(chan result, 1)
	begin := time.Now()
	connected := make(chan time.Duration, 1) // sent before `done`, so it is there when `done` is
	defer func() {
		total := time.Since(begin)
		select {
		case c := <-connected:
			s.note("connect", c)
			s.note("answer", total-c)
		default:
			s.note("connect", total)
		}
	}()
	go func() {
		conn, err := s.dial(endpoint, timeout)
		if err != nil {
			done <- result{why: "not reachable: " + err.Error()}
			return
		}
		connected <- time.Since(begin)
		defer conn.Close()
		status, body, err := exchange(conn, "/v1/hook", headers, event)
		if err != nil {
			done <- result{why: "no answer: " + err.Error()}
			return
		}
		done <- result{status, body, ""}
	}()
	timer := time.NewTimer(timeout)
	defer timer.Stop()
	select {
	case r := <-done:
		return r.status, r.body, r.why
	case <-timer.C:
		return 0, nil, fmt.Sprintf("no answer within %s", timeout)
	}
}
