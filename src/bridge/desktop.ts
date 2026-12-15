// What differs per desktop OS at run time, apart from window focus (focus.ts): opening a file,
// a notification, the setup question, and the time since the last input. Each returns a
// command for the Runner, so the bridge stays testable on any OS.
//
// Values never become code: AppleScript gets them as argv, PowerShell as environment variables
// of a fixed script (-EncodedCommand, which execution policy does not apply to), other tools as
// plain arguments. PowerShell starts slowly (0.4 to 1.5 s), and Constrained Language Mode on
// managed PCs blocks Add-Type and COM objects, so on Windows the setup question, the idle time
// and opening files come from kd-hook.exe (hooks/kd-hook/helpers_windows.go); PowerShell only
// shows toasts, where a failure costs nothing but the toast, and opens files when the plugin
// has no kd-hook of its own.

import { win32 } from "node:path";

export type DesktopOS = "darwin" | "win32" | "linux";

/** Any OS other than macOS and Windows is treated as a Linux desktop. */
export function desktopOS(platform: NodeJS.Platform = process.platform): DesktopOS {
  return platform === "darwin" || platform === "win32" ? platform : "linux";
}

export interface Step {
  cmd: string;
  args: string[];
  /** Added to the environment of the command. */
  env?: Record<string, string>;
  /** Wait this long before running it (a window raised by the step before needs a moment). */
  delayMs?: number;
}

const OPEN = "/usr/bin/open";
const OSASCRIPT = "/usr/bin/osascript";

/** Windows PowerShell 5.1, which every Windows 10 and 11 has (and which can use WinRT). */
export function powershellPath(): string {
  return win32.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
}

export function powershell(script: string, env: Record<string, string> = {}): Step {
  // Without a console, PowerShell writes progress ("Preparing modules for first use") and errors
  // to stderr as CLIXML: no progress, and errors as one plain line with exit code 1.
  const quiet = `$ProgressPreference = 'SilentlyContinue'\n$ErrorActionPreference = 'Stop'\ntry {\n${script}\n} catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }`;
  return {
    cmd: powershellPath(),
    args: ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(quiet, "utf16le").toString("base64")],
    env,
  };
}

// ---- Opening a file in its default app ----------------------------------------------------

const START_PROCESS = "Start-Process -FilePath $env:KD_FILE";

/**
 * Opens a file in its default app, or a link in the app registered for it. On Windows `kdHook`
 * (ShellExecuteW, about 50 ms) must be the plugin's own kd-hook (`ownKdHook` in setup.ts): an
 * older one would take `_open` for a hook and wait for input. Without it, PowerShell.
 */
export function openFile(file: string, os: DesktopOS, kdHook?: string): Step {
  if (os === "darwin") return { cmd: OPEN, args: [file] };
  if (os === "win32") return kdHook ? { cmd: kdHook, args: ["_open", file] } : powershell(START_PROCESS, { KD_FILE: file });
  return { cmd: "xdg-open", args: [file] };
}

// ---- Notifications -------------------------------------------------------------------------

const DISPLAY_NOTIFICATION = `on run argv
  display notification (item 2 of argv) with title (item 1 of argv) sound name (item 3 of argv)
end run`;

const DISPLAY_SILENT_NOTIFICATION = `on run argv
  display notification (item 2 of argv) with title (item 1 of argv)
end run`;

/**
 * A Windows toast, shown under Windows PowerShell's name (its app ID is registered on every
 * Windows). The tag replaces an earlier toast of the same session, like terminal-notifier's group.
 */
const TOAST = `$ErrorActionPreference = 'Stop'
[void][Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime]
$xml = [Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText02)
$text = $xml.GetElementsByTagName('text')
[void]$text.Item(0).AppendChild($xml.CreateTextNode($env:KD_TITLE))
[void]$text.Item(1).AppendChild($xml.CreateTextNode($env:KD_MESSAGE))
$toast = [Windows.UI.Notifications.ToastNotification]::new($xml)
if ($env:KD_TAG) { $toast.Tag = $env:KD_TAG; $toast.Group = 'ki-deck' }
[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe').Show($toast)`;

export interface Note {
  title: string;
  message: string;
  /** Replaces an earlier notification with the same tag. */
  tag?: string;
  /** macOS sound name; none when left out. */
  sound?: string;
}

/** The fallback notification of each OS (macOS prefers terminal-notifier, see notify.ts). */
export function notification(note: Note, os: DesktopOS, notifySend?: string): Step | undefined {
  if (os === "darwin") {
    return note.sound === undefined
      ? { cmd: OSASCRIPT, args: ["-e", DISPLAY_SILENT_NOTIFICATION, note.title, note.message] }
      : { cmd: OSASCRIPT, args: ["-e", DISPLAY_NOTIFICATION, note.title, note.message, note.sound] };
  }
  if (os === "win32") return powershell(TOAST, { KD_TITLE: note.title, KD_MESSAGE: note.message, KD_TAG: (note.tag ?? "").slice(0, 64) });
  return notifySend ? { cmd: notifySend, args: ["--app-name=ki-deck", note.title, note.message] } : undefined;
}

// ---- The setup question --------------------------------------------------------------------

/** What the setup question returns: the button, "Not now", or "later" when nobody answered. */
export type Answer = "yes" | "no" | "later";

const DIALOG = `on run argv
  try
    set answer to display dialog (item 2 of argv) with title (item 1 of argv) buttons {"Not now", (item 3 of argv)} cancel button 1 with icon note giving up after (item 4 of argv as integer)
  on error number -128
    return "Not now"
  end try
  if gave up of answer then return "later"
  return button returned of answer
end run`;

/** Programs a desktop asks with, where it needs one: kd-hook.exe on Windows, zenity on Linux. */
export interface DialogTools {
  kdHook?: string;
  zenity?: string;
}

/**
 * Windows has no message box with custom buttons: kd-hook's (MessageBox) has Yes and No and a
 * timeout. No is the default button, so a stray Return cannot start the installer.
 */
export function question(title: string, text: string, button: string, seconds: number, os: DesktopOS, tools: DialogTools = {}): Step | undefined {
  if (os === "darwin") return { cmd: OSASCRIPT, args: ["-e", DIALOG, title, text, button, String(seconds)] };
  if (os === "win32") return tools.kdHook ? { cmd: tools.kdHook, args: ["_dialog", title, `${text}\n\nYes: ${button}    No: Not now`, String(seconds)] } : undefined;
  return tools.zenity
    ? { cmd: tools.zenity, args: ["--question", `--title=${title}`, `--text=${text}`, `--ok-label=${button}`, "--cancel-label=Not now", `--timeout=${seconds}`] }
    : undefined;
}

/**
 * The question could not be shown (no desktop session, a blocked program), as opposed to an
 * answer: zenity says "Not now" (1) and the timeout (5) with exit codes, the others print them.
 */
export function dialogFailed(os: DesktopOS, result: { ok: boolean; code?: number }): boolean {
  if (result.ok) return false;
  return os !== "linux" || (result.code !== 1 && result.code !== 5);
}

/** Reads what `question` printed (or its exit code on Linux). */
export function parseAnswer(os: DesktopOS, button: string, result: { ok: boolean; stdout: string; code?: number }): Answer {
  const out = result.stdout.trim();
  if (os === "darwin") return out === button ? "yes" : out === "Not now" ? "no" : "later";
  if (os === "win32") return out === "yes" ? "yes" : out === "no" ? "no" : "later";
  if (result.ok) return "yes";
  return result.code === 5 ? "later" : "no"; // zenity: 1 is Not now, 5 the timeout
}

// ---- Time since the last keyboard or mouse input ------------------------------------------

/** `kdHook`: kd-hook.exe on Windows, which prints the milliseconds (GetLastInputInfo). */
export function idleStep(os: DesktopOS, kdHook?: string): Step | undefined {
  if (os === "darwin") return { cmd: "/usr/sbin/ioreg", args: ["-c", "IOHIDSystem", "-d", "4"] };
  if (os === "win32") return kdHook ? { cmd: kdHook, args: ["_idle"] } : undefined;
  return undefined; // Wayland has no common way; push notifications then always go out
}

export function parseIdle(os: DesktopOS, stdout: string): number | undefined {
  if (os === "darwin") {
    const m = /"HIDIdleTime" = (\d+)/.exec(stdout); // nanoseconds
    return m ? Number(m[1]) / 1e9 : undefined;
  }
  const ms = Number(stdout.trim());
  return stdout.trim() !== "" && Number.isFinite(ms) && ms >= 0 ? ms / 1000 : undefined;
}
