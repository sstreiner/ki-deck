// @ts-check
// The ki-deck installer: the Kiro side (kd-hook, the ki-deck command, config, the
// global Kiro hooks, the companion extension) and, from the repository, the Stream Deck plugin.
// One implementation for both ways in: scripts/install.sh runs it with the user's Node, and a
// packaged plugin's one-click setup (src/bridge/setup.ts) runs it from the plugin's setup/ folder
// with Stream Deck's own Node. Safe to re-run: unchanged files are skipped, changed ones are
// backed up first. Node built-ins only, so it runs before (and without) `npm ci`.
//
// What differs per OS comes in as a Platform (macos.mjs, windows.mjs).

import { createHash } from "node:crypto";
import { accessSync, chmodSync, constants, copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { basename, delimiter, dirname, join, relative, win32 } from "node:path";

export const PLUGIN_UUID = "net.streiner.ki-deck";
export const COMPANION_ID = "sstreiner.ki-deck-companion";
const CATEGORIES = ["shell", "write", "mcp"];
/** The plugin's manifest needs this Stream Deck version (Software.MinimumVersion). */
const STREAM_DECK_MIN = "7.6";
/**
 * Starts the line printed when the command may not be on the user's PATH. The packaged setup
 * (src/bridge/setup.ts) looks for it to name the command's full path in its notification.
 */
export const PATH_HINT_PREFIX = 'export PATH="';
/** The same on Windows, where the folder goes on the user's PATH (src/bridge/setup.ts). */
export const WINDOWS_PATH_HINT = "add this folder to your user PATH: ";

/**
 * Where the bridge listens for the ki-deck folder `base`: the same rule as
 * src/bridge/endpoint.ts and hooks/kd-hook/endpoint.go (test/endpoint.test.ts).
 * @param {string} base
 * @param {NodeJS.Platform} [platform]
 */
export function bridgeEndpoint(base, platform = process.platform) {
  if (platform !== "win32") return join(base, "run", "bridge.sock");
  const key = createHash("sha256").update(win32.resolve(base).toLowerCase()).digest("hex").slice(0, 16);
  return `\\\\.\\pipe\\ki-deck-${key}`;
}

/** How the hook file names kd-hook; the Windows installer writes its own (windowsHookFile). */
const POSIX_HOOK_COMMAND = '"$HOME/.ki-deck/bin/kd-hook"';

/**
 * The hook file for Windows. Kiro runs hook commands through cmd.exe there, which knows no
 * $HOME, so the commands name kd-hook.exe in the ki-deck folder: through %USERPROFILE% for
 * the usual one (cmd expands it, also inside quotes), else by its path.
 * @param {string} json hooks/ki-deck.json
 * @param {string} base
 * @param {string} home
 */
export function windowsHookFile(json, base, home) {
  const command = win32.resolve(base) === win32.resolve(home, ".ki-deck") ? '"%USERPROFILE%\\.ki-deck\\bin\\kd-hook.exe"' : `"${win32.join(base, "bin", "kd-hook.exe")}"`;
  const file = JSON.parse(json);
  for (const hook of file.hooks ?? []) {
    if (typeof hook?.action?.command === "string") hook.action.command = hook.action.command.replace(POSIX_HOOK_COMMAND, command);
  }
  return `${JSON.stringify(file, null, 2)}\n`;
}

/** The name of ki-deck's Claude Code plugin, a folder in ~/.claude/skills that Claude Code loads by itself. */
export const CLAUDE_PLUGIN = "ki-deck";

/**
 * How long Claude Code lets ki-deck's PermissionRequest hook run: 8 hours. Its prompt in VS Code
 * stays open until someone answers, also while the Mac sleeps (Claude Code's clock counts the
 * sleep), so the deck shows it as long; with the default 600 s it left the deck after ten minutes.
 * kd-hook (permissionTimeout) and the bridge (PERMISSION_WAIT_MS) answer just before.
 */
export const PERMISSION_HOOK_SECONDS = 8 * 3600;

/**
 * The plugin's hooks/hooks.json. kd-hook is started directly with its arguments (`command` plus
 * `args`, no shell): Claude Code would otherwise run hooks through sh, Git Bash or PowerShell,
 * each quoting differently. Claude Code runs all matching hooks of an event at once, so one
 * combined PreToolUse hook reports and gates (CLAUDE_CODE.md section 11). PermissionRequest runs
 * when Claude Code is about to show its own prompt: the deck shows it too, as it does Kiro's
 * (kd-hook `permission`), for as long as the prompt may stay open (PERMISSION_HOOK_SECONDS).
 * @param {string} kdHook absolute path of kd-hook
 */
export function claudeHooks(kdHook) {
  const hook = (/** @type {string} */ mode, timeout = 5) => ({ type: "command", command: kdHook, args: [mode, "--agent", "claude"], timeout });
  const observe = (/** @type {boolean} */ tools) => [{ ...(tools ? { matcher: "*" } : {}), hooks: [hook("observe")] }];
  const file = {
    description: "ki-deck: reports Claude Code sessions to Stream Deck, and holds gated tool calls for a decision on the deck.",
    hooks: {
      SessionStart: observe(false),
      UserPromptSubmit: observe(false),
      PreToolUse: [{ matcher: "*", hooks: [hook("pretool", 600)] }],
      PermissionRequest: [{ matcher: "*", hooks: [hook("permission", PERMISSION_HOOK_SECONDS)] }],
      PostToolUse: observe(true),
      PostToolUseFailure: observe(true),
      Stop: observe(false),
      // A turn that an API error or Esc ends sends one of these instead of Stop (Interrupt from
      // Claude Code 2.1.335); without them a held prompt and "Working" stayed until the next prompt.
      StopFailure: observe(false),
      Interrupt: observe(false),
      SessionEnd: observe(false),
      PreCompact: observe(false),
      PostCompact: observe(false),
    },
  };
  return `${JSON.stringify(file, null, 2)}\n`;
}

/** The plugin's .claude-plugin/plugin.json. @param {string} version */
export function claudePluginManifest(version) {
  const manifest = {
    name: CLAUDE_PLUGIN,
    version: version || "0.0.0",
    description: "Track and steer Claude Code sessions from an Elgato Stream Deck: ki-deck's hooks. Installed by the ki-deck installer.",
    author: { name: "sstreiner" },
    homepage: "https://github.com/sstreiner/ki-deck",
    license: "MIT",
  };
  return `${JSON.stringify(manifest, null, 2)}\n`;
}

/**
 * Copilot's hook file (~/.copilot/hooks/ki-deck.json, read by VS Code's Copilot chats and the
 * Copilot CLI). PascalCase events send what kd-hook and the bridge read: snake_case fields and
 * Claude Code's tool names (COPILOT.md section 11.1).
 *
 * Two entries per event, because two programs read this file and neither accepts the other's form:
 *  1. `exec` plus `args`: the Copilot runtime (VS Code's default "Copilot" harness and the Copilot
 *     CLI) starts kd-hook directly. A shell command would start PowerShell on Windows for every
 *     hook, about 0.5 s each, where kd-hook takes a few milliseconds. VS Code's older "Local"
 *     harness knows no `exec` and skips this entry.
 *  2. `bash` and `powershell`: for the Local harness, which an organization can still make the
 *     default by policy (VS Code 1.142 and later) and which anyone can pick for a chat. The runtime
 *     refuses an entry that has `exec` next to a shell command ("Specify either 'exec' ... or
 *     'bash'/'powershell'/'command' (shell), but not both — hook will be skipped"), so it skips
 *     this one and it never runs twice; its `exec` is a no-op (`kd-hook _skip`) in case a later
 *     runtime starts it anyway. The price is one line per event in the runtime's log.
 * Checked against VS Code 1.151 and its runtime 2.0.12. Drop the second entry when the Local
 * harness is gone (announced for February 2027).
 * @param {string} kdHook absolute path of kd-hook
 */
export function copilotHooks(kdHook) {
  const hook = (/** @type {string} */ mode, timeoutSec = 5) => [
    { type: "command", exec: kdHook, args: [mode, "--agent", "copilot"], timeoutSec },
    {
      type: "command",
      exec: kdHook,
      args: ["_skip"],
      bash: `"${kdHook}" ${mode} --agent copilot`,
      powershell: `& "${kdHook}" ${mode} --agent copilot`,
      timeoutSec,
    },
  ];
  const file = {
    version: 1,
    hooks: {
      SessionStart: hook("observe"),
      UserPromptSubmit: hook("observe"),
      PreToolUse: hook("pretool", 600),
      PostToolUse: hook("observe"),
      PostToolUseFailure: hook("observe"),
      Stop: hook("observe"),
      SessionEnd: hook("observe"),
      PreCompact: hook("observe"),
    },
  };
  return `${JSON.stringify(file, null, 2)}\n`;
}

export const USAGE = `Usage: scripts/install.sh [options]      (Windows: scripts\\install.cmd [options])

  --yes, -y          Accept the plan without asking (required when not run from a terminal)
  --dry-run, -n      Show what would change, change nothing
  --gate LIST        Gate these categories through Stream Deck from the start,
                     comma-separated: shell,write,mcp (default: none, Mirror mode)
  --skip-plugin      Only install the Kiro side
  --dev              Also enable Stream Deck developer mode (debugger, inspector)
  --help, -h         Show this help`;

const NEXT_STEPS = `
Next steps
  1. Start a NEW chat session in Kiro (and restart any kiro-cli session) so the hooks load,
     send one prompt, then run: ki-deck doctor. The same for Claude Code (a new session, or
     /reload-plugins in an open one) and Copilot (a new chat), when the installer found them.
  2. Reload open Kiro windows (Command Palette -> Developer: Reload Window) so the companion
     extension loads; then the deck can answer Kiro's own IDE approval prompts. Reload open
     VS Code windows too: there it reads Copilot's limits, once you allow it.
  3. Put the keys on your devices: ki-deck profiles (Stream Deck asks once per device), or drag
     the actions from the "ki-deck" category in the Stream Deck app.
  4. Stream Deck Mobile: device menu (top left) -> Add Mobile Device, scan the code with the app.
  5. Gate approvals when you are ready: ki-deck gate shell on
Something does not work? Run ki-deck debug-report and send the file it writes.`;

/**
 * @typedef {object} RunResult
 * @property {boolean} ok
 * @property {string} stdout
 * @property {string} stderr
 */

/**
 * @typedef {object} RunOptions
 * @property {string} [cwd]
 * @property {boolean} [inherit] Stream the output (and take stdin) instead of capturing it.
 * @property {number} [timeoutMs]
 */

/** @typedef {(cmd: string, args: string[], options?: RunOptions) => Promise<RunResult>} Runner */

/**
 * What differs per OS.
 * @typedef {object} Platform
 * @property {"posix" | "windows"} style How commands run: through sh, with symlinks and modes; or
 *   through cmd.exe, where Kiro does not expand $HOME and commands need .exe or .cmd files.
 * @property {string} machine "Mac" or "PC", for the plan ("every session on this Mac").
 * @property {string[]} requiredTools On the PATH for the Kiro side (none on macOS and Windows today).
 * @property {() => [string, string]} kdHookTarget Go's OS and architecture of the kd-hook build that runs here.
 * @property {boolean} offersNotifier Offer terminal-notifier (macOS).
 * @property {(dir: string, dry: boolean) => Promise<"present" | "added" | "failed">} [addToUserPath]
 *   Windows: puts a folder on the user's PATH (new terminals see it).
 * @property {() => string} checkSystem The OS and its version ("macOS 26.6.2"); throws when unsupported.
 * @property {(name: string) => string} appVersion The version of an installed app, "" when it is missing.
 * @property {() => string | undefined} bundledKiro Kiro IDE's own `kiro` launcher, for when the command is not on the PATH.
 * @property {() => string | undefined} bundledCode VS Code's own `code` launcher, for when the command is not on the PATH.
 * @property {string} pluginsDir Stream Deck's plugin folder.
 * @property {string[]} sharedBinDirs Folders often on the PATH that the command may be linked into, after ~/.local/bin and ~/bin.
 * @property {string} shellProfile Where a PATH line goes, for the hint.
 * @property {string} streamDeckLog
 * @property {() => Promise<string | undefined>} loginShellPath The PATH a new terminal gets.
 * @property {() => boolean} streamDeckRunning
 * @property {() => Promise<void>} quitStreamDeck
 * @property {() => Promise<void>} openStreamDeck
 */

/**
 * @typedef {object} Deps
 * @property {string} root The folder holding scripts/, hooks/, bin/ and config/: the repository, or a package's setup/.
 * @property {string} home
 * @property {NodeJS.ProcessEnv} env
 * @property {string} nodeVersion The running Node's version ("24.11.0"), which also builds the plugin.
 * @property {boolean} interactive Stdin is a terminal.
 * @property {(question: string) => Promise<string>} ask
 * @property {(text: string) => void} out
 * @property {(text: string) => void} err
 * @property {(text: string) => void} [log] For the install log only, not the screen (install() sets it).
 * @property {Runner} run
 * @property {Platform} platform
 * @property {() => Date} [now]
 * @property {(ms: number) => Promise<void>} [sleep]
 * @property {(socketPath: string) => Promise<number | undefined>} [bridgePid]
 * @property {(pid: number) => boolean} [isAlive] Whether a process runs (the cleanup asks it).
 */

/**
 * @typedef {object} Options
 * @property {boolean} yes
 * @property {boolean} dry
 * @property {boolean} skipPlugin
 * @property {boolean} dev
 * @property {boolean} help
 * @property {string[] | undefined} gate Categories to gate, or undefined to keep the current ones.
 */

/** An error the installer reports as `install: <message>`, optionally after the usage text. */
export class Fail extends Error {
  /** @param {string} message @param {boolean} [usage] */
  constructor(message, usage = false) {
    super(message);
    this.usage = usage;
  }
}

/** @param {string[]} argv @returns {Options} */
export function parseArgs(argv) {
  /** @type {Options} */
  const options = { yes: false, dry: false, skipPlugin: false, dev: false, help: false, gate: undefined };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--yes" || arg === "-y") options.yes = true;
    else if (arg === "--dry-run" || arg === "-n") options.dry = true;
    else if (arg === "--skip-plugin") options.skipPlugin = true;
    else if (arg === "--dev") options.dev = true;
    else if (arg === "--help" || arg === "-h") return { ...options, help: true };
    else if (arg === "--gate") {
      const list = argv[++i];
      if (list === undefined) throw new Fail("--gate needs a list, for example --gate shell,mcp");
      options.gate = list.split(/[\s,]+/).filter(Boolean);
    } else throw new Fail(`unknown option: ${arg}`, true);
  }
  for (const c of options.gate ?? []) {
    if (!CATEGORIES.includes(c)) throw new Fail(`unknown gate category '${c}' (use shell, write, mcp)`);
  }
  return options;
}

/** True when dotted version `a` is at least `b`, comparing major and minor. @param {string} a @param {string} b */
export function versionAtLeast(a, b) {
  const [x1 = 0, x2 = 0] = a.split(".").map((n) => Number.parseInt(n, 10) || 0);
  const [y1 = 0, y2 = 0] = b.split(".").map((n) => Number.parseInt(n, 10) || 0);
  return x1 !== y1 ? x1 > y1 : x2 >= y2;
}

/** The first executable called `name` on `path`. @param {string} name @param {string | undefined} path */
export function which(name, path) {
  // Windows finds `npm` as npm.cmd and `kiro-cli` as kiro-cli.exe; it has no execute bit.
  const names = process.platform === "win32" ? [".exe", ".cmd", ".bat", ""].map((ext) => name + ext) : [name];
  for (const dir of (path ?? "").split(delimiter)) {
    if (!dir) continue;
    for (const file of names) {
      const candidate = join(dir, file);
      try {
        if (!statSync(candidate).isFile()) continue;
        accessSync(candidate, constants.X_OK);
        return candidate;
      } catch {
        // not here
      }
    }
  }
  return undefined;
}

/** The PID of the bridge answering on `socketPath`, undefined when none does. @param {string} socketPath @returns {Promise<number | undefined>} */
export function bridgePid(socketPath) {
  return new Promise((resolve) => {
    const req = request({ socketPath, path: "/v1/health", timeout: 1000 }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => (body += chunk));
      res.on("end", () => {
        try {
          const pid = JSON.parse(body).pid;
          resolve(res.statusCode === 200 && typeof pid === "number" ? pid : undefined);
        } catch {
          resolve(undefined);
        }
      });
    });
    req.on("timeout", () => req.destroy());
    req.on("error", () => resolve(undefined));
    req.end();
  });
}

/** @param {string} path */
function readText(path) {
  try {
    return readFileSync(path, "utf8").trim();
  } catch {
    return "";
  }
}

/** Where `path` links to: undefined when nothing is there, null when it is not a symlink. @param {string} path */
function linkTarget(path) {
  try {
    return lstatSync(path).isSymbolicLink() ? readlinkSync(path) : null;
  } catch {
    return undefined;
  }
}

/**
 * A symlink the installer may replace: this user's, and either pointing nowhere or at another
 * ki-deck (an older install). Other users' links in a shared folder stay as they are.
 * @param {string} link
 */
function replaceableLink(link) {
  try {
    const st = lstatSync(link);
    if (!st.isSymbolicLink() || st.uid !== process.getuid?.()) return false;
    return !existsSync(link) || basename(readlinkSync(link)) === "ki-deck";
  } catch {
    return false;
  }
}

/** The version in a plugin folder's manifest ("0.12.0"), "" when unreadable. @param {string} dir */
function pluginVersion(dir) {
  try {
    const version = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")).Version;
    return typeof version === "string" ? version.replace(/\.0$/, "") : "";
  } catch {
    return "";
  }
}

/** Both paths name the same file (after symlinks), or the same path when one does not exist. @param {string} a @param {string} b */
function samePath(a, b) {
  const real = (/** @type {string} */ p) => {
    try {
      return realpathSync(p);
    } catch {
      return p;
    }
  };
  return real(a) === real(b);
}

/** @param {string} dir */
function isWritableDir(dir) {
  try {
    if (!statSync(dir).isDirectory()) return false;
    accessSync(dir, constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

/** An editor's extension folder holds an extension (`<publisher>.<name>-<version>`). @param {string} dir @param {string} prefix */
function hasExtension(dir, prefix) {
  try {
    return readdirSync(dir).some((name) => name.startsWith(prefix));
  } catch {
    return false;
  }
}

/** The most recently written .vsix in `dir`. @param {string} dir */
function newestVsix(dir) {
  try {
    return readdirSync(dir)
      .filter((f) => f.endsWith(".vsix"))
      .map((f) => join(dir, f))
      .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0];
  } catch {
    return undefined;
  }
}

/** How many backups of each file or folder an install keeps: the newest. */
export const BACKUPS_KEPT = 3;

/**
 * The backups to delete: all but the newest `keep` of each kind. Backups are named
 * <name>.<YYYYMMDD-HHMMSS> (a file an install replaced, a plugin copy it set aside) or
 * <name>-<YYYYMMDD-HHMMSS> (profiles that `ki-deck profiles --replace` swapped out), so the stamp
 * orders them. Anything without a stamp is not a backup and stays.
 * @param {string[]} names
 * @param {number} [keep]
 */
export function prunableBackups(names, keep = BACKUPS_KEPT) {
  /** @type {Map<string, Array<{ name: string, stamp: string }>>} */
  const kinds = new Map();
  for (const name of names) {
    const m = /^(.+)[.-](\d{8}-\d{6})$/.exec(name);
    if (!m?.[1] || !m[2]) continue;
    kinds.set(m[1], [...(kinds.get(m[1]) ?? []), { name, stamp: m[2] }]);
  }
  return [...kinds.values()].flatMap((list) => list.sort((a, b) => b.stamp.localeCompare(a.stamp)).slice(keep).map((b) => b.name));
}

/**
 * The traces companions wrote for Kiro windows that are closed now (run/companion-<pid>.jsonl,
 * one per window, and from companion 0.11.1 its older part `.jsonl.1`), except the newest window's:
 * `ki-deck doctor` reads it for "companion observed Kiro". A companion that starts removes them
 * too (src/companion/trace.ts); this covers the time no Kiro window opens.
 * @param {string} runDir
 * @param {(pid: number) => boolean} isAlive
 */
export function closedWindowTraces(runDir, isAlive) {
  const traces = (existsSync(runDir) ? readdirSync(runDir) : [])
    .map((name) => ({ name, pid: Number(/^companion-(\d+)\.jsonl(?:\.1)?$/.exec(name)?.[1] ?? 0) }))
    .filter((t) => t.pid > 1);
  const newest = traces
    .filter((t) => !t.name.endsWith(".1"))
    .map((t) => ({ ...t, mtime: statSync(join(runDir, t.name)).mtimeMs }))
    .sort((a, b) => b.mtime - a.mtime)[0]?.pid;
  return traces.filter((t) => t.pid !== newest && !isAlive(t.pid)).map((t) => t.name);
}

/** Bytes in a file or folder, links not followed. @param {string} path @returns {number} */
function sizeOf(path) {
  try {
    const st = lstatSync(path);
    if (!st.isDirectory()) return st.size;
    return readdirSync(path).reduce((sum, name) => sum + sizeOf(join(path, name)), 0);
  } catch {
    return 0;
  }
}

/** @param {number} bytes */
const megabytes = (bytes) => (bytes >= 1_048_576 ? `${(bytes / 1_048_576).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`);

/** A process with this PID runs (as any user). @param {number} pid */
function processAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return /** @type {NodeJS.ErrnoException} */ (error).code === "EPERM";
  }
}

/** Local time as YYYYMMDD-HHMMSS. @param {Date} d */
function stamp(d) {
  const p = (/** @type {number} */ n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/** Install logs kept in ~/.ki-deck/logs (`ki-deck debug-report` includes the newest). */
export const INSTALL_LOGS_KEPT = 5;

/**
 * Runs the installer. Resolves to the exit code; never rejects. Each run that was allowed to
 * change something (--yes, as the Windows setup and the macOS package run it, or a yes to the
 * plan) leaves a log in ~/.ki-deck/logs: what it printed, and every command it ran with its
 * result (on screen only when it streams its output), so a failed or partial install on
 * someone else's machine can be read afterwards. A run that was refused or declined changes
 * nothing, so it writes no log either: not even ~/.ki-deck appears.
 * @param {string[]} argv
 * @param {Deps} deps
 * @returns {Promise<number>}
 */
export async function install(argv, deps) {
  const started = (deps.now ?? (() => new Date()))();
  /** @type {string[]} */
  const lines = [];
  /** @type {Deps} */
  const logged = {
    ...deps,
    out: (text) => {
      lines.push(text);
      deps.out(text);
    },
    err: (text) => {
      lines.push(text);
      deps.err(text);
    },
    log: (text) => lines.push(`  [log] ${text}`),
    run: async (cmd, args, options) => {
      const result = await deps.run(cmd, args, options);
      const failed = result.ok ? "ok" : `failed${result.stderr.trim() ? `: ${result.stderr.trim().slice(0, 2000)}` : ""}`;
      lines.push(`  [ran] ${[cmd, ...args].join(" ")} -> ${failed}`);
      return result;
    },
  };
  /** @type {Options | undefined} */
  let options;
  /** @type {Installer | undefined} */
  let installer;
  let code = 1;
  try {
    options = parseArgs(argv);
    if (options.help) {
      deps.out(USAGE);
      return 0;
    }
    installer = new Installer(options, logged);
    await installer.run();
    code = 0;
  } catch (error) {
    if (error instanceof Fail && error.usage) deps.err(USAGE);
    logged.err(`install: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (options && !options.dry && (options.yes || installer?.accepted)) {
    const file = writeInstallLog(deps, argv, started, lines, code);
    if (file) deps.out(`\nInstall log: ${file}`);
  }
  return code;
}

/**
 * Writes the log of one run and keeps the newest INSTALL_LOGS_KEPT. Returns the file, or
 * undefined when it could not be written: a log never fails an install.
 * @param {Deps} deps @param {string[]} argv @param {Date} started @param {string[]} lines @param {number} code
 */
function writeInstallLog(deps, argv, started, lines, code) {
  try {
    const dir = join(deps.env.KI_DECK_HOME || join(deps.home, ".ki-deck"), "logs");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = join(dir, `install-${stamp(started)}.log`);
    const packaged = readText(join(deps.root, "PACKAGED"));
    let version = packaged;
    if (!version) {
      try {
        version = JSON.parse(readFileSync(join(deps.root, "package.json"), "utf8")).version ?? "";
      } catch {
        // no version to name
      }
    }
    const header = [
      "ki-deck install log",
      `started:   ${started.toISOString()}`,
      `finished:  ${(deps.now ?? (() => new Date()))().toISOString()}, exit code ${code}`,
      `installer: ${version || "unknown version"} (${packaged ? "package" : "repository"}: ${deps.root})`,
      `system:    ${deps.platform.style}, Node.js ${deps.nodeVersion}, ${deps.interactive ? "in a terminal" : "without a terminal"}`,
      `arguments: ${argv.join(" ") || "(none)"}`,
      "",
    ];
    writeFileSync(file, `${[...header, ...lines].join("\n")}\n`, { mode: 0o600 });
    const logs = readdirSync(dir).filter((n) => /^install-\d{8}-\d{6}\.log$/.test(n)).sort();
    for (const old of logs.slice(0, Math.max(0, logs.length - INSTALL_LOGS_KEPT))) rmSync(join(dir, old), { force: true });
    return file;
  } catch {
    return undefined;
  }
}

class Installer {
  /** @param {Options} options @param {Deps} deps */
  constructor(options, deps) {
    this.o = options;
    this.d = deps;
    this.p = deps.platform;
    this.base = deps.env.KI_DECK_HOME || join(deps.home, ".ki-deck");
    this.hookDir = join(deps.home, ".kiro", "hooks");
    this.hookFile = join(this.hookDir, "ki-deck.json");
    this.claudePluginDir = join(deps.home, ".claude", "skills", CLAUDE_PLUGIN);
    this.copilotHome = deps.env.COPILOT_HOME || join(deps.home, ".copilot");
    this.copilotHookFile = join(this.copilotHome, "hooks", "ki-deck.json");
    this.pluginDir = join(deps.root, `${PLUGIN_UUID}.sdPlugin`);
    this.extDir = join(deps.root, "extension");
    // A packaged plugin's setup/ folder (scripts/package.mjs): Stream Deck already installed the
    // plugin and the companion comes prebuilt, so there is nothing to build.
    this.packaged = existsSync(join(deps.root, "PACKAGED"));
    this.now = deps.now ?? (() => new Date());
    this.sleep = deps.sleep ?? ((/** @type {number} */ ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.pidOf = deps.bridgePid ?? bridgePid;
    this.isAlive = deps.isAlive ?? processAlive;
    /** The plan was accepted: --yes, or a yes to "Continue?". */
    this.accepted = false;
  }

  /** @param {string} text */
  say(text) {
    this.d.out(text);
  }

  /** For the install log only: what a decision was based on. @param {string} text */
  note(text) {
    this.d.log?.(text);
  }

  /** @param {string} text */
  step(text) {
    this.d.out(`\n==> ${text}`);
  }

  /** @param {string} text */
  warn(text) {
    this.d.out(`  warn: ${text}`);
  }

  /** @param {string} question */
  async confirm(question) {
    if (this.o.yes) return true;
    if (!this.d.interactive) throw new Fail("not a terminal: re-run with --yes to accept the plan");
    const answer = (await this.d.ask(`${question} [y/N] `)).trim();
    return answer === "y" || answer === "Y" || answer === "yes";
  }

  /** Runs a build command in the repository, streaming its output; stops the install when it fails. @param {string} cmd @param {string[]} args */
  async inRepo(cmd, args) {
    const line = [cmd, ...args].join(" ");
    if (this.o.dry) {
      this.say(`  would run in ${this.d.root}: ${line}`);
      return;
    }
    const result = await this.d.run(cmd, args, { cwd: this.d.root, inherit: true });
    if (!result.ok) throw new Fail(`'${line}' failed`);
  }

  /** @param {string} dir */
  privateDir(dir) {
    if (this.o.dry) {
      if (!existsSync(dir)) this.say(`  would create: ${dir} (private)`);
      return;
    }
    mkdirSync(dir, { recursive: true });
    chmodSync(dir, 0o700);
  }

  /** Copies `src` to `dest` with `mode`. Skips identical files and backs up changed ones. @param {string} src @param {string} dest @param {number} mode */
  installFile(src, dest, mode) {
    this.installContent(readFileSync(src), dest, mode);
  }

  /**
   * Writes `content` to `dest` with `mode`, as installFile does. `backupName` names its backups
   * when two installed files share a name (Kiro's and Copilot's ki-deck.json).
   * @param {Buffer | string} text @param {string} dest @param {number} mode @param {string} [backupName]
   */
  installContent(text, dest, mode, backupName = basename(dest)) {
    const content = typeof text === "string" ? Buffer.from(text, "utf8") : text;
    const exists = existsSync(dest);
    if (exists && readFileSync(dest).equals(content)) {
      this.say(`  up to date: ${dest}`);
      return;
    }
    if (this.o.dry) {
      this.say(exists ? `  would back up and replace: ${dest}` : `  would install: ${dest}`);
      return;
    }
    if (exists) {
      const backup = join(this.base, "backups", `${backupName}.${stamp(this.now())}`);
      copyFileSync(dest, backup);
      const old = statSync(dest);
      chmodSync(backup, old.mode & 0o7777);
      utimesSync(backup, old.atime, old.mtime);
      this.say(`  backed up previous version to ${backup}`);
    }
    // Write next to the target, then rename: a hook running right now keeps reading the old file.
    const tmp = `${dest}.tmp-${process.pid}`;
    writeFileSync(tmp, content, { mode });
    chmodSync(tmp, mode);
    try {
      renameSync(tmp, dest);
    } catch (error) {
      // Windows cannot replace a program that runs (a gate waiting on the deck), but it can
      // rename it: move it aside, put the new one in place, and remove the old one when it can.
      const code = /** @type {NodeJS.ErrnoException} */ (error).code;
      if (code !== "EPERM" && code !== "EACCES" && code !== "EBUSY") throw error;
      const aside = `${dest}.old-${process.pid}`;
      renameSync(dest, aside);
      renameSync(tmp, dest);
      try {
        rmSync(aside, { force: true });
      } catch {
        // still running: the next install removes it (removeLeftovers)
      }
    }
    this.say(`  installed: ${dest}`);
  }

  async run() {
    const { d, o, p } = this;

    this.step("Checking prerequisites");
    this.say(`  ${p.checkSystem()}`);
    for (const tool of p.requiredTools) {
      if (!which(tool, d.env.PATH)) throw new Fail(`'${tool}' not found`);
    }
    // kd-hook is a Go program: a package carries it built, a checkout builds it.
    const [goos, goarch] = p.kdHookTarget();
    const kdHookName = goos === "windows" ? "kd-hook.exe" : "kd-hook";
    const kdHookBuild = join(d.root, "hooks", "bin", `${goos}-${goarch}`, kdHookName);
    if (this.packaged) {
      if (!existsSync(kdHookBuild)) throw new Fail(`this package has no kd-hook for ${goos}-${goarch}`);
    } else if (!which("go", d.env.PATH)) {
      throw new Fail("Go not found: it builds kd-hook, the hook Kiro runs (https://go.dev/dl/)");
    }
    const sd = p.appVersion("Elgato Stream Deck");
    if (!sd) this.warn(`Stream Deck app not found. Install it from https://www.elgato.com/downloads (${STREAM_DECK_MIN} or later).`);
    else if (versionAtLeast(sd, STREAM_DECK_MIN)) this.say(`  Stream Deck ${sd}`);
    else this.warn(`Stream Deck ${sd} is too old for the plugin (${STREAM_DECK_MIN} or later required).`);
    const kiroVersion = p.appVersion("Kiro");
    if (kiroVersion) this.say(`  Kiro IDE ${kiroVersion}`);
    else this.say(`  Kiro IDE not found${p.style === "windows" ? "" : " in /Applications or ~/Applications"} (only needed for Kiro's own chats)`);
    const kiroCli = which("kiro-cli", d.env.PATH);
    if (kiroCli) {
      const version = await d.run(kiroCli, ["--version"], { timeoutMs: 10_000 });
      this.say(`  ${version.stdout.trim().split("\n")[0] || "kiro-cli"}`);
    } else {
      this.warn("kiro-cli not found (optional).");
    }
    // The other agents: their hook files go in when they are on this machine. Not only by the
    // PATH: the plugin's setup runs with the PATH Stream Deck started with, which misses an
    // editor installed since, and an extension that never ran has made no ~/.claude yet.
    // The plugin offers the setup again when it sees an agent without hooks (src/bridge/setup.ts):
    // whatever it looks for, this looks for too, or the offer would never go away.
    const code = which("code", d.env.PATH) ?? p.bundledCode();
    const claudeExtension = [join(d.home, ".vscode", "extensions"), join(d.home, ".kiro", "extensions")].some((dir) => hasExtension(dir, "anthropic.claude-code-"));
    const claudeFound = which("claude", d.env.PATH) !== undefined || existsSync(join(d.home, ".claude")) || claudeExtension;
    // Copilot comes with VS Code (built in, as in 1.151): ~/.vscode, which VS Code makes when it
    // first starts, counts as Copilot.
    const copilotFound = existsSync(this.copilotHome) || which("copilot", d.env.PATH) !== undefined || code !== undefined || existsSync(join(d.home, ".vscode"));
    if (claudeFound) this.say(`  Claude Code found${claudeExtension ? " (its extension in VS Code or Kiro)" : ""}`);
    if (copilotFound) this.say(`  GitHub Copilot found (${code !== undefined ? "VS Code" : "the Copilot CLI"})`);
    // What that was based on, for the log: setup.exe runs this with Stream Deck's environment.
    const there = (/** @type {string} */ path) => `${path} ${existsSync(path) ? "exists" : "missing"}`;
    this.note(`PATH: ${d.env.PATH ?? "(not set)"}`);
    this.note(`code: ${code ?? "not found"}; claude: ${which("claude", d.env.PATH) ?? "not on the PATH"}; copilot: ${which("copilot", d.env.PATH) ?? "not on the PATH"}`);
    this.note([this.copilotHome, join(d.home, ".vscode"), join(d.home, ".claude")].map(there).join("; "));

    const pluginReady = !this.packaged && !o.skipPlugin && existsSync(join(d.root, "package.json")) && existsSync(this.pluginDir);
    if (pluginReady) {
      const major = Number.parseInt(d.nodeVersion, 10);
      if (!(major >= 24)) throw new Fail(`Node.js v${d.nodeVersion} is too old to build the plugin (24 or later, or use --skip-plugin)`);
      if (!which("npm", d.env.PATH)) throw new Fail("npm not found: it comes with Node.js and builds the plugin (or use --skip-plugin)");
    }

    // The companion is built with the plugin (or ships prebuilt in a package) and installed with
    // Kiro's `kiro` command, or the launcher inside Kiro.app when the command is not installed.
    // The same .vsix goes into VS Code with its `code` command: there it reads Copilot's limits.
    const kiro = which("kiro", d.env.PATH) ?? p.bundledKiro();
    const vsixReady = (pluginReady && existsSync(this.extDir)) || (this.packaged && newestVsix(this.extDir) !== undefined);
    const companionReady = kiro !== undefined && vsixReady;
    const vscodeReady = code !== undefined && vsixReady;

    const windows = p.style === "windows";
    this.step("Plan");
    if (windows) {
      this.say(`  ${join(this.base, "bin", kdHookName)} and the ki-deck command (ki-deck.cmd) in ${join(this.base, "bin")}`);
      this.say(`    ${join(this.base, "bin")} goes on your user PATH`);
    } else {
      this.say(`  ${this.base}/bin/kd-hook and ${this.base}/bin/ki-deck (with ki-deck.mjs, run by Node.js)`);
    }
    if (!this.packaged) this.say("    kd-hook is built from hooks/kd-hook with Go first");
    this.say(`  ${join(this.base, "config.json")} (only if it does not exist yet)`);
    if (o.gate) this.say(`  gated categories: ${o.gate.join(" ") || "none"}`);
    else this.say("  gated categories: unchanged (none on a fresh install, so every agent prompts exactly as before)");
    this.say(`  ${this.hookFile}`);
    this.say(`    global Kiro hooks: every new Kiro IDE and CLI session on this ${p.machine} reports to Stream Deck`);
    if (claudeFound) {
      this.say(`  ${this.claudePluginDir}`);
      this.say("    a Claude Code plugin with ki-deck's hooks: new Claude Code sessions (terminal and VS Code) report to Stream Deck");
    }
    if (copilotFound) {
      this.say(`  ${this.copilotHookFile}`);
      this.say("    Copilot hooks: new Copilot chats in VS Code and the Copilot CLI report to Stream Deck");
    }
    const installedPlugin = join(p.pluginsDir, `${PLUGIN_UUID}.sdPlugin`);
    if (this.packaged) {
      this.say("  Stream Deck plugin: installed from the package (Stream Deck manages it)");
    } else if (pluginReady) {
      this.say(`  build and link the Stream Deck plugin ${PLUGIN_UUID}`);
      if (linkTarget(installedPlugin) === null) {
        const version = pluginVersion(installedPlugin);
        this.say(`    replaces the installed copy${version ? ` (${version})` : ""} from a plugin file or the installer package;`);
        this.say(`    it is moved to ${join(this.base, "backups")}, and Stream Deck quits while the link goes in`);
      }
      this.say("    Stream Deck restarts once if that is the only way to load a new plugin build");
    } else {
      this.say("  Stream Deck plugin: skipped (not built yet, or --skip-plugin)");
    }
    if (companionReady) {
      this.say(`  install the Kiro companion extension ${COMPANION_ID}`);
      this.say("    lets the deck answer Kiro's own IDE approval prompts; reload Kiro windows afterwards");
    } else if ((pluginReady || this.packaged) && kiro === undefined) {
      this.say("  Kiro companion extension: skipped (Kiro IDE not found: no 'kiro' command and no Kiro.app)");
    }
    if (vscodeReady) {
      this.say(`  install the companion extension ${COMPANION_ID} into VS Code too`);
      this.say("    reads GitHub Copilot's limits for the Usage key with VS Code's GitHub sign-in, once you allow it (no gh needed)");
    }
    this.say(`  clean up: backups beyond the newest ${BACKUPS_KEPT} of each, traces of closed Kiro windows, leftovers of interrupted runs`);
    if (o.dry) this.say("  (dry run: nothing will change)");
    if (!(await this.confirm("Continue?"))) {
      this.say("Nothing changed.");
      return;
    }
    this.accepted = true; // from here on, the run leaves a log (install())

    this.step("Installing scripts");
    for (const sub of ["", "bin", "run", "data", "logs", "backups"]) this.privateDir(sub ? join(this.base, sub) : this.base);
    // The target the platform names: under Rosetta, this Node's own arch would be the wrong one.
    if (!this.packaged) await this.inRepo(process.execPath, [join(d.root, "scripts", "build-kd-hook.mjs"), "--target", `${goos}-${goarch}`]);
    if (o.dry && !existsSync(kdHookBuild)) this.say(`  would install: ${join(this.base, "bin", kdHookName)}`);
    else this.installFile(kdHookBuild, join(this.base, "bin", kdHookName), 0o755);
    // The command is ki-deck.mjs, started by a launcher that finds a Node.js (the one on the PATH,
    // Stream Deck's or Kiro's): ki-deck.cmd on Windows, ki-deck (sh) elsewhere.
    this.installFile(join(d.root, "bin", "ki-deck.mjs"), join(this.base, "bin", "ki-deck.mjs"), 0o644);
    if (windows) this.installFile(join(d.root, "bin", "ki-deck.cmd"), join(this.base, "bin", "ki-deck.cmd"), 0o755);
    else this.installFile(join(d.root, "bin", "ki-deck"), join(this.base, "bin", "ki-deck"), 0o755);

    this.step("Configuration");
    this.configure();

    this.step("Kiro hooks");
    if (o.dry) {
      if (!existsSync(this.hookDir)) this.say(`  would create: ${this.hookDir}`);
    } else {
      mkdirSync(this.hookDir, { recursive: true });
    }
    const hooks = readFileSync(join(d.root, "hooks", "ki-deck.json"), "utf8");
    this.installContent(windows ? windowsHookFile(hooks, this.base, d.home) : hooks, this.hookFile, 0o644);
    for (const other of this.otherHookFiles()) this.say(`  note: ${other} also hooks into Kiro; both run side by side`);

    this.step("Claude Code and Copilot hooks");
    const kdHook = join(this.base, "bin", kdHookName);
    if (claudeFound) {
      for (const sub of [".claude-plugin", "hooks"]) {
        const dir = join(this.claudePluginDir, sub);
        if (o.dry) {
          if (!existsSync(dir)) this.say(`  would create: ${dir}`);
        } else {
          mkdirSync(dir, { recursive: true });
        }
      }
      const version = this.packaged ? readText(join(d.root, "PACKAGED")) : this.repoVersion();
      this.installContent(claudePluginManifest(version), join(this.claudePluginDir, ".claude-plugin", "plugin.json"), 0o644, "claude-plugin.json");
      this.installContent(claudeHooks(kdHook), join(this.claudePluginDir, "hooks", "hooks.json"), 0o644, "claude-hooks.json");
      this.say("    new Claude Code sessions load it; in an open one, run /reload-plugins");
    } else {
      this.say("  Claude Code: not found, skipped");
    }
    if (copilotFound) {
      const dir = dirname(this.copilotHookFile);
      if (o.dry) {
        if (!existsSync(dir)) this.say(`  would create: ${dir}`);
      } else {
        mkdirSync(dir, { recursive: true });
      }
      this.installContent(copilotHooks(kdHook), this.copilotHookFile, 0o644, "copilot-ki-deck.json");
      this.say("    new Copilot chats load it");
    } else {
      this.say("  GitHub Copilot: not found, skipped");
    }

    this.step("Command line");
    if (windows) await this.addToPath();
    else await this.linkCommand();

    this.step("Stream Deck plugin");
    if (this.packaged) {
      this.say("  installed from the package; nothing to build");
    } else if (pluginReady) {
      // @elgato/cli is a pinned devDependency; --no stops npm from fetching anything unpinned.
      await this.inRepo("npm", ["ci"]);
      await this.inRepo("npm", ["run", "build"]);
      if (o.dev) await this.inRepo("npm", ["exec", "--no", "--", "streamdeck", "dev"]);
      const current = linkTarget(installedPlugin);
      // A copy from a .streamDeckPlugin or the .pkg: `streamdeck link` refuses to replace it.
      const setAside = current === null ? await this.setAsideCopy(installedPlugin) : { kept: false, reopen: false, before: undefined };
      if (setAside.kept) {
        this.say("  kept the installed copy; this checkout's plugin is not linked");
      } else {
        if (current && !samePath(current, this.pluginDir)) this.warn(`the plugin is linked to another checkout (${current}); Stream Deck keeps loading that one`);
        else if (current) this.say("  plugin already linked");
        else await this.inRepo("npm", ["exec", "--no", "--", "streamdeck", "link", this.pluginDir]);
        if (o.dry) this.say("  would start the plugin (restarting Stream Deck if needed)");
        else if (setAside.reopen) await this.startStreamDeck(setAside.before);
        else await this.loadPlugin();
        this.say("  its actions appear under 'ki-deck' in the Stream Deck app");
      }
    } else {
      this.say("  skipped");
    }

    this.step("Kiro companion extension");
    const vsix = companionReady || vscodeReady ? await this.companionVsix() : undefined;
    if (companionReady && kiro !== undefined) {
      await this.installCompanion(kiro, vsix);
    } else if (kiro === undefined) {
      this.say("  skipped (Kiro IDE not found: no 'kiro' command and no Kiro.app)");
    } else {
      this.say("  skipped (it is built with the plugin; --skip-plugin leaves both out)");
    }
    if (vscodeReady && code !== undefined) {
      this.step("Companion extension in VS Code");
      await this.installCompanionInVsCode(code, vsix);
    }

    // Which version of the Kiro side is installed. A packaged plugin offers an update only when it
    // is newer than this (src/bridge/setup.ts), so it never replaces a newer install from the repo.
    const version = this.packaged ? readText(join(d.root, "PACKAGED")) : this.repoVersion();
    if (version && !o.dry) {
      const file = join(this.base, "VERSION");
      writeFileSync(file, `${version}\n`, { mode: 0o600 });
      chmodSync(file, 0o600);
    }

    if (p.offersNotifier) {
      this.step("Optional extras");
      if (which("terminal-notifier", d.env.PATH)) {
        this.say("  terminal-notifier found: notifications will be clickable");
      } else if (!o.yes && !o.dry && which("brew", d.env.PATH)) {
        if (await this.confirm("  Install terminal-notifier with Homebrew so notifications focus the right window when clicked?")) {
          await d.run("brew", ["install", "terminal-notifier"], { inherit: true });
        }
      } else {
        this.say("  for clickable notifications: brew install terminal-notifier");
      }
    }

    this.step("Cleaning up");
    this.cleanUp();

    this.step("Checking the result");
    if (o.dry) this.say("  (skipped in a dry run)");
    // This installer's own Node runs the command: the launcher may not find one yet (a packaged
    // setup runs with Stream Deck's PATH, before the plugin noted its Node). Its answer is
    // printed from here, so the install log has it too.
    else {
      const doctor = await d.run(process.execPath, [join(this.base, "bin", "ki-deck.mjs"), "doctor"], { timeoutMs: 60_000 });
      for (const text of [doctor.stdout, doctor.stderr]) if (text.trim()) this.say(text.trimEnd());
    }

    this.say(NEXT_STEPS);
  }

  configure() {
    const config = join(this.base, "config.json");
    if (existsSync(config)) {
      this.say(`  keeping existing ${config}`);
    } else if (this.o.dry) {
      this.say(`  would create ${config}`);
    } else {
      writeFileSync(config, readFileSync(join(this.d.root, "config", "config.default.json")), { mode: 0o600 });
      chmodSync(config, 0o600);
      this.say(`  created ${config}`);
    }
    const gated = join(this.base, "gated");
    if (this.o.gate || !existsSync(gated)) {
      const list = this.o.gate ?? [];
      if (this.o.dry) {
        this.say(`  would write gated categories: ${list.join(" ") || "none"}`);
      } else {
        writeFileSync(gated, list.map((c) => `${c}\n`).join(""), { mode: 0o600 });
        chmodSync(gated, 0o600);
        this.say(`  gated categories: ${list.join(" ") || "none"}`);
      }
    } else {
      const kept = readText(gated).split(/\s+/).filter(Boolean).join(" ");
      this.say(`  keeping gated categories: ${kept || "none"}`);
    }
  }

  /** Other global Kiro hook files, which run next to ours. */
  otherHookFiles() {
    try {
      return readdirSync(this.hookDir).filter((f) => f.endsWith(".json") && f !== basename(this.hookFile));
    } catch {
      return [];
    }
  }

  /**
   * Links the command into the first of ~/.local/bin, ~/bin and the platform's shared folders
   * that is on the user's PATH and writable. Run from a terminal, that is this process's PATH; run
   * by the plugin (no terminal), the PATH a new terminal gets, since Stream Deck's own PATH says
   * nothing about the user's shell. Prints the PATH line for the shell profile when no folder
   * fits, or when that PATH could not be read (so the plugin's notification names the full path).
   */
  async linkCommand() {
    const target = join(this.base, "bin", "ki-deck");
    const probed = this.d.interactive ? this.d.env.PATH : await this.p.loginShellPath();
    const userPath = probed ?? this.d.env.PATH ?? "";
    const onPath = new Set(userPath.split(delimiter).filter(Boolean));
    let linked = "";
    for (const dir of [join(this.d.home, ".local", "bin"), join(this.d.home, "bin"), ...this.p.sharedBinDirs]) {
      if (!onPath.has(dir) || !isWritableDir(dir)) continue;
      const link = join(dir, "ki-deck");
      const current = linkTarget(link);
      if (current !== undefined && current !== target && !replaceableLink(link)) {
        this.say(`  ${link} exists and is not ours; left alone`);
        continue;
      }
      if (current !== target) {
        if (this.o.dry) {
          this.say(`  would run: ln -sf ${target} ${link}`);
        } else {
          if (current !== undefined) unlinkSync(link);
          symlinkSync(target, link);
        }
      }
      linked = link;
      break;
    }
    if (linked) {
      this.say(`  ki-deck is on your PATH via ${dirname(linked)}`);
      const first = which("ki-deck", userPath);
      if (first && !samePath(first, linked)) this.warn(`${first} comes first on your PATH, so the shell runs that one`);
      if (probed !== undefined) return;
    }
    const bin = join(this.base, "bin");
    const entry = bin.startsWith(`${this.d.home}/`) ? `$HOME/${relative(this.d.home, bin)}` : bin;
    this.say(linked ? `  if a new terminal does not find it, add this to ${this.p.shellProfile}:` : `  add this to ${this.p.shellProfile} to use the ki-deck command:`);
    this.say(`    ${PATH_HINT_PREFIX}${entry}:$PATH"`);
  }

  /**
   * Starts the freshly built plugin. `streamdeck restart` only works in Stream Deck's developer
   * mode, and a newly linked plugin is only picked up when Stream Deck starts, so fall back to
   * restarting the app.
   */
  async loadPlugin() {
    const { p } = this;
    if (!p.streamDeckRunning()) {
      this.say("  Stream Deck is not running: open it to load the plugin");
      return;
    }
    const before = await this.pidOf(this.socket());
    await this.d.run("npm", ["exec", "--no", "--", "streamdeck", "restart", PLUGIN_UUID], { cwd: this.d.root, timeoutMs: 60_000 });
    const pid = await this.waitNewBridge(this.socket(), 5, before);
    if (pid !== undefined) {
      this.say(`  plugin running (bridge PID ${pid})`);
      return;
    }
    if (!(await this.confirm("  Stream Deck has to restart to load the new plugin; its keys go blank for a few seconds. Restart it now?"))) {
      this.say("  quit and reopen Stream Deck to load the plugin");
      return;
    }
    await this.quitStreamDeck();
    await this.startStreamDeck(before);
  }

  socket() {
    return bridgeEndpoint(this.base, this.p.style === "windows" ? "win32" : "darwin");
  }

  /**
   * Removes what earlier runs and this one leave behind, and only that:
   * - backups beyond the newest BACKUPS_KEPT of each file, folder and profile set;
   * - the traces of Kiro windows that are closed (each companion writes its own, one per window);
   * - leftovers of an install, a `ki-deck profiles` or a bridge start that was interrupted, and a
   *   kd-hook that ran while it was replaced (Windows moves it aside).
   */
  cleanUp() {
    const backups = join(this.base, "backups");
    const run = join(this.base, "run");
    const dead = (/** @type {string} */ name) => !this.isAlive(Number(/(\d+)(\.tmp)?$/.exec(name)?.[1] ?? 0));
    const anHourAgo = Date.now() - 3_600_000; // file times are real time, whatever clock names backups
    const groups = [
      { what: `old backups (the newest ${BACKUPS_KEPT} of each stay)`, dir: backups, names: prunableBackups(this.list(backups)) },
      { what: "traces of closed Kiro windows", dir: run, names: closedWindowTraces(run, this.isAlive) },
      {
        what: "leftovers of an interrupted install or update",
        dir: "",
        names: [
          ...this.list(join(this.base, "bin")).filter((f) => /\.old-\d+$/.test(f) || (/\.tmp-\d+$/.test(f) && dead(f))).map((f) => join(this.base, "bin", f)),
          ...this.list(this.hookDir).filter((f) => /^ki-deck\.json\.tmp-\d+$/.test(f) && dead(f)).map((f) => join(this.hookDir, f)),
          ...this.list(run).filter((f) => /^bridge\.key\.\d+\.tmp$/.test(f) && dead(f)).map((f) => join(run, f)),
          ...this.list(run).filter((f) => /^profiles\./.test(f) && statSync(join(run, f)).mtimeMs < anHourAgo).map((f) => join(run, f)),
        ],
      },
    ];
    let removed = 0;
    for (const { what, dir, names } of groups) {
      if (!names.length) continue;
      const paths = names.map((n) => (dir ? join(dir, n) : n));
      const bytes = paths.reduce((sum, p) => sum + sizeOf(p), 0);
      if (this.o.dry) {
        this.say(`  would remove ${names.length} ${what}, ${megabytes(bytes)}`);
        continue;
      }
      let gone = 0;
      for (const path of paths) {
        try {
          rmSync(path, { recursive: true, force: true });
          gone++;
        } catch {
          // still in use (a kd-hook running on Windows): the next install removes it
        }
      }
      this.say(`  removed ${gone} ${what}, ${megabytes(bytes)}`);
      removed += gone;
    }
    if (!removed && !this.o.dry) this.say("  nothing to remove");
  }

  /** The names in `dir`, none when it does not exist. @param {string} dir */
  list(dir) {
    try {
      return readdirSync(dir);
    } catch {
      return [];
    }
  }

  /**
   * Windows: puts the ki-deck folder on the user's PATH, so new terminals find `ki-deck`.
   * Prints the folder to add by hand when that fails.
   */
  async addToPath() {
    const bin = join(this.base, "bin");
    const result = this.p.addToUserPath ? await this.p.addToUserPath(bin, this.o.dry) : "failed";
    if (result === "present") this.say(`  ki-deck is on your PATH via ${bin}`);
    else if (result === "added") this.say(this.o.dry ? `  would add ${bin} to your user PATH` : `  added ${bin} to your user PATH: new terminals find ki-deck`);
    else this.say(`  ${WINDOWS_PATH_HINT}${bin}`);
  }

  /** Quits Stream Deck and waits for it to be gone. Fails when it does not quit. */
  async quitStreamDeck() {
    const { p } = this;
    await p.quitStreamDeck();
    for (let i = 0; i < 15 && p.streamDeckRunning(); i++) await this.sleep(1000);
    if (p.streamDeckRunning()) throw new Fail("Stream Deck did not quit; quit it yourself and run the installer again");
  }

  /** Opens Stream Deck and waits for a bridge other than `before`. @param {number | undefined} before */
  async startStreamDeck(before) {
    await this.p.openStreamDeck();
    const pid = await this.waitNewBridge(this.socket(), 30, before);
    if (pid !== undefined) this.say(`  Stream Deck restarted; plugin running (bridge PID ${pid})`);
    else this.warn(`the plugin did not start. See ${this.p.streamDeckLog}`);
  }

  /**
   * Moves a plugin folder that Stream Deck installed from a .streamDeckPlugin or the .pkg into
   * the backups, so this checkout can be linked in its place (`streamdeck link` refuses to replace
   * it). Stream Deck is quit first: it must not see its plugin go missing while it runs. The
   * caller starts it again once the link is in place.
   * @param {string} dir
   * @returns {Promise<{ kept: boolean, reopen: boolean, before: number | undefined }>}
   */
  async setAsideCopy(dir) {
    const { p, o } = this;
    let uuid = "";
    try {
      uuid = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")).UUID;
    } catch {
      // unreadable: not ours to move
    }
    if (uuid !== PLUGIN_UUID) throw new Fail(`${dir} is not a ki-deck plugin (its manifest says ${uuid || "nothing"}); move it away yourself and run the installer again`);
    const version = pluginVersion(dir) || "unknown version";
    const backup = join(this.base, "backups", `${PLUGIN_UUID}.sdPlugin.${stamp(this.now())}`);
    if (o.dry) {
      this.say(`  would move the installed plugin (${version}) to ${backup}, with Stream Deck quit, and link this checkout`);
      return { kept: false, reopen: false, before: undefined };
    }
    this.say(`  the installed plugin (${version}) is a copy from a plugin file or the installer package`);
    if (!(await this.confirm(`  Move it to ${backup} and link this checkout instead? Stream Deck quits while it changes.`))) {
      return { kept: true, reopen: false, before: undefined };
    }
    const running = p.streamDeckRunning();
    const before = running ? await this.pidOf(this.socket()) : undefined;
    if (running) await this.quitStreamDeck();
    try {
      renameSync(dir, backup);
    } catch (error) {
      if (/** @type {NodeJS.ErrnoException} */ (error).code !== "EXDEV") throw error;
      cpSync(dir, backup, { recursive: true, verbatimSymlinks: true }); // another volume
      rmSync(dir, { recursive: true, force: true });
    }
    this.say(`  moved it to ${backup}`);
    return { kept: false, reopen: running, before };
  }

  /** Waits up to `seconds` for a bridge whose PID differs from `before`. @param {string} sock @param {number} seconds @param {number | undefined} before */
  async waitNewBridge(sock, seconds, before) {
    for (let i = 0; i < seconds; i++) {
      const pid = await this.pidOf(sock);
      if (pid !== undefined && pid !== before) return pid;
      await this.sleep(1000);
    }
    return undefined;
  }

  /**
   * The companion's .vsix: built once from the checkout (a package carries it). Undefined in a
   * dry run, and when none was produced (which it says).
   */
  async companionVsix() {
    if (this.o.dry) return undefined;
    if (!this.packaged) {
      const built = await this.d.run("npm", ["run", "companion"], { cwd: this.d.root, timeoutMs: 120_000 });
      if (!built.ok) this.warn("building the companion failed");
    }
    const vsix = newestVsix(this.extDir);
    if (!vsix) this.warn("no companion .vsix was produced; skipping");
    return vsix;
  }

  /**
   * @param {string} kiro
   * @param {string | undefined} vsix
   */
  async installCompanion(kiro, vsix) {
    const { d } = this;
    if (this.o.dry) {
      this.say(`  would ${this.packaged ? "install the companion" : "build the companion and install it"}: kiro --install-extension <vsix> --force`);
      this.say("  would ask you to reload open Kiro windows to activate it");
    } else {
      if (!vsix) {
        // companionVsix said why
      } else if ((await d.run(kiro, ["--install-extension", vsix, "--force"], { timeoutMs: 120_000 })).ok) {
        this.say(`  installed ${basename(vsix)}`);
        this.say("  reload any open Kiro window (Command Palette -> Developer: Reload Window) to activate it");
      } else {
        this.warn(`could not install the companion; install it by hand: kiro --install-extension "${vsix}" --force`);
      }
    }
    this.say("  it lets the deck answer Kiro's own approval prompts in IDE windows (Mirror mode)");
  }

  /**
   * The same companion in VS Code, where it only reads Copilot's limits (with VS Code's GitHub
   * sign-in, after the user allows it once). A failure here is a warning: gh still works.
   * @param {string} code
   * @param {string | undefined} vsix
   */
  async installCompanionInVsCode(code, vsix) {
    if (this.o.dry) {
      this.say("  would install the companion: code --install-extension <vsix> --force");
    } else if (!vsix) {
      this.say("  skipped (no companion .vsix)");
      return;
    } else if ((await this.d.run(code, ["--install-extension", vsix, "--force"], { timeoutMs: 120_000 })).ok) {
      this.say(`  installed ${basename(vsix)}`);
      this.say("  reload open VS Code windows (Command Palette -> Developer: Reload Window) to activate it");
    } else {
      this.warn(`could not install the companion into VS Code; install it by hand: code --install-extension "${vsix}" --force`);
      return;
    }
    this.say("  it reads GitHub Copilot's limits for the Usage key with VS Code's GitHub sign-in; VS Code asks you once");
  }

  repoVersion() {
    try {
      const version = JSON.parse(readFileSync(join(this.d.root, "package.json"), "utf8")).version;
      return typeof version === "string" ? version : "";
    } catch {
      return "";
    }
  }
}
