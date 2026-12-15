// Process helpers. Stream Deck starts plugins with a minimal PATH, so executables are
// looked up in the usual install locations, and commands always run without a shell.

import { execFile, spawn, type ChildProcess } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join } from "node:path";

export interface RunResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  /** The exit code when the command failed with one. */
  code?: number;
}

export interface RunOptions {
  /** Added to the environment of the command. */
  env?: Record<string, string>;
  /** The folder it runs in (default: the plugin's). */
  cwd?: string;
  /** Ended after this long (default 10 s). */
  timeoutMs?: number;
}

export type Runner = (cmd: string, args: string[], options?: RunOptions) => Promise<RunResult>;

export const runCommand: Runner = (cmd, args, options = {}) =>
  new Promise((resolve) => {
    const env = { ...process.env, ...options.env };
    delete env.ELECTRON_RUN_AS_NODE; // Kiro.exe must start as the app, not as Node
    // windowsHide: no console window flashes up for PowerShell or taskkill.
    const timeout = options.timeoutMs ?? 10_000;
    const settings = { timeout, env, windowsHide: true, maxBuffer: 4 * 1024 * 1024, ...(options.cwd ? { cwd: options.cwd } : {}) };
    execFile(cmd, args, settings, (err, stdout, stderr) =>
      resolve({
        ok: !err,
        stdout: String(stdout),
        stderr: err && !stderr ? (err.killed ? `no answer within ${Math.round(timeout / 1000)} s` : err.message) : String(stderr),
        ...(err && typeof err.code === "number" ? { code: err.code } : {}),
      }),
    );
  });

/** Where kiro-cli and friends are installed besides the PATH. */
function searchDirs(platform: NodeJS.Platform = process.platform): string[] {
  if (platform === "win32") {
    // The Kiro CLI installer (MSI) installs into Program Files\Kiro-Cli.
    return [join(process.env.ProgramFiles || "C:\\Program Files", "Kiro-Cli"), join(homedir(), ".local", "bin")];
  }
  return ["/opt/homebrew/bin", "/usr/local/bin", join(homedir(), ".local/bin"), "/usr/bin", "/bin"];
}

function isExecutable(path: string, platform: NodeJS.Platform): boolean {
  try {
    if (platform === "win32") return statSync(path).isFile(); // Windows has no execute bit
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * First executable called `name` in the usual locations or PATH, else the first `extra` that
 * exists. On Windows only `.exe` files count: `.cmd` and `.bat` cannot run without a shell.
 */
export function findExecutable(name: string, extra: string[] = [], platform: NodeJS.Platform = process.platform): string | undefined {
  const file = platform === "win32" && !/\.exe$/i.test(name) ? `${name}.exe` : name;
  const dirs = [...searchDirs(platform), ...(process.env.PATH ?? "").split(delimiter).filter(Boolean)];
  return [...dirs.map((d) => join(d, file)), ...extra].find((p) => isExecutable(p, platform));
}

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

export interface Executables {
  kiroCli?: string;
  /** The Kiro IDE app itself, where it is started by path (Windows: Kiro.exe; Linux: kiro). */
  kiroApp?: string;
  /** VS Code, started by path the same way for its Claude Code and Copilot chats (Windows: Code.exe; Linux: code). */
  vscodeApp?: string;
  tmux?: string;
  terminalNotifier?: string;
  notifySend?: string;
  zenity?: string;
  /** The plugin's own kd-hook (`ownKdHook` in setup.ts): on Windows it opens files and links. */
  kdHook?: string;
}

export function findExecutables(platform: NodeJS.Platform = process.platform): Executables {
  if (platform === "win32") {
    return {
      kiroCli: findExecutable("kiro-cli", [], platform),
      kiroApp: findWindowsApp("Kiro", "Kiro.exe", "kiro"),
      vscodeApp: findWindowsApp("Microsoft VS Code", "Code.exe", "code"),
    };
  }
  if (platform === "darwin") {
    return {
      kiroCli: findExecutable("kiro-cli", ["/Applications/Kiro CLI.app/Contents/MacOS/kiro-cli"], platform),
      tmux: findExecutable("tmux", [], platform),
      terminalNotifier: findExecutable("terminal-notifier", [], platform),
    };
  }
  return {
    kiroCli: findExecutable("kiro-cli", [], platform),
    kiroApp: findExecutable("kiro", [], platform),
    vscodeApp: findExecutable("code", [], platform),
    tmux: findExecutable("tmux", [], platform),
    notifySend: findExecutable("notify-send", [], platform),
    zenity: findExecutable("zenity", [], platform),
  };
}

/**
 * An editor's app on Windows (Kiro.exe, Code.exe): installed per user (the default) or for all
 * users, or next to its command (`<app folder>\bin\<command>.cmd`).
 */
function findWindowsApp(folder: string, exe: string, command: string): string | undefined {
  const local = process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local");
  const viaCommand = (process.env.PATH ?? "")
    .split(delimiter)
    .filter((d) => isExecutable(join(d, `${command}.cmd`), "win32"))
    .map((d) => join(dirname(d), exe));
  const candidates = [join(local, "Programs", folder, exe), join(process.env.ProgramFiles || "C:\\Program Files", folder, exe), ...viaCommand];
  return candidates.find((p) => isExecutable(p, "win32"));
}

/**
 * Environment for kiro-cli: Stream Deck starts plugins with a minimal PATH, and kiro-cli
 * starts its own helpers, so give it the usual install locations. Windows spells the variable
 * `Path`; a second spelling next to it would leave the child's choice to chance.
 */
export function toolEnv(platform: NodeJS.Platform = process.platform): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const key = platform === "win32" ? (Object.keys(env).find((k) => k.toUpperCase() === "PATH") ?? "Path") : "PATH";
  const path = [...new Set([...searchDirs(platform), ...(env[key] ?? "").split(delimiter).filter(Boolean)])].join(delimiter);
  if (platform === "win32") for (const k of Object.keys(env)) if (k !== key && k.toUpperCase() === "PATH") delete env[k];
  env[key] = path;
  return env;
}

/**
 * Ends a child and what it started. On Windows a kill ends only that one process, and kiro-cli
 * leaves its agent (a node process of its own) running, so the whole tree goes with taskkill.
 */
export function endProcessTree(child: ChildProcess): void {
  if (process.platform === "win32" && child.pid !== undefined && child.exitCode === null) {
    const taskkill = join(process.env.SystemRoot || "C:\\Windows", "System32", "taskkill.exe"); // by path, as the installer does
    spawn(taskkill, ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true }).on("error", () => child.kill());
    return;
  }
  child.kill("SIGTERM");
}
