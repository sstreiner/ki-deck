package main

import (
	"strconv"
	"strings"
)

// The Kiro IDE's bundle ID. The bridge uses it as the app's ID on every OS (src/bridge/focus.ts).
const kiroBundle = "dev.kiro.desktop"

// How far up the process tree the ancestors header reaches.
const maxAncestors = 8

// proc is one process as the hook sees it.
type proc struct {
	ppid int
	// Controlling terminal ("ttys002" on macOS, "pts/3" on Linux); "" for none. Windows has none.
	tty string
	// Executable path when known, else its name.
	exe string
}

// procTable looks up processes by PID.
type procTable interface {
	lookup(pid int) (proc, bool)
}

// origin is where a session runs, reported to the bridge as X-KD-* headers.
type origin struct {
	surface   string // "ide" or "cli"
	harness   int    // the agent harness: the bridge drops the session when it exits
	tty       string
	bundle    string
	ancestors []int // harness first, then its parent, and so on
	// The hook file belongs to another agent than the one that ran it (Copilot runs a
	// repository's Claude Code hooks too): kd-hook then decides nothing and reports nothing.
	foreign bool
	// The folder the agent's window or session opened (CLAUDE_PROJECT_DIR, COPILOT_PROJECT_DIR).
	// Unlike the event's cwd it does not follow `cd`, so focus can raise the window that has it.
	project string
	// Nobody sits at this session: Claude Code started by another Claude Code session's tool (an
	// eval script's `claude -p`, seen 2026-12-18). It has no window to show and no one to answer
	// its prompts, so it is not reported; gates and lockdown still decide its calls.
	unattended bool
}

// resolveOrigin finds the agent harness and its terminal from the hook's parent.
//
// The harness is the hook's parent, unless Kiro's `sh -c` (or `cmd.exe /c` on Windows) stayed
// in between. kiro-cli 3.x runs its agent as a detached node process with no terminal, below
// the TUI (bun, then kiro-cli) that has one: the terminal is then taken from up to two
// ancestors, only for that process, so IDE harnesses never pay for the extra lookups.
func resolveOrigin(goos string, getenv func(string) string, ppid int, procs procTable) origin {
	o := origin{harness: ppid}
	p, ok := procs.lookup(ppid)
	if ok && isShell(p.exe) && p.ppid > 1 {
		o.harness = p.ppid
		p, ok = procs.lookup(o.harness)
	}
	if ok {
		o.tty = p.tty
		if o.tty == "" && isKiroCliAgent(p.exe) {
			parent := p.ppid
			for i := 0; i < 2 && parent > 1; i++ {
				q, found := procs.lookup(parent)
				if !found {
					break
				}
				if q.tty != "" {
					o.tty = q.tty
					break
				}
				parent = q.ppid
			}
		}
	}

	// IDE harnesses have no controlling terminal; kiro-cli has one (also inside Kiro's terminal).
	o.surface = "cli"
	switch goos {
	case "darwin":
		if getenv("__CFBundleIdentifier") == kiroBundle && o.tty == "" {
			o.surface = "ide"
		}
		o.bundle = getenv("__CFBundleIdentifier")
	default:
		// No bundle IDs: the IDE's agent runs inside the Kiro app itself.
		if ok && o.tty == "" && isKiroApp(p.exe) {
			o.surface = "ide"
		}
		// kiro-cli in Kiro's integrated terminal belongs to that Kiro window.
		if o.surface == "ide" || getenv("TERM_PROGRAM") == "kiro" {
			o.bundle = kiroBundle
		}
	}

	seen := map[int]bool{}
	for pid := o.harness; pid > 1 && len(o.ancestors) < maxAncestors && !seen[pid]; {
		seen[pid] = true
		o.ancestors = append(o.ancestors, pid)
		q, found := procs.lookup(pid)
		if !found {
			break
		}
		pid = q.ppid
	}
	return o
}

// resolveAgentOrigin is resolveOrigin with the rules of one agent. Kiro's are resolveOrigin's own.
//
//	Claude Code: the VS Code panel and the desktop app say so in CLAUDE_CODE_ENTRYPOINT; the
//	  terminal (and a headless `claude -p`) is a CLI session. A harness named copilot* is Copilot
//	  running a repository's Claude hooks: foreign.
//	Copilot: VS Code's agent host runs `copilot-runtime`; anything else is the Copilot CLI.
//
// TERM_PROGRAM never decides: a VS Code started from a terminal passes it on to its panel.
func resolveAgentOrigin(goos, agent string, getenv func(string) string, ppid int, procs procTable) origin {
	o := resolveOrigin(goos, getenv, ppid, procs)
	if agent == agentKiro {
		return o
	}
	harness := ""
	if p, ok := procs.lookup(o.harness); ok {
		harness = exeName(p.exe)
	}
	o.surface = "cli"
	o.bundle = ""
	if goos == "darwin" {
		o.bundle = getenv("__CFBundleIdentifier")
	}
	switch agent {
	case agentClaude:
		o.project = getenv("CLAUDE_PROJECT_DIR")
		o.foreign = strings.HasPrefix(harness, "copilot")
		switch getenv("CLAUDE_CODE_ENTRYPOINT") {
		case "claude-vscode", "claude-desktop":
			o.surface = "ide"
		}
		// Not CLAUDE_CODE_CHILD_SESSION: Claude Code sets it for every hook command too, kd-hook
		// included (its env-vars reference), so it would mark every session unattended (0.16.1).
		o.unattended = claudeAbove(o.ancestors, procs)
	case agentCopilot:
		o.project = getenv("COPILOT_PROJECT_DIR")
		if harness == "copilot-runtime" {
			o.surface = "ide"
		}
	}
	// No bundle IDs on Windows and Linux: Claude Code's panel in a Kiro window runs below the Kiro
	// app (its extension host), so the bridge can ask that window's companion to show it.
	if goos != "darwin" && agent == agentClaude && o.surface == "ide" {
		for _, pid := range o.ancestors {
			if p, ok := procs.lookup(pid); ok && isKiroApp(p.exe) {
				o.bundle = kiroBundle
				break
			}
		}
	}
	return o
}

// claudeAbove: a Claude Code process runs above the harness, so a tool of that session started
// this one. A `claude` in a terminal, also VS Code's, has a shell and the terminal above it, never
// Claude Code. (Claude Code's CLAUDE_CODE_CHILD_SESSION cannot tell: it is set for hooks too.)
func claudeAbove(ancestors []int, procs procTable) bool {
	for _, pid := range ancestors[min(1, len(ancestors)):] {
		if p, ok := procs.lookup(pid); ok && exeName(p.exe) == "claude" {
			return true
		}
	}
	return false
}

func (o origin) headers(getenv func(string) string) [][2]string {
	termSession := getenv("ITERM_SESSION_ID")
	if termSession == "" {
		termSession = getenv("TERM_SESSION_ID")
	}
	if termSession == "" {
		termSession = getenv("WT_SESSION") // Windows Terminal
	}
	ancestors := make([]string, len(o.ancestors))
	for i, pid := range o.ancestors {
		ancestors[i] = strconv.Itoa(pid)
	}
	pid := ""
	if o.harness > 1 {
		pid = strconv.Itoa(o.harness)
	}
	return [][2]string{
		{"X-KD-Surface", o.surface},
		{"X-KD-Bundle", o.bundle},
		{"X-KD-Term", getenv("TERM_PROGRAM")},
		{"X-KD-Term-Session", termSession},
		{"X-KD-Tmux-Pane", getenv("TMUX_PANE")},
		{"X-KD-Tty", o.tty},
		{"X-KD-Pid", pid},
		{"X-KD-Ancestors", strings.Join(ancestors, ",")},
		{"X-KD-Project", o.project},
	}
}

// exeName is the lowercase file name of an executable path, without ".exe".
func exeName(exe string) string {
	exe = strings.ReplaceAll(exe, `\`, "/")
	if i := strings.LastIndex(exe, "/"); i >= 0 {
		exe = exe[i+1:]
	}
	return strings.TrimSuffix(strings.ToLower(exe), ".exe")
}

// isShell: Kiro starts hooks through `sh -c` (POSIX) or `cmd.exe /d /s /c` (Windows); Claude
// Code on Windows through Git Bash or PowerShell (pwsh ends in "sh" too).
func isShell(exe string) bool {
	name := strings.TrimPrefix(exeName(exe), "-") // "-zsh": a login shell
	return strings.HasSuffix(name, "sh") || name == "cmd" || name == "powershell"
}

// isKiroCliAgent: kiro-cli's detached agent lives in kiro-cli's own folder.
func isKiroCliAgent(exe string) bool {
	return strings.Contains(strings.ToLower(strings.ReplaceAll(exe, `\`, "/")), "/kiro-cli/")
}

// isKiroApp: the Kiro IDE's own executable, which runs the IDE's agent harness
// (Kiro.exe on Windows; on Linux, to be confirmed: kiro).
func isKiroApp(exe string) bool {
	return exeName(exe) == "kiro"
}
