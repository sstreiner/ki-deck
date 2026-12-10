package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// bridgeStub answers one request on an in-memory connection, the way the bridge would.
type bridgeStub struct {
	status int
	body   string
	delay  time.Duration
	got    *http.Request
	dials  int
}

func (b *bridgeStub) dial(string, time.Duration) (io.ReadWriteCloser, error) {
	b.dials++
	if b.status == 0 {
		return nil, errors.New("connection refused")
	}
	client, server := net.Pipe()
	go func() {
		defer server.Close()
		req, err := http.ReadRequest(bufio.NewReader(server))
		if err != nil {
			return
		}
		io.ReadAll(req.Body)
		b.got = req
		time.Sleep(b.delay)
		fmt.Fprintf(server, "HTTP/1.1 %d X\r\nContent-Length: %d\r\n\r\n%s", b.status, len(b.body), b.body)
	}()
	return client, nil
}

type result struct {
	code           int
	stdout, stderr string
}

func runHook(t *testing.T, base string, stub *bridgeStub, args ...string) result {
	t.Helper()
	var stdout, stderr bytes.Buffer
	s := &sys{
		args:   args,
		getenv: env(map[string]string{"KI_DECK_HOME": base, "TERM_PROGRAM": "iTerm.app"}),
		home:   t.TempDir(),
		goos:   "darwin",
		stdin:  strings.NewReader(`{"hook_event_name":"PreToolUse","session_id":"s1"}`),
		stdout: &stdout,
		stderr: &stderr,
		ppid:   4242,
		procs:  table{4242: {ppid: 1, tty: "ttys003", exe: "/usr/local/bin/kiro-cli"}},
		dial:   stub.dial,
	}
	code := run(s)
	return result{code, stdout.String(), stderr.String()}
}

func home(t *testing.T, gated string) string {
	t.Helper()
	base := t.TempDir()
	os.MkdirAll(filepath.Join(base, "run"), 0o700)
	if gated != "" {
		os.WriteFile(filepath.Join(base, "gated"), []byte(gated), 0o600)
	}
	return base
}

func TestObserveReportsAndNeverInfluencesKiro(t *testing.T) {
	base := home(t, "")
	stub := &bridgeStub{status: 500, body: "boom"}
	if r := runHook(t, base, stub, "observe"); r != (result{0, "", ""}) {
		t.Fatalf("got %+v", r)
	}
	if stub.got == nil || stub.got.Header.Get("X-KD-Mode") != "observe" || stub.got.Header.Get("X-KD-Pid") != "4242" || stub.got.Header.Get("X-KD-Tty") != "ttys003" {
		t.Errorf("request %+v", stub.got)
	}
	if _, err := os.Stat(filepath.Join(base, "run", "seen-cli")); err != nil {
		t.Errorf("no seen marker: %v", err)
	}
}

func TestObserveWithoutBridge(t *testing.T) {
	if r := runHook(t, home(t, ""), &bridgeStub{}, "observe"); r != (result{0, "", ""}) {
		t.Fatalf("got %+v", r)
	}
}

func TestUngatedCategoryPassesWithoutTheBridge(t *testing.T) {
	stub := &bridgeStub{status: 200}
	for _, args := range [][]string{{"gate", "write"}, {"gate", "other"}, {"gate"}, {"nonsense"}} {
		if r := runHook(t, home(t, "shell\n"), stub, args...); r != (result{0, "", ""}) {
			t.Errorf("%v: got %+v", args, r)
		}
	}
	if stub.dials != 0 {
		t.Errorf("dialed %d times", stub.dials)
	}
}

func TestLockdownDeniesWithoutTheBridge(t *testing.T) {
	base := home(t, "")
	os.WriteFile(filepath.Join(base, "lockdown"), nil, 0o600)
	stub := &bridgeStub{status: 200}
	r := runHook(t, base, stub, "gate", "mcp")
	if r.code != 2 || r.stdout != "" || r.stderr != lockdownReason+"\n" || stub.dials != 0 {
		t.Fatalf("got %+v, dials %d", r, stub.dials)
	}
}

func TestGateAnswers(t *testing.T) {
	ask := `{"hookSpecificOutput":{"permissionDecision":"ask","permissionDecisionReason":"Decide in Kiro."}}`
	cases := []struct {
		status int
		body   string
		want   result
	}{
		{200, "", result{0, "", ""}},   // allowed
		{200, ask, result{0, ask, ""}}, // the bridge hands it to Kiro
		{403, "The user denied this.", result{2, "", "The user denied this."}},
	}
	for _, c := range cases {
		stub := &bridgeStub{status: c.status, body: c.body}
		if r := runHook(t, home(t, "shell\r\n"), stub, "gate", "shell"); r != c.want {
			t.Errorf("%d %q: got %+v", c.status, c.body, r)
		}
		if stub.got.Header.Get("X-KD-Category") != "shell" || stub.got.Header.Get("X-KD-Mode") != "gate" {
			t.Errorf("headers %v", stub.got.Header)
		}
	}
}

func TestGateAsksKiroWhenTheBridgeDoesNotAnswer(t *testing.T) {
	for _, stub := range []*bridgeStub{{}, {status: 500, body: "internal error"}, {status: 200, delay: time.Second}} {
		gateTimeout = 200 * time.Millisecond
		r := runHook(t, home(t, "shell\n"), stub, "gate", "shell")
		gateTimeout = 590 * time.Second
		var out struct {
			HookSpecificOutput struct{ PermissionDecision, PermissionDecisionReason string }
		}
		if r.code != 0 || json.Unmarshal([]byte(r.stdout), &out) != nil || out.HookSpecificOutput.PermissionDecision != "ask" {
			t.Errorf("status %d: got %+v", stub.status, r)
		}
		if !strings.HasPrefix(out.HookSpecificOutput.PermissionDecisionReason, "Stream Deck did not answer (HTTP ") {
			t.Errorf("reason %q", out.HookSpecificOutput.PermissionDecisionReason)
		}
	}
}

func TestVersionAndEndpoint(t *testing.T) {
	base := home(t, "")
	if r := runHook(t, base, &bridgeStub{}, "version"); r.code != 0 || strings.TrimSpace(r.stdout) != version {
		t.Errorf("version: %+v", r)
	}
	if r := runHook(t, base, &bridgeStub{}, "endpoint"); strings.TrimSpace(r.stdout) != filepath.Join(base, "run", "bridge.sock") {
		t.Errorf("endpoint: %+v", r)
	}
}
