package main

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"
)

func TestSplitAgent(t *testing.T) {
	cases := []struct {
		args  []string
		agent string
		rest  []string
	}{
		{[]string{"observe"}, agentKiro, []string{"observe"}},
		{[]string{"pretool", "--agent", "claude"}, agentClaude, []string{"pretool"}},
		{[]string{"--agent=copilot", "observe"}, agentCopilot, []string{"observe"}},
		{[]string{"gate", "shell", "--agent", "cursor"}, agentKiro, []string{"gate", "shell"}}, // unknown: Kiro
		{[]string{"observe", "--agent"}, agentKiro, []string{"observe", "--agent"}},            // no value: left as is
	}
	for _, c := range cases {
		agent, rest := splitAgent(c.args)
		if agent != c.agent || !reflect.DeepEqual(rest, c.rest) {
			t.Errorf("%v: got %q %v", c.args, agent, rest)
		}
	}
}

func TestToolCategory(t *testing.T) {
	cases := []struct {
		agent, tool, input, want string
	}{
		{agentKiro, "execute_bash", `{}`, catShell},
		{agentKiro, "fs_write", `{}`, catWrite},
		{agentKiro, "smart_relocate", `{}`, catWrite}, // writes without Kiro's write tag
		{agentKiro, "mcp_melp_superset_call_tool", `{}`, catMCP},
		{agentKiro, "read_file", `{}`, catPass},
		{agentKiro, "memory", `{"command":"list"}`, catPass},
		{agentKiro, "memory", `{"command":"add"}`, catWrite},
		{agentKiro, "memory", `{}`, catWrite}, // no command: held like a write
		{agentKiro, "brand_new_tool", `{}`, catUnknown},
		{agentKiro, "Bash", `{}`, catUnknown}, // another agent's name
		{agentClaude, "Bash", `{"command":"ls"}`, catShell},
		{agentClaude, "Edit", `{}`, catWrite},
		{agentClaude, "mcp__github__create_issue", `{}`, catMCP},
		{agentClaude, "Read", `{}`, catPass},
		{agentClaude, "AskUserQuestion", `{}`, catPass},
		{agentClaude, "SomethingNew", `{}`, catUnknown},
		{agentCopilot, "Bash", `{}`, catShell}, // PascalCase events use Claude's names
		{agentCopilot, "Edit", `"*** Begin Patch"`, catWrite},
		{agentCopilot, "tool_search_tool", `{}`, catPass},
		{agentCopilot, "apply_patch", `""`, catWrite},
		{agentCopilot, "view", `{}`, catPass},
		{agentCopilot, "mcp__playwright__click", `{}`, catMCP},
		{agentCopilot, "", ``, catUnknown},
	}
	for _, c := range cases {
		if got := toolCategory(c.agent, c.tool, json.RawMessage(c.input)); got != c.want {
			t.Errorf("%s %s %s: got %s, want %s", c.agent, c.tool, c.input, got, c.want)
		}
	}
}

func TestAnswerFormats(t *testing.T) {
	cases := []struct {
		agent  string
		d      decision
		code   int
		stdout string
		stderr string
	}{
		{agentKiro, decision{"none", ""}, 0, "", ""},
		{agentKiro, decision{"allow", ""}, 0, `{"hookSpecificOutput":{"permissionDecision":"allow"}}` + "\n", ""},
		{agentKiro, decision{"ask", "Decide in Kiro."}, 0, `{"hookSpecificOutput":{"permissionDecision":"ask","permissionDecisionReason":"Decide in Kiro."}}` + "\n", ""},
		{agentKiro, decision{"deny", "No."}, 2, "", "No.\n"},
		{agentClaude, decision{"none", ""}, 0, "", ""},
		{agentClaude, decision{"allow", ""}, 0, `{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"allow"}}` + "\n", ""},
		{agentClaude, decision{"deny", "No."}, 0, `{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"No."}}` + "\n", ""},
		{agentCopilot, decision{"none", ""}, 0, "", ""},
		{agentCopilot, decision{"allow", ""}, 0, `{"permissionDecision":"allow"}` + "\n", ""},
		{agentCopilot, decision{"ask", "Decide in Copilot."}, 0, `{"permissionDecision":"ask","permissionDecisionReason":"Decide in Copilot."}` + "\n", ""},
		{agentCopilot, decision{"deny", "No & <no>."}, 0, `{"permissionDecision":"deny","permissionDecisionReason":"No & <no>."}` + "\n", ""},
	}
	for _, c := range cases {
		var out, errOut bytes.Buffer
		code := answer(&out, &errOut, c.agent, c.d)
		if code != c.code || out.String() != c.stdout || errOut.String() != c.stderr {
			t.Errorf("%s %v: got %d %q %q", c.agent, c.d, code, out.String(), errOut.String())
		}
	}
}

func TestBridgeDecision(t *testing.T) {
	ask := `{"hookSpecificOutput":{"permissionDecision":"ask","permissionDecisionReason":"The user chose to decide in Claude Code."}}`
	cases := []struct {
		status int
		body   string
		want   decision
	}{
		{200, "", decision{"allow", ""}},
		{200, " \n", decision{"allow", ""}},
		{200, ask, decision{"ask", "The user chose to decide in Claude Code."}},
		{200, "garbage", decision{"ask", "Stream Deck answered something unexpected. Decide in Claude Code."}},
		{403, "The user denied this on Stream Deck.", decision{"deny", "The user denied this on Stream Deck."}},
		{403, "", decision{"deny", "Denied on Stream Deck."}},
		{0, "", decision{"ask", "Stream Deck did not answer (HTTP 000). Decide in Claude Code."}},
		{500, "boom", decision{"ask", "Stream Deck did not answer (HTTP 500). Decide in Claude Code."}},
	}
	for _, c := range cases {
		if got := bridgeDecision(c.status, []byte(c.body), agentClaude); got != c.want {
			t.Errorf("%d %q: got %+v", c.status, c.body, got)
		}
	}
}

// runPretool runs `kd-hook pretool --agent <agent>` with one PreToolUse event for `tool`.
func runPretool(t *testing.T, base string, stub *bridgeStub, agent, tool string, vars map[string]string, procs table) result {
	t.Helper()
	if vars == nil {
		vars = map[string]string{}
	}
	vars["KI_DECK_HOME"] = base
	if procs == nil {
		procs = table{4242: {ppid: 1, tty: "ttys003", exe: "/usr/local/bin/claude"}}
	}
	event, _ := json.Marshal(map[string]any{"hook_event_name": "PreToolUse", "session_id": "s1", "tool_name": tool, "tool_input": map[string]string{"command": "make deploy"}})
	var stdout, stderr bytes.Buffer
	s := &sys{
		args:   []string{"pretool", "--agent", agent},
		getenv: env(vars),
		home:   t.TempDir(),
		goos:   "darwin",
		stdin:  bytes.NewReader(event),
		stdout: &stdout,
		stderr: &stderr,
		ppid:   4242,
		procs:  procs,
		dial:   stub.dial,
	}
	return result{run(s), stdout.String(), stderr.String()}
}

func TestPretoolReportsAnUngatedCallAndDecidesNothing(t *testing.T) {
	base := home(t, "")
	stub := &bridgeStub{status: 204}
	if r := runPretool(t, base, stub, agentClaude, "Bash", map[string]string{"CLAUDE_PROJECT_DIR": "/Users/me/shop"}, nil); r != (result{0, "", ""}) {
		t.Fatalf("got %+v", r)
	}
	h := stub.got.Header
	if h.Get("X-KD-Mode") != "pretool" || h.Get("X-KD-Category") != "" || h.Get("X-KD-Agent") != "claude" || h.Get("X-KD-Surface") != "cli" || h.Get("X-KD-Project") != "/Users/me/shop" {
		t.Errorf("headers %v", h)
	}
	if _, err := os.Stat(filepath.Join(base, "run", "seen-claude-cli")); err != nil {
		t.Errorf("no seen marker: %v", err)
	}
	if _, err := os.Stat(filepath.Join(base, "run", "seen-cli")); err == nil {
		t.Errorf("Claude Code's marker took Kiro's name")
	}
}

func TestPretoolHoldsAGatedCallAndAnswersInTheAgentsFormat(t *testing.T) {
	cases := []struct {
		agent, tool string
		status      int
		body        string
		want        result
	}{
		{agentClaude, "Bash", 200, "", result{0, `{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"allow"}}` + "\n", ""}},
		{agentCopilot, "Bash", 403, "Denied.", result{0, `{"permissionDecision":"deny","permissionDecisionReason":"Denied."}` + "\n", ""}},
		{agentKiro, "execute_bash", 200, "", result{0, `{"hookSpecificOutput":{"permissionDecision":"allow"}}` + "\n", ""}},
		{agentKiro, "execute_bash", 403, "Denied.", result{2, "", "Denied.\n"}},
	}
	for _, c := range cases {
		stub := &bridgeStub{status: c.status, body: c.body}
		r := runPretool(t, home(t, "shell\n"), stub, c.agent, c.tool, nil, nil)
		if r != c.want {
			t.Errorf("%s %d: got %+v", c.agent, c.status, r)
		}
		if h := stub.got.Header; h.Get("X-KD-Mode") != "pretool" || h.Get("X-KD-Category") != "shell" || h.Get("X-KD-Agent") != c.agent {
			t.Errorf("%s: headers %v", c.agent, h)
		}
	}
}

func TestPretoolHoldsUnknownToolsOnlyWhileAGateIsOn(t *testing.T) {
	stub := &bridgeStub{status: 204}
	if r := runPretool(t, home(t, ""), stub, agentClaude, "SomethingNew", nil, nil); r.stdout != "" || stub.got.Header.Get("X-KD-Category") != "" {
		t.Errorf("nothing gated: %+v, category %q", r, stub.got.Header.Get("X-KD-Category"))
	}
	stub = &bridgeStub{status: 200}
	r := runPretool(t, home(t, "write\n"), stub, agentClaude, "SomethingNew", nil, nil)
	if stub.got.Header.Get("X-KD-Category") != "unknown" || !strings.Contains(r.stdout, `"allow"`) {
		t.Errorf("a gate on: %+v, category %q", r, stub.got.Header.Get("X-KD-Category"))
	}
	stub = &bridgeStub{status: 204}
	if r := runPretool(t, home(t, "shell\nwrite\nmcp\n"), stub, agentClaude, "Read", nil, nil); r.stdout != "" || stub.got.Header.Get("X-KD-Category") != "" {
		t.Errorf("a known read with every gate on: %+v", r)
	}
}

func TestPretoolLockdownDeniesWithoutTheBridgeButLetsHarmlessToolsRun(t *testing.T) {
	base := home(t, "")
	os.WriteFile(filepath.Join(base, "lockdown"), nil, 0o600)
	for _, agent := range []string{agentKiro, agentClaude, agentCopilot} {
		stub := &bridgeStub{status: 200}
		tool := map[string]string{agentKiro: "brand_new_tool", agentClaude: "Bash", agentCopilot: "Edit"}[agent]
		r := runPretool(t, base, stub, agent, tool, nil, nil)
		if stub.dials != 0 || !(r.code == 2 && r.stderr == lockdownReason+"\n" || strings.Contains(r.stdout, `"deny"`) && strings.Contains(r.stdout, "lockdown")) {
			t.Errorf("%s: got %+v, dials %d", agent, r, stub.dials)
		}
	}
	stub := &bridgeStub{status: 204}
	if r := runPretool(t, base, stub, agentClaude, "Read", nil, nil); r != (result{0, "", ""}) || stub.dials != 1 {
		t.Errorf("Read under lockdown: %+v, dials %d", r, stub.dials)
	}
}

func TestPretoolAsksTheAgentWhenTheBridgeDoesNotAnswer(t *testing.T) {
	gateTimeout = 200 * time.Millisecond
	defer func() { gateTimeout = 590 * time.Second }()
	for agent, want := range map[string]string{
		agentClaude:  `{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"ask","permissionDecisionReason":"Stream Deck did not answer (HTTP 000). Decide in Claude Code."}}` + "\n",
		agentCopilot: `{"permissionDecision":"ask","permissionDecisionReason":"Stream Deck did not answer (HTTP 000). Decide in Copilot."}` + "\n",
	} {
		for _, stub := range []*bridgeStub{{}, {status: 200, delay: time.Second}} {
			if r := runPretool(t, home(t, "shell\n"), stub, agent, "Bash", nil, nil); r != (result{0, want, ""}) {
				t.Errorf("%s: got %+v", agent, r)
			}
		}
	}
}

func TestClaudeHooksRunByCopilotDecideAndReportNothing(t *testing.T) {
	procs := table{4242: {ppid: 1, exe: "/Applications/Visual Studio Code.app/Contents/Resources/app/node_modules.asar.unpacked/@microsoft/copilot-sdk-darwin-arm64/prebuilds/darwin-arm64/copilot-runtime"}}
	base := home(t, "shell\n")
	os.WriteFile(filepath.Join(base, "lockdown"), nil, 0o600)
	stub := &bridgeStub{status: 200}
	if r := runPretool(t, base, stub, agentClaude, "Bash", nil, procs); r != (result{0, "", ""}) || stub.dials != 0 {
		t.Errorf("got %+v, dials %d", r, stub.dials)
	}
	stub = &bridgeStub{status: 200}
	if r := runPretool(t, base, stub, agentCopilot, "Bash", nil, procs); !strings.Contains(r.stdout, `"deny"`) {
		t.Errorf("Copilot's own hook under lockdown: %+v", r)
	}
}

func TestAgentSurfaces(t *testing.T) {
	claude := table{4242: {ppid: 1, exe: "/Users/me/.vscode/extensions/anthropic.claude-code-2.1.346-darwin-arm64/resources/native-binary/claude"}}
	cases := []struct {
		agent   string
		vars    map[string]string
		procs   table
		surface string
		bundle  string
	}{
		{agentClaude, map[string]string{"CLAUDE_CODE_ENTRYPOINT": "claude-vscode", "__CFBundleIdentifier": "com.microsoft.VSCode", "TERM_PROGRAM": "Apple_Terminal"}, claude, "ide", "com.microsoft.VSCode"},
		{agentClaude, map[string]string{"CLAUDE_CODE_ENTRYPOINT": "cli", "__CFBundleIdentifier": "com.apple.Terminal"}, table{4242: {ppid: 1, tty: "ttys002", exe: "claude"}}, "cli", "com.apple.Terminal"},
		{agentClaude, map[string]string{"CLAUDE_CODE_ENTRYPOINT": "sdk-cli"}, claude, "cli", ""},
		{agentCopilot, map[string]string{"__CFBundleIdentifier": "com.microsoft.VSCode"}, table{4242: {ppid: 1, exe: "/x/copilot-runtime"}}, "ide", "com.microsoft.VSCode"},
		{agentCopilot, nil, table{4242: {ppid: 1, tty: "ttys004", exe: "/opt/homebrew/bin/copilot"}}, "cli", ""},
		{agentKiro, map[string]string{"__CFBundleIdentifier": kiroBundle}, table{4242: {ppid: 1, exe: "Kiro Helper (Plugin)"}}, "ide", kiroBundle},
	}
	for _, c := range cases {
		o := resolveAgentOrigin("darwin", c.agent, env(c.vars), 4242, c.procs)
		if o.surface != c.surface || o.bundle != c.bundle || o.foreign {
			t.Errorf("%s %v: got %+v", c.agent, c.vars, o)
		}
	}
	project := map[string]string{"CLAUDE_PROJECT_DIR": "/Users/me/shop", "COPILOT_PROJECT_DIR": "/Users/me/api"}
	if o := resolveAgentOrigin("darwin", agentClaude, env(project), 4242, claude); o.project != "/Users/me/shop" {
		t.Errorf("Claude Code's project: %+v", o)
	}
	if o := resolveAgentOrigin("darwin", agentCopilot, env(project), 4242, table{4242: {ppid: 1, exe: "copilot-runtime"}}); o.project != "/Users/me/api" {
		t.Errorf("Copilot's project: %+v", o)
	}
	if o := resolveAgentOrigin("darwin", agentKiro, env(project), 4242, claude); o.project != "" {
		t.Errorf("Kiro has no project variable: %+v", o)
	}
	if o := resolveAgentOrigin("windows", agentClaude, env(map[string]string{"CLAUDE_CODE_ENTRYPOINT": "claude-vscode"}), 10,
		table{10: {ppid: 9, exe: `C:\Program Files\PowerShell\7\pwsh.exe`}, 9: {ppid: 1, exe: `C:\Users\me\.vscode\extensions\x\claude.exe`}}); o.harness != 9 || o.surface != "ide" {
		t.Errorf("Claude on Windows through PowerShell: %+v", o)
	}
	// Claude Code's panel in Kiro on Windows: Kiro.exe (the extension host) above it names the window's app.
	panel := env(map[string]string{"CLAUDE_CODE_ENTRYPOINT": "claude-vscode"})
	inKiro := table{9: {ppid: 8, exe: `C:\Users\me\.kiro\extensions\x\claude.exe`}, 8: {ppid: 1, exe: `C:\Users\me\AppData\Local\Programs\Kiro\Kiro.exe`}}
	if o := resolveAgentOrigin("windows", agentClaude, panel, 9, inKiro); o.surface != "ide" || o.bundle != kiroBundle {
		t.Errorf("Claude Code in Kiro on Windows: %+v", o)
	}
	inCode := table{9: {ppid: 8, exe: `C:\Users\me\.vscode\extensions\x\claude.exe`}, 8: {ppid: 1, exe: `C:\Users\me\AppData\Local\Programs\Microsoft VS Code\Code.exe`}}
	if o := resolveAgentOrigin("windows", agentClaude, panel, 9, inCode); o.bundle != "" {
		t.Errorf("Claude Code in VS Code on Windows: %+v", o)
	}
	if o := resolveAgentOrigin("windows", agentClaude, env(map[string]string{"TERM_PROGRAM": "kiro"}), 9, inKiro); o.surface != "cli" || o.bundle != "" {
		t.Errorf("claude in Kiro's terminal stays a terminal session: %+v", o)
	}
}

type panicReader struct{}

func (panicReader) Read([]byte) (int, error) { panic("boom") }

func TestACrashAsksForAGateAndStaysSilentForAnObserver(t *testing.T) {
	for _, c := range []struct {
		args []string
		want result
	}{
		{[]string{"pretool", "--agent", "copilot"}, result{0, `{"permissionDecision":"ask","permissionDecisionReason":"kd-hook failed. Decide in Copilot."}` + "\n", ""}},
		{[]string{"observe", "--agent", "copilot"}, result{0, "", ""}},
	} {
		var stdout, stderr bytes.Buffer
		s := &sys{args: c.args, getenv: env(map[string]string{"KI_DECK_HOME": home(t, "")}), home: t.TempDir(), goos: "darwin",
			stdin: panicReader{}, stdout: &stdout, stderr: &stderr, ppid: 4242, procs: table{}, dial: (&bridgeStub{}).dial}
		if r := (result{safeRun(s), stdout.String(), stderr.String()}); r != c.want {
			t.Errorf("%v: got %+v", c.args, r)
		}
	}
}
