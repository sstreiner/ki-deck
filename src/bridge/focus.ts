// Brings the window, tab or pane of a session to the front. planFocus is pure: it returns
// alternatives (each a list of commands), tried in order until one fully succeeds.
// AppleScript receives values as argv, never through string building.

import { openFile, type DesktopOS, type Step } from "./desktop";
import { homedir } from "node:os";
import { isWithin, windowFolder } from "./paths";
import type { Session } from "./sessions";
import type { Executables } from "./system";

export type { Step };

export type FocusPlan = Step[][];

/** The Kiro IDE's ID on every OS: kd-hook reports it for IDE chats and Kiro's own terminal. */
export const KIRO_BUNDLE = "dev.kiro.desktop";
const OPEN = "/usr/bin/open";
const OSASCRIPT = "/usr/bin/osascript";

const ITERM_SELECT_SESSION = `on run argv
  set wanted to item 1 of argv
  tell application "iTerm2"
    repeat with w in windows
      repeat with t in tabs of w
        repeat with s in sessions of t
          if unique id of s is wanted then
            select w
            tell t to select
            tell s to select
            activate
            return "ok"
          end if
        end repeat
      end repeat
    end repeat
  end tell
  error "session not found"
end run`;

const TERMINAL_SELECT_TTY = `on run argv
  set wanted to item 1 of argv
  tell application "Terminal"
    repeat with w in windows
      repeat with t in tabs of w
        if tty of t is wanted then
          set selected of t to true
          set index of w to 1
          activate
          return "ok"
        end if
      end repeat
    end repeat
  end tell
  error "tab not found"
end run`;

/** Where a VS Code session lives when kd-hook saw no bundle ID. */
const VSCODE_BUNDLE = "com.microsoft.VSCode";
/**
 * URL schemes of the editors whose Claude Code extension opens a conversation by link: VS Code,
 * its Insiders build, and Kiro (its `urlProtocol` is `kiro`).
 */
const VSCODE_SCHEMES: Readonly<Record<string, string>> = { "com.microsoft.VSCode": "vscode", "com.microsoft.VSCodeInsiders": "vscode-insiders", [KIRO_BUNDLE]: "kiro" };
/**
 * The OS hands an editor's link to its last active window, so the link waits until the window
 * the plan raised is that one: with two windows open, an immediate link could reach the other.
 */
export const LINK_DELAY_MS = 400;

const activate = (bundle: string): Step => ({ cmd: OPEN, args: ["-b", bundle] });
const openIn = (bundle: string, path: string): Step => ({ cmd: OPEN, args: ["-b", bundle, path] });

/** Longest open IDE workspace folder that contains `cwd` (Windows paths compare without case). */
export function ideRootFor(cwd: string, ideRoots: string[]): string | undefined {
  return ideRoots.filter((root) => isWithin(cwd, root)).sort((a, b) => b.length - a.length)[0];
}

/**
 * `transcript`: a deck session's Markdown transcript, its only window. `link`: false when the
 * window's companion opens a Claude Code conversation itself (Bridge.showInWindow), so the plan
 * only raises the window.
 */
export function planFocus(s: Session, ideRoots: string[], bins: Executables, transcript?: string, os: DesktopOS = "darwin", link = true): FocusPlan {
  if (os === "win32" || os === "linux") return planByPath(s, ideRoots, bins, transcript, os, link);
  const plans: FocusPlan = [];
  const o = s.origin;

  if (s.surface === "deck") {
    // Opened in Kiro, else in the default text editor.
    if (transcript) plans.push([openIn(KIRO_BUNDLE, transcript)], [{ cmd: OPEN, args: ["-t", transcript] }]);
    return plans;
  }

  if (s.surface === "ide" && s.agent !== "kiro") return planVsCode(s, link);

  if (s.surface === "ide") {
    // Opening the folder in the running Kiro raises the window that has it open (tested on
    // Kiro 1.4.121). `open` hands it over in about 0.1 s; the `kiro` launcher takes over 1 s,
    // and Stream Deck reports its short-lived second Kiro process as "Kiro quit".
    if (s.cwd) plans.push([openIn(KIRO_BUNDLE, s.cwd)]);
    plans.push([activate(KIRO_BUNDLE)]);
    return plans;
  }

  if (o.tmuxPane && bins.tmux) {
    const tmux = bins.tmux;
    plans.push([
      { cmd: tmux, args: ["select-window", "-t", o.tmuxPane] },
      { cmd: tmux, args: ["select-pane", "-t", o.tmuxPane] },
      ...(o.bundle ? [activate(o.bundle)] : []),
    ]);
  }
  if (o.term === "iTerm.app" && o.termSession) {
    const uuid = o.termSession.includes(":") ? o.termSession.slice(o.termSession.indexOf(":") + 1) : o.termSession;
    plans.push([{ cmd: OSASCRIPT, args: ["-e", ITERM_SELECT_SESSION, uuid] }]);
  }
  if (o.term === "Apple_Terminal" && o.tty && o.tty !== "??") {
    plans.push([{ cmd: OSASCRIPT, args: ["-e", TERMINAL_SELECT_TTY, `/dev/${o.tty}`] }]);
  }
  if (o.bundle === KIRO_BUNDLE) {
    // kiro-cli inside Kiro's integrated terminal: focus the window whose workspace contains it.
    const root = ideRootFor(s.cwd, ideRoots);
    if (root) plans.push([openIn(KIRO_BUNDLE, root)]);
  }
  if (o.bundle) plans.push([activate(o.bundle)]);
  return plans;
}

/**
 * Claude Code's panel and Copilot chats in VS Code, Kiro (Claude Code's extension runs there too)
 * or another editor: opening the window's own folder raises the window that has it (as for Kiro's
 * chats), and Claude Code's extension then shows the conversation for
 * `<scheme>://anthropic.claude-code/open?session=<id>` (CLAUDE_CODE.md section 11.4), which the OS
 * hands to the editor's last active window: so the link waits LINK_DELAY_MS for the raise. Only
 * the folder the agent names as its window's (`origin.project`) is opened, never cwd: cwd follows
 * `cd`, and a folder no window has open, or the home folder of a window without one, would make
 * the editor open a new window. Without a folder the app is only brought forward. Copilot has no
 * link for a chat (yet).
 */
function planVsCode(s: Session, withLink: boolean): FocusPlan {
  const bundle = s.origin.bundle || VSCODE_BUNDLE;
  const scheme = VSCODE_SCHEMES[bundle];
  const link: Step[] =
    withLink && s.agent === "claude" && scheme ? [{ cmd: OPEN, args: [claudeSessionLink(scheme, s.id)], delayMs: LINK_DELAY_MS }] : [];
  const folder = windowFolder(s.origin.project, homedir());
  const plans: FocusPlan = [];
  if (folder) plans.push([openIn(bundle, folder), ...link]);
  plans.push([activate(bundle), ...link]);
  return plans;
}

/** The link Claude Code's extension opens a conversation for (its URI handler, path `/open`). */
export function claudeSessionLink(scheme: string, sessionId: string): string {
  return `${scheme}://anthropic.claude-code/open?session=${encodeURIComponent(sessionId)}`;
}

/**
 * Windows and Linux have no bundle IDs to open a folder with: the Kiro app is started by path
 * with the folder, which hands it to the running Kiro (single instance, as in VS Code), and
 * that raises the window that has it open. Never without a folder: that may open a new window.
 * Terminals cannot be raised by session there; tmux panes are still selected on Linux.
 */
function planByPath(s: Session, ideRoots: string[], bins: Executables, transcript: string | undefined, os: "win32" | "linux", link: boolean): FocusPlan {
  if (s.surface === "ide" && s.agent !== "kiro") return planEditorByPath(s, bins, os, link);
  const plans: FocusPlan = [];
  const kiro = bins.kiroApp;
  if (s.surface === "deck") {
    if (transcript) {
      if (kiro) plans.push([{ cmd: kiro, args: [transcript] }]);
      plans.push([openFile(transcript, os, bins.kdHook)]);
    }
    return plans;
  }
  if (s.surface === "ide") {
    if (kiro && s.cwd) plans.push([{ cmd: kiro, args: [s.cwd] }]);
    return plans;
  }
  const o = s.origin;
  if (os === "linux" && o.tmuxPane && bins.tmux) {
    plans.push([
      { cmd: bins.tmux, args: ["select-window", "-t", o.tmuxPane] },
      { cmd: bins.tmux, args: ["select-pane", "-t", o.tmuxPane] },
    ]);
  }
  if (o.bundle === KIRO_BUNDLE && kiro) {
    const root = ideRootFor(s.cwd, ideRoots);
    if (root) plans.push([{ cmd: kiro, args: [root] }]);
  }
  return plans;
}

/**
 * Claude Code's panel and Copilot chats on Windows and Linux, as planVsCode on the Mac: the
 * editor started by path with the window's folder (`origin.project`, never cwd) hands it to the
 * running instance, which raises the window that has it open; then Claude Code's link opens the
 * conversation. There are no bundle IDs to tell editors apart, so a chat outside Kiro is taken to
 * be VS Code's. Without the app or a folder only the link is opened, which the OS hands to the
 * editor's last active window; a Copilot chat then has no plan.
 */
function planEditorByPath(s: Session, bins: Executables, os: "win32" | "linux", withLink: boolean): FocusPlan {
  const inKiro = s.origin.bundle === KIRO_BUNDLE;
  const app = inKiro ? bins.kiroApp : bins.vscodeApp;
  const link = withLink && s.agent === "claude" ? openFile(claudeSessionLink(inKiro ? "kiro" : "vscode", s.id), os, bins.kdHook) : undefined;
  const folder = windowFolder(s.origin.project, homedir());
  const plans: FocusPlan = [];
  if (app && folder) plans.push([{ cmd: app, args: [folder] }, ...(link ? [{ ...link, delayMs: LINK_DELAY_MS }] : [])]);
  if (link) plans.push([link]);
  return plans;
}

/** The app to bring forward from a notification click (macOS). */
export function appBundleFor(s: Session): string {
  return s.surface === "ide" || s.surface === "deck" ? KIRO_BUNDLE : s.origin.bundle || "com.apple.Terminal";
}
