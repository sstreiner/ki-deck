package main

import (
	"reflect"
	"testing"
)

type table map[int]proc

func (t table) lookup(pid int) (proc, bool) {
	p, ok := t[pid]
	return p, ok
}

func env(vars map[string]string) func(string) string {
	return func(k string) string { return vars[k] }
}

func TestHarnessIsTheParent(t *testing.T) {
	procs := table{500: {ppid: 400, tty: "ttys001", exe: "/opt/homebrew/bin/kiro-cli"}, 400: {ppid: 1, exe: "/bin/zsh"}}
	o := resolveOrigin("darwin", env(nil), 500, procs)
	if o.harness != 500 || o.tty != "ttys001" || o.surface != "cli" {
		t.Errorf("got %+v", o)
	}
	if !reflect.DeepEqual(o.ancestors, []int{500, 400}) {
		t.Errorf("ancestors %v", o.ancestors)
	}
}

func TestSkipsKirosShell(t *testing.T) {
	for _, c := range []struct{ goos, shell string }{{"darwin", "/bin/sh"}, {"linux", "/usr/bin/dash"}, {"windows", "cmd.exe"}} {
		procs := table{600: {ppid: 500, exe: c.shell}, 500: {ppid: 1, exe: "harness"}}
		if o := resolveOrigin(c.goos, env(nil), 600, procs); o.harness != 500 {
			t.Errorf("%s: harness %d, want 500", c.shell, o.harness)
		}
	}
}

func TestBorrowsTheTerminalOfKiroCliAboveItsAgent(t *testing.T) {
	// Seen live: agent node (no tty) -> bun TUI (ttys002) -> kiro-cli (ttys002).
	procs := table{
		700:  {ppid: 9001, exe: "/Users/me/Library/Application Support/kiro-cli/node"},
		9001: {ppid: 9002, tty: "ttys002", exe: "/Users/me/Library/Application Support/kiro-cli/bun"},
		9002: {ppid: 1, tty: "ttys002", exe: "kiro-cli"},
	}
	o := resolveOrigin("darwin", env(map[string]string{"__CFBundleIdentifier": kiroBundle}), 700, procs)
	if o.harness != 700 || o.tty != "ttys002" || o.surface != "cli" || o.bundle != kiroBundle {
		t.Errorf("got %+v", o)
	}
}

func TestOtherProcessesDoNotBorrowATerminal(t *testing.T) {
	procs := table{700: {ppid: 9001, exe: "/Applications/Kiro.app/Contents/Frameworks/Kiro Helper (Plugin).app/Contents/MacOS/Kiro Helper (Plugin)"}, 9001: {ppid: 1, tty: "ttys002"}}
	o := resolveOrigin("darwin", env(map[string]string{"__CFBundleIdentifier": kiroBundle}), 700, procs)
	if o.tty != "" || o.surface != "ide" {
		t.Errorf("got %+v", o)
	}
}

func TestIDEOnWindowsAndLinux(t *testing.T) {
	cases := []struct {
		goos, exe string
		vars      map[string]string
		surface   string
		bundle    string
	}{
		{"windows", "Kiro.exe", nil, "ide", kiroBundle},
		{"windows", "node.exe", map[string]string{"TERM_PROGRAM": "kiro"}, "cli", kiroBundle}, // kiro-cli in Kiro's terminal
		{"windows", "node.exe", map[string]string{"WT_SESSION": "x"}, "cli", ""},
		{"linux", "/usr/share/kiro/kiro", nil, "ide", kiroBundle},
	}
	for _, c := range cases {
		procs := table{800: {ppid: 1, exe: c.exe}}
		o := resolveOrigin(c.goos, env(c.vars), 800, procs)
		if o.surface != c.surface || o.bundle != c.bundle {
			t.Errorf("%s %s: got %s %q", c.goos, c.exe, o.surface, o.bundle)
		}
	}
}

func TestLinuxTerminalMeansCLI(t *testing.T) {
	procs := table{800: {ppid: 1, tty: "pts/3", exe: "/usr/share/kiro/kiro"}}
	if o := resolveOrigin("linux", env(nil), 800, procs); o.surface != "cli" {
		t.Errorf("got %s", o.surface)
	}
}

func TestAncestorsStopAtCyclesAndLimits(t *testing.T) {
	procs := table{10: {ppid: 11}, 11: {ppid: 10}} // a reused PID can make a loop on Windows
	if o := resolveOrigin("windows", env(nil), 10, procs); !reflect.DeepEqual(o.ancestors, []int{10, 11}) {
		t.Errorf("cycle: %v", o.ancestors)
	}
	long := table{}
	for pid := 100; pid < 120; pid++ {
		long[pid] = proc{ppid: pid + 1}
	}
	if o := resolveOrigin("linux", env(nil), 100, long); len(o.ancestors) != maxAncestors {
		t.Errorf("limit: %v", o.ancestors)
	}
}

func TestUnknownParentStillReportsIt(t *testing.T) {
	o := resolveOrigin("linux", env(nil), 4242, table{})
	if o.harness != 4242 || o.surface != "cli" || !reflect.DeepEqual(o.ancestors, []int{4242}) {
		t.Errorf("got %+v", o)
	}
}

// Seen 2026-12-18: an eval script that Claude Code's VS Code panel ran started `claude -p` runs,
// which inherit the panel's CLAUDE_CODE_ENTRYPOINT and looked like VS Code chats.
func TestClaudeStartedByClaudeIsUnattended(t *testing.T) {
	panel := "/Users/me/.vscode/extensions/anthropic.claude-code-2.1.346-darwin-arm64/resources/native-binary/claude"
	procs := table{
		82995: {ppid: 82989, exe: "claude"},
		82989: {ppid: 82987, exe: "/opt/homebrew/Cellar/python@3.15/3.15.2/Frameworks/Python.framework/Versions/3.15/Resources/Python.app/Contents/MacOS/Python"},
		82987: {ppid: 49408, exe: "/bin/zsh"},
		49408: {ppid: 69669, exe: panel},
		69669: {ppid: 54160, exe: "Code Helper (Plugin)"},
		54160: {ppid: 1, exe: "Electron"},
	}
	vscode := map[string]string{"CLAUDE_CODE_ENTRYPOINT": "claude-vscode"}
	if o := resolveAgentOrigin("darwin", agentClaude, env(vscode), 82995, procs); !o.unattended || o.surface != "ide" {
		t.Errorf("eval run: %+v", o)
	}
	if o := resolveAgentOrigin("darwin", agentClaude, env(vscode), 49408, procs); o.unattended {
		t.Errorf("the panel itself: %+v", o)
	}
	// Claude Code sets CLAUDE_CODE_CHILD_SESSION for every hook command, kd-hook included: the panel
	// running kd-hook is still the panel (0.16.1 took it for a child and showed no Claude session).
	hook := map[string]string{"CLAUDE_CODE_ENTRYPOINT": "claude-vscode", "CLAUDE_CODE_CHILD_SESSION": "1", "CLAUDECODE": "1"}
	if o := resolveAgentOrigin("darwin", agentClaude, env(hook), 49408, procs); o.unattended {
		t.Errorf("the panel, with the variables Claude Code gives its hooks: %+v", o)
	}
	// On Windows the same, by the process list.
	win := table{300: {ppid: 200, exe: `C:\Users\me\.local\bin\claude.exe`}, 200: {ppid: 100, exe: "python.exe"}, 100: {ppid: 1, exe: `C:\Users\me\.vscode\extensions\anthropic.claude-code\resources\native-binary\claude.exe`}}
	if o := resolveAgentOrigin("windows", agentClaude, env(hook), 300, win); !o.unattended {
		t.Errorf("windows eval run: %+v", o)
	}
	// `claude` in a terminal, VS Code's included: a shell above it, never Claude Code.
	terminal := table{700: {ppid: 600, tty: "ttys004", exe: "/Users/me/.local/bin/claude"}, 600: {ppid: 500, tty: "ttys004", exe: "-zsh"}, 500: {ppid: 1, exe: "Code Helper"}}
	if o := resolveAgentOrigin("darwin", agentClaude, env(nil), 700, terminal); o.unattended {
		t.Errorf("terminal: %+v", o)
	}
	if o := resolveAgentOrigin("windows", agentClaude, env(nil), 900, table{900: {ppid: 800, exe: `C:\Users\me\.local\bin\claude.exe`}, 800: {ppid: 1, exe: "pwsh.exe"}}); o.unattended {
		t.Errorf("windows terminal: %+v", o)
	}
}

func TestHeaders(t *testing.T) {
	o := origin{surface: "cli", harness: 42, tty: "ttys002", bundle: "com.googlecode.iterm2", ancestors: []int{42, 41}, project: "/Users/me/shop"}
	h := o.headers(env(map[string]string{"TERM_PROGRAM": "iTerm.app", "TERM_SESSION_ID": "w0t0p0:ABC", "TMUX_PANE": "%3"}))
	want := [][2]string{
		{"X-KD-Surface", "cli"}, {"X-KD-Bundle", "com.googlecode.iterm2"}, {"X-KD-Term", "iTerm.app"},
		{"X-KD-Term-Session", "w0t0p0:ABC"}, {"X-KD-Tmux-Pane", "%3"}, {"X-KD-Tty", "ttys002"},
		{"X-KD-Pid", "42"}, {"X-KD-Ancestors", "42,41"}, {"X-KD-Project", "/Users/me/shop"},
	}
	if !reflect.DeepEqual(h, want) {
		t.Errorf("got %v", h)
	}
}
