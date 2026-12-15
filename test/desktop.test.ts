// What each desktop runs (src/bridge/desktop.ts). PowerShell scripts are fixed; the values reach
// them only as environment variables, so nothing a session names can become code.

import { describe, expect, it } from "vitest";
import { desktopOS, dialogFailed, idleStep, notification, openFile, parseAnswer, parseIdle, powershell, question } from "../src/bridge/desktop";
import { toolEnv } from "../src/bridge/system";

const script = (args: string[]) => Buffer.from(args.at(-1)!, "base64").toString("utf16le");

describe("desktop commands", () => {
  it("picks macOS, Windows, or a Linux desktop for everything else", () => {
    expect(desktopOS("darwin")).toBe("darwin");
    expect(desktopOS("win32")).toBe("win32");
    expect(desktopOS("linux")).toBe("linux");
    expect(desktopOS("freebsd")).toBe("linux");
  });

  it("opens files with open, PowerShell's Start-Process, or xdg-open", () => {
    expect(openFile("/r.html", "darwin")).toEqual({ cmd: "/usr/bin/open", args: ["/r.html"] });
    const win = openFile("C:\\r & d.html", "win32");
    expect(win.env).toEqual({ KD_FILE: "C:\\r & d.html" });
    expect(script(win.args)).toContain("\nStart-Process -FilePath $env:KD_FILE\n");
    expect(script(win.args)).not.toContain("r & d");
    expect(openFile("/r.html", "linux")).toEqual({ cmd: "xdg-open", args: ["/r.html"] });
  });

  it("opens with the plugin's own kd-hook on Windows when it has one: no PowerShell start", () => {
    const kdHook = "C:\\plugin\\setup\\hooks\\bin\\windows-amd64\\kd-hook.exe";
    expect(openFile("C:\\r & d.html", "win32", kdHook)).toEqual({ cmd: kdHook, args: ["_open", "C:\\r & d.html"] });
    expect(openFile("/r.html", "darwin", kdHook)).toEqual({ cmd: "/usr/bin/open", args: ["/r.html"] });
  });

  it("shows a toast on Windows with the text in the environment", () => {
    const step = notification({ title: "Kiro: shop", message: "'; Remove-Item C:\\ #", tag: "ki-deck-sess_1", sound: "Glass" }, "win32")!;
    expect(step.cmd).toMatch(/WindowsPowerShell\\v1\.0\\powershell\.exe$/);
    expect(step.args.slice(0, 4)).toEqual(["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand"]);
    expect(step.env).toEqual({ KD_TITLE: "Kiro: shop", KD_MESSAGE: "'; Remove-Item C:\\ #", KD_TAG: "ki-deck-sess_1" });
    expect(script(step.args)).toContain("ToastNotificationManager");
    expect(script(step.args)).not.toContain("Remove-Item");
  });

  it("uses notify-send on Linux when it is there, and nothing otherwise", () => {
    expect(notification({ title: "t", message: "m" }, "linux", "/usr/bin/notify-send")).toEqual({ cmd: "/usr/bin/notify-send", args: ["--app-name=ki-deck", "t", "m"] });
    expect(notification({ title: "t", message: "m" }, "linux")).toBeUndefined();
  });

  it("reads the setup question's answer on each desktop", () => {
    expect(parseAnswer("darwin", "Set up", { ok: true, stdout: "Set up\n" })).toBe("yes");
    expect(parseAnswer("darwin", "Set up", { ok: true, stdout: "Not now\n" })).toBe("no");
    expect(parseAnswer("darwin", "Set up", { ok: true, stdout: "later\n" })).toBe("later");
    expect(parseAnswer("win32", "Set up", { ok: true, stdout: "yes\r\n" })).toBe("yes");
    expect(parseAnswer("win32", "Set up", { ok: true, stdout: "later\r\n" })).toBe("later");
    expect(parseAnswer("linux", "Set up", { ok: false, stdout: "", code: 5 })).toBe("later");
    expect(parseAnswer("linux", "Set up", { ok: false, stdout: "", code: 1 })).toBe("no");
    expect(question("ki-deck", "x", "Set up", 900, "linux")).toBeUndefined(); // no zenity
  });

  it("asks with kd-hook.exe on Windows, with the values as plain arguments", () => {
    const step = question("ki-deck", "'; Remove-Item C:\\ #", "Set up", 900, "win32", { kdHook: "C:\\x\\kd-hook.exe" })!;
    expect(step).toEqual({ cmd: "C:\\x\\kd-hook.exe", args: ["_dialog", "ki-deck", "'; Remove-Item C:\\ #\n\nYes: Set up    No: Not now", "900"] });
    expect(question("ki-deck", "x", "Set up", 900, "win32")).toBeUndefined(); // no kd-hook: nobody to ask
  });

  it("tells a question that could not be shown from an answer", () => {
    expect(dialogFailed("win32", { ok: false })).toBe(true);
    expect(dialogFailed("darwin", { ok: false })).toBe(true);
    expect(dialogFailed("win32", { ok: true })).toBe(false);
    expect(dialogFailed("linux", { ok: false, code: 1 })).toBe(false); // zenity: Not now
    expect(dialogFailed("linux", { ok: false, code: 5 })).toBe(false); // zenity: timeout
    expect(dialogFailed("linux", { ok: false, code: 255 })).toBe(true);
  });

  it("reads the time since the last input", () => {
    expect(idleStep("darwin")?.cmd).toBe("/usr/sbin/ioreg");
    expect(parseIdle("darwin", '| | "HIDIdleTime" = 61000000000')).toBe(61);
    expect(idleStep("win32", "C:\\x\\kd-hook.exe")).toEqual({ cmd: "C:\\x\\kd-hook.exe", args: ["_idle"] });
    expect(idleStep("win32")).toBeUndefined(); // no kd-hook: pushes always go out
    expect(parseIdle("win32", "125000\r\n")).toBe(125);
    expect(parseIdle("win32", "")).toBeUndefined();
    expect(idleStep("linux")).toBeUndefined();
  });

  it("encodes PowerShell scripts as UTF-16LE, as -EncodedCommand wants, with errors as plain text", () => {
    const text = script(powershell("Write-Output 'ä'").args);
    expect(text).toContain("\nWrite-Output 'ä'\n");
    expect(text).toContain("$ProgressPreference = 'SilentlyContinue'");
    expect(text).toContain("catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }");
  });
});

describe("tool environment", () => {
  it("has one PATH on Windows, whatever its spelling", () => {
    const saved = { ...process.env };
    try {
      process.env.ELECTRON_RUN_AS_NODE = "1";
      const env = toolEnv("win32");
      const keys = Object.keys(env).filter((k) => k.toUpperCase() === "PATH");
      expect(keys).toHaveLength(1);
      expect(env.ELECTRON_RUN_AS_NODE).toBeUndefined(); // Kiro.exe must start as the app
    } finally {
      process.env = saved;
    }
  });
});
