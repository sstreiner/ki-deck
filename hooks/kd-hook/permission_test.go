package main

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// permissionHook runs `kd-hook permission --agent claude` for a Bash call, from Claude Code's VS
// Code panel (ide) or its terminal.
func permissionHook(t *testing.T, base string, stub *bridgeStub, ide bool) result {
	t.Helper()
	vars := map[string]string{"KI_DECK_HOME": base}
	if ide {
		vars["CLAUDE_CODE_ENTRYPOINT"] = "claude-vscode"
	}
	var stdout, stderr bytes.Buffer
	s := &sys{
		args:   []string{"permission", "--agent", "claude"},
		getenv: env(vars),
		home:   t.TempDir(),
		goos:   "darwin",
		stdin:  strings.NewReader(`{"hook_event_name":"PermissionRequest","session_id":"c1","tool_name":"Bash","tool_input":{"command":"make deploy"}}`),
		stdout: &stdout,
		stderr: &stderr,
		ppid:   4242,
		procs:  table{4242: {ppid: 1, exe: "/usr/local/bin/claude"}},
		dial:   stub.dial,
	}
	return result{run(s), stdout.String(), stderr.String()}
}

// verdict reads Claude Code's PermissionRequest answer.
func verdict(t *testing.T, stdout string) (behavior, message string) {
	t.Helper()
	var doc struct {
		HookSpecificOutput struct {
			HookEventName string `json:"hookEventName"`
			Decision      struct {
				Behavior string `json:"behavior"`
				Message  string `json:"message"`
			} `json:"decision"`
		} `json:"hookSpecificOutput"`
	}
	if err := json.Unmarshal([]byte(stdout), &doc); err != nil || doc.HookSpecificOutput.HookEventName != "PermissionRequest" {
		t.Fatalf("not a PermissionRequest answer: %q", stdout)
	}
	return doc.HookSpecificOutput.Decision.Behavior, doc.HookSpecificOutput.Decision.Message
}

func TestPermissionFromVSCodeWaitsForTheDeck(t *testing.T) {
	allow := &bridgeStub{status: 200}
	r := permissionHook(t, home(t, ""), allow, true)
	if behavior, _ := verdict(t, r.stdout); r.code != 0 || behavior != "allow" {
		t.Errorf("allow: %+v", r)
	}
	if h := allow.got.Header; h.Get("X-KD-Mode") != "permission" || h.Get("X-KD-Category") != "shell" || h.Get("X-KD-Surface") != "ide" {
		t.Errorf("headers %v", h)
	}

	r = permissionHook(t, home(t, ""), &bridgeStub{status: 403, body: "The user denied this on Stream Deck."}, true)
	if behavior, message := verdict(t, r.stdout); r.code != 0 || behavior != "deny" || message != "The user denied this on Stream Deck." {
		t.Errorf("deny: %+v", r)
	}
}

// Decide in Claude Code, a timeout, or no bridge: nothing printed, Claude Code's own prompt decides.
func TestPermissionLeavesItToClaudeCodesPrompt(t *testing.T) {
	ask := `{"hookSpecificOutput":{"permissionDecision":"ask","permissionDecisionReason":"The user chose to decide in Claude Code."}}`
	for _, stub := range []*bridgeStub{{status: 200, body: ask}, {status: 500}, {}} {
		if r := permissionHook(t, home(t, ""), stub, true); r != (result{0, "", ""}) {
			t.Errorf("status %d: %+v", stub.status, r)
		}
	}
}

// The terminal shows its prompt while the hook runs, as the VS Code panel does: held the same way.
func TestPermissionFromTheTerminalWaitsForTheDeckToo(t *testing.T) {
	stub := &bridgeStub{status: 200}
	r := permissionHook(t, home(t, ""), stub, false)
	if behavior, _ := verdict(t, r.stdout); r.code != 0 || behavior != "allow" {
		t.Fatalf("got %+v", r)
	}
	if h := stub.got.Header; h.Get("X-KD-Mode") != "permission" || h.Get("X-KD-Category") != "shell" || h.Get("X-KD-Surface") != "cli" {
		t.Errorf("headers %v", h)
	}
}

// Claude's plan: held, and an Allow hands the plan back as updatedInput, as Claude Code requires.
func TestPermissionApprovesAPlanWithItsInput(t *testing.T) {
	plan := `{"plan":"## Refactor auth\n1. Extract the token check","planFilePath":"/Users/me/.claude/plans/auth.md"}`
	for _, c := range []struct {
		status  int
		body    string
		want    string
		echoed  bool
		message string
	}{
		{200, "", "allow", true, ""},
		{403, "The user did not approve the plan on Stream Deck.", "deny", false, "The user did not approve the plan on Stream Deck."},
	} {
		stub := &bridgeStub{status: c.status, body: c.body}
		var stdout bytes.Buffer
		s := &sys{
			args:   []string{"permission", "--agent", "claude"},
			getenv: env(map[string]string{"KI_DECK_HOME": home(t, ""), "CLAUDE_CODE_ENTRYPOINT": "claude-vscode"}),
			home:   t.TempDir(),
			goos:   "darwin",
			stdin:  strings.NewReader(`{"hook_event_name":"PermissionRequest","session_id":"c1","tool_name":"ExitPlanMode","tool_input":` + plan + `}`),
			stdout: &stdout,
			stderr: &bytes.Buffer{},
			ppid:   4242,
			procs:  table{4242: {ppid: 1, exe: "/usr/local/bin/claude"}},
			dial:   stub.dial,
		}
		if code := run(s); code != 0 {
			t.Fatalf("%s: code %d", c.want, code)
		}
		var doc struct {
			HookSpecificOutput struct {
				Decision struct {
					Behavior     string          `json:"behavior"`
					Message      string          `json:"message"`
					UpdatedInput json.RawMessage `json:"updatedInput"`
				} `json:"decision"`
			} `json:"hookSpecificOutput"`
		}
		if err := json.Unmarshal(stdout.Bytes(), &doc); err != nil {
			t.Fatalf("%s: %q", c.want, stdout.String())
		}
		d := doc.HookSpecificOutput.Decision
		if d.Behavior != c.want || d.Message != c.message || (len(d.UpdatedInput) > 0) != c.echoed {
			t.Errorf("%s: got %+v", c.want, d)
		}
		if c.echoed && string(d.UpdatedInput) != plan {
			t.Errorf("updatedInput %s, want the plan unchanged", d.UpdatedInput)
		}
		if stub.got.Header.Get("X-KD-Category") == "" {
			t.Errorf("%s: a plan was not held", c.want)
		}
	}
}

// Claude's own multiple choice is answered in Claude Code only: reported, never held.
func TestPermissionNeverHoldsClaudesOwnQuestions(t *testing.T) {
	for _, tool := range []string{"AskUserQuestion"} {
		stub := &bridgeStub{status: 403, body: "must not be asked"}
		var stdout bytes.Buffer
		s := &sys{
			args:   []string{"permission", "--agent", "claude"},
			getenv: env(map[string]string{"KI_DECK_HOME": home(t, ""), "CLAUDE_CODE_ENTRYPOINT": "claude-vscode"}),
			home:   t.TempDir(),
			goos:   "darwin",
			stdin:  strings.NewReader(`{"hook_event_name":"PermissionRequest","session_id":"c1","tool_name":"` + tool + `","tool_input":{}}`),
			stdout: &stdout,
			stderr: &bytes.Buffer{},
			ppid:   4242,
			procs:  table{4242: {ppid: 1, exe: "/usr/local/bin/claude"}},
			dial:   stub.dial,
		}
		if code := run(s); code != 0 || stdout.Len() != 0 {
			t.Errorf("%s: code %d, stdout %q", tool, code, stdout.String())
		}
		if stub.got == nil || stub.got.Header.Get("X-KD-Category") != "" {
			t.Errorf("%s: not reported as unheld: %v", tool, stub.got)
		}
	}
}

// A `claude -p` that another Claude Code session started: nobody can answer it, so the deck must
// not hold it (Claude Code then denies it by itself), and it is not reported.
func TestPermissionOfAnUnattendedSessionIsNotHeld(t *testing.T) {
	stub := &bridgeStub{status: 200}
	var stdout bytes.Buffer
	s := &sys{
		args:   []string{"permission", "--agent", "claude"},
		getenv: env(map[string]string{"KI_DECK_HOME": home(t, ""), "CLAUDE_CODE_ENTRYPOINT": "claude-vscode", "CLAUDE_CODE_CHILD_SESSION": "1"}),
		home:   t.TempDir(),
		goos:   "darwin",
		stdin:  strings.NewReader(`{"hook_event_name":"PermissionRequest","session_id":"c9","tool_name":"Bash","tool_input":{"command":"systemctl restart saltd"}}`),
		stdout: &stdout,
		stderr: &bytes.Buffer{},
		ppid:   4242,
		procs:  table{4242: {ppid: 4100, exe: "claude"}, 4100: {ppid: 4000, exe: "/usr/bin/python3"}, 4000: {ppid: 1, exe: "/Users/me/.local/bin/claude"}},
		dial:   stub.dial,
	}
	if code := run(s); code != 0 || stdout.Len() != 0 || stub.dials != 0 {
		t.Errorf("code %d, stdout %q, dials %d", code, stdout.String(), stub.dials)
	}
}

func TestLockdownDeniesAPermissionWithoutTheBridge(t *testing.T) {
	base := home(t, "")
	os.WriteFile(filepath.Join(base, "lockdown"), nil, 0o600)
	stub := &bridgeStub{status: 200}
	r := permissionHook(t, base, stub, true)
	if behavior, message := verdict(t, r.stdout); behavior != "deny" || message != lockdownReason || stub.dials != 0 {
		t.Errorf("got %+v, dials %d", r, stub.dials)
	}
}
