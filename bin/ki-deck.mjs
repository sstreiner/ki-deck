#!/usr/bin/env node
// @ts-check
// ki-deck: configure and check the Kiro side of ki-deck, on macOS and Windows. Started by a
// launcher that finds a Node.js: bin/ki-deck (sh) on macOS, bin/ki-deck.cmd on Windows.
// One file with Node built-ins only: the installer copies it into ~/.ki-deck/bin as it is.
// Run `ki-deck help` for the command list.

import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { closeSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readlinkSync, readSync, realpathSync, renameSync, rmdirSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { connect } from "node:net";
import { homedir, release, version } from "node:os";
import { basename, dirname, join, resolve, sep, win32 } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { inflateRawSync } from "node:zlib";

const WIN = process.platform === "win32";
const MAC = process.platform === "darwin";
const HOME = homedir();
const BASE = process.env.KI_DECK_HOME || join(HOME, ".ki-deck");
const HOOK_FILE = join(HOME, ".kiro", "hooks", "ki-deck.json");
/** ki-deck's Claude Code plugin and Copilot hook file (scripts/install/core.mjs writes them). */
const CLAUDE_PLUGIN_DIR = join(HOME, ".claude", "skills", "ki-deck");
const COPILOT_HOOK_FILE = join(process.env.COPILOT_HOME || join(HOME, ".copilot"), "hooks", "ki-deck.json");
const KIRO_EXTENSIONS = join(HOME, ".kiro", "extensions");
/** Where VS Code keeps the companion (0.11.0 or later), which reads Copilot's limits there. */
const VSCODE_EXTENSIONS = join(HOME, ".vscode", "extensions");
const PLUGIN_UUID = "net.streiner.ki-deck";
const COMPANION_ID = "sstreiner.ki-deck-companion";
const CATEGORIES = ["shell", "write", "mcp"];
const KD_HOOK = join(BASE, "bin", WIN ? "kd-hook.exe" : "kd-hook");
const ENDPOINT = bridgeEndpoint(BASE);

const SYSTEM = process.env.SystemRoot || "C:\\Windows";
const LOCAL = process.env.LOCALAPPDATA || join(HOME, "AppData", "Local");
const ROAMING = process.env.APPDATA || join(HOME, "AppData", "Roaming");
const PROGRAM_FILES = process.env.ProgramFiles || "C:\\Program Files";
const STREAM_DECK_EXE = join(PROGRAM_FILES, "Elgato", "StreamDeck", "StreamDeck.exe");
const SD_PLUGINS = WIN ? join(ROAMING, "Elgato", "StreamDeck", "Plugins") : join(HOME, "Library", "Application Support", "com.elgato.StreamDeck", "Plugins");
const PLUGIN_DIR = join(SD_PLUGINS, `${PLUGIN_UUID}.sdPlugin`);
const SD_PROFILES = WIN ? join(ROAMING, "Elgato", "StreamDeck", "ProfilesV3") : join(HOME, "Library", "Application Support", "com.elgato.StreamDeck", "ProfilesV3");
const KIRO_DIRS = [join(LOCAL, "Programs", "Kiro"), join(PROGRAM_FILES, "Kiro")];
const SD_APP = "/Applications/Elgato Stream Deck.app";
const KIRO_APPS = ["/Applications/Kiro.app", join(HOME, "Applications", "Kiro.app")];
const VSCODE_DIRS = [join(LOCAL, "Programs", "Microsoft VS Code"), join(PROGRAM_FILES, "Microsoft VS Code")];
const VSCODE_APPS = ["/Applications/Visual Studio Code.app", join(HOME, "Applications", "Visual Studio Code.app")];
/** The uninstaller app the macOS installer package puts there (scripts/pkg/build.mjs). */
const UNINSTALLER_APP = join(HOME, "Applications", "Uninstall ki-deck.app");
/** Every folder the installer may link the command into (scripts/install/). */
const LINK_DIRS = [join(HOME, ".local", "bin"), join(HOME, "bin"), "/opt/homebrew/bin", "/usr/local/bin"];

const USAGE = `Usage: ki-deck <command>

  doctor                        Check the installation and show what is still missing
  status                        Show gates, lockdown and bridge state
  gate <shell|write|mcp> <on|off>
                                Route approvals for a category through Stream Deck
  lockdown <on|off>             Block shell, writes and MCP in every Kiro session
  permissions [workspace]       Print the Kiro allow rules gate mode needs, and where they go
  profiles [--replace] [--yes]  Put the Kiro profile on every connected Stream Deck device;
                                --replace first swaps out older Kiro profiles (with backups);
                                --replace --offline only does that, while Stream Deck is quit
  test                          Send a synthetic shell approval through the gate
  config                        Open config.json
  uninstall [--purge] [--yes]   Remove hooks and scripts (--purge also deletes config and data)
  deck <command>                Deck sessions: Kiro sessions Stream Deck runs and controls
                                (model, effort, autopilot, stop, approvals). See: deck help
  report [--days N] [--no-open] Write the activity report (HTML, last 30 days) and open it
  debug-report [--no-open]      Write a file to send when something does not work: checks,
                                versions, settings and logs, without prompts or credentials
  push [status|test]            Push notifications to your phone: show the setting, or send a test

Something does not work? Run ki-deck doctor; still stuck, ki-deck debug-report writes one file
to send (checks, versions, settings, the logs of the hooks, the plugin and every install).`;

const DECK_USAGE = `Usage: ki-deck deck <command>

  start [options] [prompt|-]    Start a deck session in the current folder; "-" reads the prompt from stdin
      --cwd DIR                   in DIR instead
      --model ID                  with this model (see: deck models)
      --effort LEVEL              with this effort level
      --autopilot | --supervised  run tools on its own, or ask Stream Deck first (config: deck.autopilot)
  say [--session ID] text|-     Prompt the session; while it works, steer the running turn instead
  stop [--session ID]           Stop the running turn
  model [--session ID] ID       Switch the model
  effort [--session ID] LEVEL   Switch the effort level
  autopilot [--session ID] on|off
  set [--session ID] SETTING VALUE
                                Any setting Kiro offers (mode, model, effortLevel, autopilot, ...)
  list                          Deck sessions (* marks the one the deck keys act on)
  models                        Models Kiro offers, with credit rates
  open [--session ID]           Open the transcript
  close [--session ID]          End the session

Options come before the text. Without --session, commands act on the session the deck keys
act on (the one picked last with its Session key, else the most recently used). ID may be a
unique prefix.`;

class Die extends Error {}

/** @param {string} message @returns {never} */
function die(message) {
  throw new Die(message);
}

/** @param {string} text */
const say = (text) => sink(`${text}\n`);
/** Where `say` writes: the terminal, or the debug report while it records doctor. */
let sink = (/** @type {string} */ text) => void process.stdout.write(text);

// ---- Shared rules (the same as src/bridge/endpoint.ts and src/bridge/paths.ts) -------------

/** Where the bridge listens: a Unix socket, or a named pipe on Windows. @param {string} base */
export function bridgeEndpoint(base, platform = process.platform) {
  if (platform !== "win32") return join(base, "run", "bridge.sock");
  const key = createHash("sha256").update(win32.resolve(base).toLowerCase()).digest("hex").slice(0, 16);
  return `\\\\.\\pipe\\ki-deck-${key}`;
}

/**
 * Whether the answer to `nonce` came from the bridge that wrote `keyFile` (src/bridge/endpoint.ts:
 * on a named pipe, another user could have taken the name while no bridge ran).
 * @param {string} keyFile @param {string} nonce @param {unknown} proof
 */
export function provesBridge(keyFile, nonce, proof) {
  let key;
  try {
    key = readFileSync(keyFile, "utf8").trim();
  } catch {
    return false;
  }
  const expected = createHmac("sha256", key).update(nonce).digest("hex");
  // Only hex reaches the comparison: a Latin-1 header character can be two bytes.
  return typeof proof === "string" && /^[0-9a-f]{64}$/.test(proof) && timingSafeEqual(Buffer.from(proof), Buffer.from(expected));
}

const NOT_OUR_BRIDGE = "the pipe did not prove it is this user's bridge";

/**
 * A connection to the bridge that proved itself (GET /v1/proof with a nonce) before the caller's
 * request goes out on it. The same as src/bridge/endpoint.ts provenConnection.
 * @param {string} endpoint @param {string} keyFile
 * @returns {Promise<import("node:net").Socket>}
 */
export function provenConnection(endpoint, keyFile, timeoutMs = 5000) {
  return new Promise((resolveSocket, reject) => {
    const nonce = randomBytes(16).toString("hex");
    const socket = connect(endpoint);
    let head = Buffer.alloc(0);
    /** @param {Error} error */
    const fail = (error) => {
      clearTimeout(timer);
      socket.destroy();
      reject(error);
    };
    const timer = setTimeout(() => fail(new Error("the bridge did not answer in time")), timeoutMs);
    /** @param {Buffer} chunk */
    const onData = (chunk) => {
      head = Buffer.concat([head, chunk]);
      const end = head.indexOf("\r\n\r\n");
      if (end < 0) {
        if (head.length > 16 * 1024) fail(new Error(NOT_OUR_BRIDGE));
        return;
      }
      clearTimeout(timer);
      socket.off("data", onData);
      socket.off("error", fail);
      const [status, ...lines] = head.subarray(0, end).toString("latin1").split("\r\n");
      const proof = lines.find((h) => h.toLowerCase().startsWith("x-kd-proof:"))?.slice("x-kd-proof:".length).trim();
      if (!/^HTTP\/1\.1 204 /.test(status ?? "") || head.length !== end + 4 || !provesBridge(keyFile, nonce, proof)) return fail(new Error(NOT_OUR_BRIDGE));
      resolveSocket(socket);
    };
    socket.on("data", onData);
    socket.once("error", fail);
    socket.write(`GET /v1/proof HTTP/1.1\r\nHost: localhost\r\nx-kd-nonce: ${nonce}\r\n\r\n`);
  });
}

/** Kiro's folder name for a workspace (~/.kiro/workspace-roots/<key>). @param {string} path */
export function kiroWorkspaceKey(path) {
  const windowsPath = /^[A-Za-z]:([\\/]|$)/.test(path) || /^[\\/]{2}[^\\/]/.test(path);
  const normalized = windowsPath ? path.replace(/\\/g, "/").toLowerCase() : path;
  return createHash("sha256").update(normalized).digest("hex").slice(0, 16);
}

// ---- The bridge ----------------------------------------------------------------------------

/**
 * One request to the bridge. Resolves undefined when it does not answer.
 * @param {string} method @param {string} path @param {unknown} [body] @param {number} [timeoutMs]
 * @returns {Promise<{ status: number, text: string } | undefined>}
 */
function bridge(method, path, body, timeoutMs = 120_000) {
  return new Promise((done) => {
    const data = body === undefined ? undefined : JSON.stringify(body);
    /** @type {Record<string, string | number>} */
    const headers = data === undefined ? {} : { "content-type": "application/json", "content-length": Buffer.byteLength(data) };
    // A named pipe can be served by another user (see provesBridge): it must prove itself before
    // anything is sent, and one that does not counts as no bridge.
    /** @type {import("node:http").RequestOptions["createConnection"]} */
    const proven = (_options, connected) => {
      provenConnection(ENDPOINT, join(BASE, "run", "bridge.key")).then(
        (socket) => connected(null, socket),
        (/** @type {Error} */ error) => {
          if (error.message === NOT_OUR_BRIDGE) process.stderr.write(`ki-deck: ${ENDPOINT} ${NOT_OUR_BRIDGE}; ignoring it\n`);
          connected(error, /** @type {never} */ (undefined));
        },
      );
      return undefined;
    };
    const req = request(
      { socketPath: ENDPOINT, path, method, timeout: timeoutMs, headers, ...(ENDPOINT.startsWith("\\\\.\\pipe\\") ? { createConnection: proven } : {}) },
      (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => (text += chunk));
        res.on("end", () => done({ status: res.statusCode ?? 0, text }));
      },
    );
    req.on("timeout", () => req.destroy());
    req.on("error", () => done(undefined));
    req.end(data);
  });
}

/** The bridge's health document, undefined when it is not running. @returns {Promise<Record<string, any> | undefined>} */
async function health() {
  const res = await bridge("GET", "/v1/health", undefined, 1000);
  if (!res || res.status !== 200) return undefined;
  try {
    return JSON.parse(res.text);
  } catch {
    return undefined;
  }
}

async function requireBridge() {
  const h = await health();
  if (!h) die("the Stream Deck plugin is not running. Open Stream Deck first.");
  return h;
}

/** POSTs `body`, prints the bridge's message, and fails when the bridge declined. @param {string} path @param {object} body */
async function post(path, body) {
  const res = await bridge("POST", path, body);
  if (!res) die("no answer from the Stream Deck plugin");
  /** @type {{ ok?: boolean, message?: string }} */
  let answer;
  try {
    answer = JSON.parse(res.text);
  } catch {
    say(res.text);
    return 1;
  }
  if (answer.message) say(answer.message);
  return answer.ok ? 0 : 1;
}

// ---- Files ---------------------------------------------------------------------------------

/** @param {string} path */
function readText(path) {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
}

const gated = () => readText(join(BASE, "gated")).split(/\r?\n/).map((l) => l.trim()).filter((c) => CATEGORIES.includes(c));

function requireInstall() {
  if (!existsSync(KD_HOOK)) die(`not installed. Run the installer first (${WIN ? "node scripts\\install.mjs" : "scripts/install.sh"} in the repository).`);
}

/** Replaces `path` with `text` atomically. A hook reading it right now may hold it on Windows: retry. @param {string} path @param {string} text */
function writeAtomic(path, text) {
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, text, { mode: 0o600 });
  for (let i = 0; ; i++) {
    try {
      renameSync(tmp, path);
      return;
    } catch (error) {
      if (i >= 20 || !["EPERM", "EACCES", "EBUSY"].includes(/** @type {NodeJS.ErrnoException} */ (error).code ?? "")) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50); // a short, synchronous pause
    }
  }
}

/** A file's age, for doctor. @param {string} path */
function age(path) {
  const s = Math.round((Date.now() - statSync(path).mtimeMs) / 1000);
  if (s < 120) return `${s}s ago`;
  if (s < 7200) return `${Math.floor(s / 60)}m ago`;
  return `${Math.floor(s / 3600)}h ago`;
}

/** POSIX: `dir` exists and only its owner may enter it (mode 700). @param {string} dir */
function isPrivateDir(dir) {
  try {
    const st = statSync(dir);
    return st.isDirectory() && (st.mode & 0o777) === 0o700;
  } catch {
    return false;
  }
}

// ---- Programs --------------------------------------------------------------------------------

/** Output of a quick command, "" when it fails. @param {string} cmd @param {string[]} args @param {NodeJS.ProcessEnv} [env] */
function quiet(cmd, args, env) {
  try {
    return execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 15_000, windowsHide: true, ...(env ? { env } : {}) }).trim();
  } catch {
    return "";
  }
}

/** The first `name` on the PATH (with .exe on Windows), or the first of `extra` that exists. @param {string} name @param {string[]} [extra] */
function which(name, extra = []) {
  const file = WIN ? `${name}.exe` : name;
  const dirs = (process.env.PATH ?? "").split(WIN ? ";" : ":").filter(Boolean);
  return [...dirs.map((d) => join(d, file)), ...extra].find((p) => {
    try {
      return statSync(p).isFile();
    } catch {
      return false;
    }
  });
}

const kiroExe = () => KIRO_DIRS.map((d) => join(d, "Kiro.exe")).find((p) => existsSync(p));

/** macOS: Kiro's `kiro` command, else the same launcher inside Kiro.app. */
const kiroCommand = () => which("kiro", KIRO_APPS.map((app) => join(app, "Contents", "Resources", "app", "bin", "code")));

/**
 * Kiro's command line: `kiro` on macOS; on Windows what kiro.cmd runs, Kiro.exe as Node with
 * Kiro's cli.js, without cmd.exe. True when it succeeded.
 * @param {string[]} args
 */
function kiroCli(args) {
  if (!WIN) {
    const kiro = kiroCommand();
    return kiro !== undefined && spawnSync(kiro, args, { stdio: "ignore", env: appEnv(), timeout: 120_000 }).status === 0;
  }
  return electronCli(kiroExe(), args);
}

/**
 * VS Code's command line, as kiroCli: `code` (or the launcher inside Visual Studio Code.app) on
 * macOS, Code.exe with its cli.js on Windows. True when it succeeded.
 * @param {string[]} args
 */
function codeCli(args) {
  if (!WIN) {
    const code = which("code", VSCODE_APPS.map((app) => join(app, "Contents", "Resources", "app", "bin", "code")));
    return code !== undefined && spawnSync(code, args, { stdio: "ignore", env: appEnv(), timeout: 120_000 }).status === 0;
  }
  return electronCli(VSCODE_DIRS.map((d) => join(d, "Code.exe")).find((p) => existsSync(p)), args);
}

/**
 * What an editor's .cmd launcher runs on Windows: its exe as Node with its cli.js. Kiro keeps
 * cli.js next to Kiro.exe; VS Code in a folder named after its build (`<dir>\c1c08d4bc3\resources`).
 * @param {string | undefined} exe
 * @param {string[]} args
 */
function electronCli(exe, args) {
  if (!exe) return false;
  const dir = dirname(exe);
  const inApp = (/** @type {string} */ d) => join(d, "resources", "app", "out", "cli.js");
  const builds = readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => inApp(join(dir, e.name)))
    .filter((p) => existsSync(p))
    .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
  const cli = existsSync(inApp(dir)) ? inApp(dir) : builds[0];
  if (!cli) return false;
  /** @type {NodeJS.ProcessEnv} */
  const env = { ...process.env, ELECTRON_RUN_AS_NODE: "1" };
  delete env.VSCODE_DEV;
  return spawnSync(exe, [cli, ...args], { stdio: "ignore", env, windowsHide: true, timeout: 120_000 }).status === 0;
}

/** The newest companion version in an editor's extensions folder, "" when it has none. @param {string} dir */
function companionIn(dir) {
  const names = (existsSync(dir) ? readdirSync(dir) : []).filter((d) => d.startsWith(`${COMPANION_ID}-`));
  return names.map((d) => d.slice(COMPANION_ID.length + 1).replace(/-.*$/, "")).sort((a, b) => a.localeCompare(b, undefined, { numeric: true })).at(-1) ?? "";
}

/**
 * The environment for an app this command starts. When Kiro's Electron runs this command as
 * Node, the app must not start as Node too.
 */
function appEnv() {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  return env;
}

/**
 * Opens a file or URL in its default app. macOS's open hands it to Launch Services and returns at
 * once, so it runs to its end; the others start the app and are left running.
 * @param {string} target @param {string[]} [options] for macOS's open: -t (text editor), -b (target is a bundle ID)
 */
function open(target, options = []) {
  if (WIN) {
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(target)) spawn(join(SYSTEM, "System32", "rundll32.exe"), ["url.dll,FileProtocolHandler", target], { detached: true, stdio: "ignore" }).unref();
    else spawn(join(SYSTEM, "explorer.exe"), [target], { detached: true, stdio: "ignore" }).unref();
  } else if (MAC) {
    spawnSync("open", [...options, target], { stdio: "ignore", env: appEnv(), timeout: 30_000 });
  } else {
    spawn("xdg-open", [target], { detached: true, stdio: "ignore", env: appEnv() }).unref();
  }
}

/** macOS: an app's version from its Info.plist, "" when it is not there. @param {string} app */
const appVersion = (app) => quiet("plutil", ["-extract", "CFBundleShortVersionString", "raw", "-o", "-", join(app, "Contents", "Info.plist")]);

/** The version in a `reg query` answer for a program's uninstall entry. @param {string} displayName */
function installedVersion(displayName) {
  const reg = join(SYSTEM, "System32", "reg.exe");
  for (const root of ["HKCU", "HKLM"]) {
    const found = quiet(reg, ["query", `${root}\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall`, "/s", "/f", displayName, "/d", "/e"]);
    const key = found.split(/\r?\n/).find((l) => l.startsWith("HKEY_"));
    if (!key) continue;
    const m = /DisplayVersion\s+REG_\w+\s+(.+)/.exec(quiet(reg, ["query", key.trim(), "/v", "DisplayVersion"]));
    if (m?.[1]) return m[1].trim();
  }
  return "";
}

// macOS's own tools (pgrep, osascript, open, pkgutil, plutil, ps, sw_vers) are found on the
// PATH, as the earlier sh command found them, so tests can stand in for them. Windows' come
// from System32 by path.
const SD_PROCESS = "Elgato Stream Deck.app/Contents/MacOS";

const streamDeckRunning = () =>
  WIN
    ? quiet(join(SYSTEM, "System32", "tasklist.exe"), ["/FI", "IMAGENAME eq StreamDeck.exe", "/FO", "CSV", "/NH"]).toLowerCase().includes("streamdeck.exe")
    : spawnSync("pgrep", ["-f", SD_PROCESS], { stdio: "ignore" }).status === 0;

/** @param {number} ms */
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

/** Quits Stream Deck and waits for it to be gone. Windows: asks it to close, ends it after 5 s (as the installer does). */
async function quitStreamDeck() {
  const taskkill = join(SYSTEM, "System32", "taskkill.exe");
  if (WIN) quiet(taskkill, ["/IM", "StreamDeck.exe"]);
  else quiet("osascript", ["-e", 'tell application id "com.elgato.StreamDeck" to quit']);
  for (let i = 0; i < 20 && streamDeckRunning(); i++) {
    if (WIN && i === 5) quiet(taskkill, ["/F", "/T", "/IM", "StreamDeck.exe"]);
    await sleep(1000);
  }
  return !streamDeckRunning();
}

/** macOS: ends a Stream Deck that did not quit when asked (as scripts/pkg/install/preinstall does). */
async function terminateStreamDeck() {
  quiet("pkill", ["-TERM", "-f", SD_PROCESS]);
  for (let i = 0; i < 10 && streamDeckRunning(); i++) await sleep(1000);
  return !streamDeckRunning();
}

function startStreamDeck() {
  if (WIN) {
    if (existsSync(STREAM_DECK_EXE)) spawn(STREAM_DECK_EXE, [], { detached: true, stdio: "ignore", env: appEnv() }).unref();
  } else open("com.elgato.StreamDeck", ["-b"]);
}

/** Dotted version `a` is at least `b`, comparing major and minor. @param {string} a @param {string} b */
function atLeast(a, b) {
  const [x1 = 0, x2 = 0] = a.split(".").map((n) => Number.parseInt(n, 10) || 0);
  const [y1 = 0, y2 = 0] = b.split(".").map((n) => Number.parseInt(n, 10) || 0);
  return x1 !== y1 ? x1 > y1 : x2 >= y2;
}

/** @param {string} question */
async function confirm(question) {
  if (!process.stdin.isTTY) die("not a terminal: re-run with --yes");
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answer = await new Promise((done) => rl.question(`${question} [y/N] `, done));
  rl.close();
  return ["y", "Y", "yes"].includes(String(answer).trim());
}

// ---- Commands --------------------------------------------------------------------------------

/** @param {string[]} args */
function cmdGate(args) {
  const [category, state] = args;
  if (args.length !== 2 || !CATEGORIES.includes(category ?? "") || !["on", "off"].includes(state ?? "")) die("usage: ki-deck gate <shell|write|mcp> <on|off>");
  requireInstall();
  const keep = CATEGORIES.filter((c) => (c === category ? state === "on" : gated().includes(c)));
  writeAtomic(join(BASE, "gated"), keep.map((c) => `${c}\n`).join(""));
  if (state === "on") {
    say(`Gate on for ${category}: approvals wait for Stream Deck. If Stream Deck is unreachable, Kiro shows its own prompt.`);
    say("To avoid approving twice, add the allow rules from: ki-deck permissions <workspace>");
  } else {
    say(`Gate off for ${category}: Kiro decides as usual; Stream Deck only displays activity.`);
  }
  return 0;
}

/** @param {string[]} args */
function cmdLockdown(args) {
  requireInstall();
  const file = join(BASE, "lockdown");
  if (args[0] === "on") {
    writeFileSync(file, "", { mode: 0o600 });
    say("Lockdown on: shell, writes and MCP are blocked in every Kiro session, even if Stream Deck is closed.");
  } else if (args[0] === "off") {
    rmSync(file, { force: true });
    say("Lockdown off.");
  } else {
    die("usage: ki-deck lockdown <on|off>");
  }
  return 0;
}

async function cmdStatus() {
  say(`Gated categories: ${gated().join(" ") || "none (Mirror mode everywhere)"}`);
  say(`Lockdown:         ${existsSync(join(BASE, "lockdown")) ? "ON" : "off"}`);
  say(`Kiro hooks:       ${existsSync(HOOK_FILE) ? "installed" : "missing"}`);
  const h = await health();
  say(`Bridge:           ${h ? `running ${JSON.stringify(h)}` : "not running"}`);
  return 0;
}

/**
 * kiro-cli's chat engine: "v3" and so on, "" when unknown. JSON gives just the value; older
 * kiro-cli only prints it as text, with the scope after it ("v3 (global)").
 * @param {string} kiroCliExe
 */
function agentEngine(kiroCliExe) {
  const json = quiet(kiroCliExe, ["settings", "chat.agentEngine", "--format", "json"]).replace(/["\s]/g, "");
  if (/^v\d/.test(json)) return json;
  const text = (quiet(kiroCliExe, ["settings", "chat.agentEngine"]).split(/\s+/)[0] ?? "").replace(/"/g, "");
  return /^v\d/.test(text) ? text : "";
}

/** The companions' traces (run/companion-<extension host pid>.jsonl), newest first. */
function companionTraces() {
  const run = join(BASE, "run");
  return (existsSync(run) ? readdirSync(run) : [])
    .map((f) => ({ file: join(run, f), pid: Number(/^companion-(\d+)\.jsonl$/.exec(f)?.[1] ?? 0) }))
    .filter((t) => t.pid > 1)
    .map((t) => ({ ...t, mtime: statSync(t.file).mtimeMs }))
    .sort((a, b) => b.mtime - a.mtime);
}

/** A process that is still a Kiro extension host (PIDs are reused). @param {number} pid */
function isKiroWindow(pid) {
  if (MAC) return quiet("ps", ["-o", "comm=", "-p", String(pid)]).includes("Kiro Helper");
  if (WIN) return quiet(join(SYSTEM, "System32", "tasklist.exe"), ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"]).toLowerCase().includes('"kiro.exe"');
  return false;
}

/**
 * What a companion trace says about its window: the companion version it started with, and the
 * window's own folder (the first of its latest endpoints line; the rest are other windows').
 * @param {string} file
 */
function readTrace(file) {
  let version = "";
  let folder = "";
  for (const line of readText(file).split("\n")) {
    if (!line.includes('"event":"started"') && !line.includes('"event":"endpoints"')) continue;
    try {
      /** @type {{ event?: unknown, version?: unknown, folders?: unknown }} */
      const entry = JSON.parse(line);
      if (entry.event === "started" && typeof entry.version === "string") version = entry.version;
      if (entry.event === "endpoints" && Array.isArray(entry.folders) && typeof entry.folders[0] === "string") folder = entry.folders[0];
    } catch {
      // a line cut short while it was written
    }
  }
  return { version, folder };
}

/**
 * The programs the hook file starts, with %USERPROFILE% (Windows) or $HOME (POSIX) expanded.
 * @param {string} json
 */
export function hookPrograms(json) {
  /** @type {{ hooks?: Array<{ action?: { command?: unknown } }> }} */
  const file = JSON.parse(json);
  const programs = new Set();
  for (const hook of file.hooks ?? []) {
    const command = hook.action?.command;
    if (typeof command !== "string" || !command.includes("kd-hook")) continue;
    const program = /^"([^"]+)"/.exec(command)?.[1] ?? command.split(" ")[0] ?? "";
    programs.add(program.replace(/%USERPROFILE%/gi, HOME).replace(/\$HOME|\$\{HOME\}/g, HOME));
  }
  return [...programs];
}

/** The plugin folder holds ki-deck's Claude Code plugin (and nothing else's under that name). */
function claudePluginIsOurs() {
  try {
    const manifest = JSON.parse(readFileSync(join(CLAUDE_PLUGIN_DIR, ".claude-plugin", "plugin.json"), "utf8"));
    return manifest.name === "ki-deck" && readFileSync(join(CLAUDE_PLUGIN_DIR, "hooks", "hooks.json"), "utf8").includes("kd-hook");
  } catch {
    return false;
  }
}

/** The Copilot hook file is ki-deck's: it runs kd-hook. */
function copilotHooksAreOurs() {
  try {
    return readFileSync(COPILOT_HOOK_FILE, "utf8").includes("kd-hook");
  } catch {
    return false;
  }
}

/**
 * The programs a Claude Code or Copilot hook file of ki-deck starts: the program itself where it
 * is started directly (Claude Code's `command` with `args`, Copilot's `exec`; the shell line of
 * Copilot's entry for VS Code's Local harness starts the same one), else the quoted program of a
 * shell line (`bash` / `powershell` of older Copilot files, for the one this OS runs).
 * @param {string} json
 */
export function agentHookPrograms(json) {
  /** @type {{ hooks?: Record<string, unknown[]> }} */
  const file = JSON.parse(json);
  const programs = new Set();
  /** @param {unknown} h */
  const add = (h) => {
    if (typeof h !== "object" || h === null) return;
    const hook = /** @type {Record<string, unknown>} */ (h);
    if (Array.isArray(hook.hooks)) hook.hooks.forEach(add); // Claude Code: matcher groups
    const direct = Array.isArray(hook.args) ? [hook.exec, hook.command].find((v) => typeof v === "string" && v.includes("kd-hook")) : undefined;
    if (typeof direct === "string") {
      programs.add(direct); // a path, unquoted, spaces and all
      return;
    }
    const line = [hook.command, WIN ? hook.powershell : hook.bash].find((v) => typeof v === "string" && v.includes("kd-hook"));
    if (typeof line !== "string") return;
    programs.add(/"([^"]+)"/.exec(line)?.[1] ?? line.split(" ")[0] ?? "");
  };
  for (const list of Object.values(file.hooks ?? {})) if (Array.isArray(list)) list.forEach(add);
  return [...programs];
}

async function cmdDoctor() {
  let fails = 0;
  const pass = (/** @type {string} */ t) => say(`  ok    ${t}`);
  const warn = (/** @type {string} */ t) => say(`  warn  ${t}`);
  const fail = (/** @type {string} */ t) => {
    say(`  FAIL  ${t}`);
    fails++;
  };

  say("System");
  if (WIN) {
    if (Number.parseInt(release(), 10) >= 10) pass(`${version()} (${release()})`);
    else fail(`Windows ${release()} (Windows 10 or later required)`);
  } else if (MAC) {
    const mac = quiet("sw_vers", ["-productVersion"]);
    if (atLeast(mac, "13.0")) pass(`macOS ${mac}`);
    else fail(`macOS ${mac || "(unknown version)"} (13 or later required)`);
  } else {
    pass(`${version()} (${release()})`);
  }
  pass(`Node.js ${process.versions.node} runs this command`);

  say("Stream Deck");
  if (WIN || MAC) {
    const sd = WIN ? (existsSync(STREAM_DECK_EXE) ? installedVersion("Elgato Stream Deck") || "installed" : "") : appVersion(SD_APP);
    if (!sd) fail("Stream Deck app not found. Install it from https://www.elgato.com/downloads");
    else if (sd === "installed" || atLeast(sd, "7.6")) pass(sd === "installed" ? "Stream Deck installed" : `Stream Deck ${sd}`);
    else fail(`Stream Deck ${sd} (the plugin needs 7.6 or later)`);
    if (streamDeckRunning()) pass("Stream Deck is running");
    else warn("Stream Deck is not running");
  }
  if (existsSync(PLUGIN_DIR)) pass(`plugin ${PLUGIN_UUID} installed`);
  else warn(`plugin ${PLUGIN_UUID} not installed: double-click the .streamDeckPlugin package, or run the installer from the repository`);
  const h = await health();
  if (h) pass(`bridge answering on ${ENDPOINT}`);
  else warn("bridge not answering (starts with the plugin)");

  say("Kiro");
  if (WIN) {
    const dir = KIRO_DIRS.find((d) => existsSync(join(d, "Kiro.exe")));
    let kv = "";
    try {
      kv = dir ? JSON.parse(readFileSync(join(dir, "resources", "app", "package.json"), "utf8")).version : "";
    } catch {
      // no version
    }
    if (dir) pass(`Kiro IDE ${kv || "installed"}`);
    else warn("Kiro IDE not found");
  } else if (MAC) {
    const kv = KIRO_APPS.map(appVersion).find(Boolean);
    if (kv) pass(`Kiro IDE ${kv}`);
    else warn("Kiro IDE not found in /Applications");
  }
  const kiroCliExe = which("kiro-cli", WIN ? [join(PROGRAM_FILES, "Kiro-Cli", "kiro-cli.exe")] : MAC ? ["/Applications/Kiro CLI.app/Contents/MacOS/kiro-cli"] : []);
  if (kiroCliExe) {
    pass(quiet(kiroCliExe, ["--version"]).split(/\r?\n/)[0] || "kiro-cli");
    // Only the V3 engine runs global hooks; kiro-cli 3.0 chats on V2 unless told otherwise.
    const engine = agentEngine(kiroCliExe);
    if (engine === "v3") pass("kiro-cli chat uses the V3 engine, which runs the hooks");
    else warn(`kiro-cli chat uses the ${engine || "default V2"} engine, which ignores ~/.kiro/hooks. Run: kiro-cli settings chat.agentEngine v3 (or start chats with --agent-engine v3)`);
  } else {
    warn("kiro-cli not found (only needed for CLI sessions, deck sessions, and credits while no Kiro window is open)");
  }
  const companions = (existsSync(KIRO_EXTENSIONS) ? readdirSync(KIRO_EXTENSIONS) : []).filter((d) => d.startsWith(`${COMPANION_ID}-`));
  if (companions.length) {
    const newest = companions.map((d) => d.slice(COMPANION_ID.length + 1).replace(/-.*$/, "")).sort((a, b) => a.localeCompare(b, undefined, { numeric: true })).at(-1) ?? "";
    pass(`companion extension installed (${COMPANION_ID} ${newest})`);
    const traces = companionTraces();
    if (traces[0]) pass(`companion observed Kiro ${age(traces[0].file)}`);
    // Each open window keeps the companion it loaded; an older one may not pass prompts on.
    for (const trace of traces.filter((t) => isKiroWindow(t.pid))) {
      const { version: running, folder } = readTrace(trace.file);
      const where = `the Kiro window ${folder ? `for ${basename(folder)} ` : ""}(extension host ${trace.pid})`;
      if (running === newest) pass(`${where} runs the current companion`);
      else warn(`${where} runs companion ${running || "0.2.0 or older"}, so its prompts, chat focus or context use may not reach the deck. Reload it: Command Palette -> Developer: Reload Window`);
    }
    const kiroWindows = h && Array.isArray(h.companions) ? h.companions.filter((/** @type {{ app?: string }} */ c) => c.app !== "vscode") : undefined;
    if (kiroWindows) {
      if (kiroWindows.length > 0) pass(`${kiroWindows.length} Kiro window(s) linked to the bridge: Session keys open their chat and show context use`);
      else warn("no Kiro window linked to the bridge: reload open Kiro windows (Command Palette -> Developer: Reload Window)");
    }
    if (h && Array.isArray(h.noHooks) && h.noHooks.length) {
      warn(
        `Kiro runs no hooks for chats in: ${h.noHooks.join(", ")}. The deck shows them only while Kiro asks for approval. Kiro keeps hooks off in a window opened before its folder was trusted: reload that window (Command Palette -> Developer: Reload Window)`,
      );
    }
  } else {
    warn("companion extension not installed (optional; lets the deck answer Kiro's own IDE prompts). Run the installer");
  }

  for (const [name, found, installed, ours, file, agent, how] of [
    [
      "Claude Code",
      !!which("claude", [join(HOME, ".local", "bin", WIN ? "claude.exe" : "claude")]) || existsSync(join(HOME, ".claude")),
      existsSync(CLAUDE_PLUGIN_DIR),
      claudePluginIsOurs(),
      join(CLAUDE_PLUGIN_DIR, "hooks", "hooks.json"),
      "claude",
      "start a NEW Claude Code session (or run /reload-plugins in an open one), send a prompt, run doctor again",
    ],
    [
      "GitHub Copilot",
      existsSync(dirname(dirname(COPILOT_HOOK_FILE))) || !!which("copilot") || !!which("code"),
      existsSync(COPILOT_HOOK_FILE),
      copilotHooksAreOurs(),
      COPILOT_HOOK_FILE,
      "copilot",
      "start a NEW Copilot chat in VS Code (Agent mode), send a prompt, run doctor again",
    ],
  ]) {
    if (!found && !installed) continue;
    say(/** @type {string} */ (name));
    if (!installed) {
      warn(`${name} found, but ki-deck's hooks for it are not installed: run the installer`);
      continue;
    }
    if (!ours) {
      warn(`${file} is not ki-deck's; the installer leaves it alone`);
      continue;
    }
    try {
      const missing = agentHookPrograms(readFileSync(/** @type {string} */ (file), "utf8")).filter((p) => !existsSync(p));
      if (missing.length) fail(`${file} starts programs that do not exist: ${missing.join(", ")}. Run the installer`);
      else pass(`hooks installed: ${file}`);
    } catch {
      fail(`${file} is not valid JSON: run the installer`);
    }
    const markers = ["ide", "cli"].map((surface) => join(BASE, "run", `seen-${agent}-${surface}`)).filter((m) => existsSync(m));
    if (markers.length) {
      for (const m of markers) pass(`${name} ${m.endsWith("-ide") ? "in VS Code" : "in a terminal"} called the hooks ${age(m)}`);
    } else {
      warn(`no event from ${name} yet: ${how}`);
    }
  }

  // Copilot's limits for the Usage key: through the companion in VS Code, else gh.
  const vscodeCompanion = companionIn(VSCODE_EXTENSIONS);
  const ghExe = which("gh", WIN ? [join(PROGRAM_FILES, "GitHub CLI", "gh.exe")] : []);
  if (vscodeCompanion || existsSync(COPILOT_HOOK_FILE)) {
    say("GitHub Copilot's limits");
    if (vscodeCompanion) pass(`companion extension installed in VS Code (${COMPANION_ID} ${vscodeCompanion}): it reads them with VS Code's GitHub sign-in`);
    else warn(`companion extension not in VS Code, which reads them without gh: run the installer${ghExe ? "" : ", or install gh and run gh auth login"}`);
    if (ghExe) pass(`gh: ${ghExe} (used when no VS Code window can read them, and for usage.copilotAccount)`);
    const vscodeWindows = h && Array.isArray(h.companions) ? h.companions.filter((/** @type {{ app?: string }} */ c) => c.app === "vscode").length : undefined;
    if (vscodeCompanion && vscodeWindows !== undefined) {
      if (vscodeWindows > 0) pass(`${vscodeWindows} VS Code window(s) linked to the bridge`);
      else warn(`no VS Code window linked to the bridge: open VS Code, or reload its windows (Command Palette -> Developer: Reload Window)${ghExe ? "; until then gh reads them" : ""}`);
    }
    const copilot = h?.limits?.copilot;
    if (copilot?.error) warn(`last reading failed: ${copilot.error}`);
    else if (copilot?.at) pass(`read ${h?.copilotSource === "vscode" ? "through VS Code" : "with gh"} at ${copilot.at}`);
  }

  say("ki-deck");
  if (WIN) {
    if (existsSync(BASE)) pass(BASE);
    else fail(`${BASE} missing`);
  } else if (isPrivateDir(BASE)) pass(`${BASE} (private)`);
  else fail(`${BASE} missing or not mode 700`);
  // A gate hook whose program cannot start counts as "no opinion" for Kiro: check it runs.
  const kdVersion = existsSync(KD_HOOK) ? quiet(KD_HOOK, ["version"]) : "";
  if (kdVersion) pass(`kd-hook ${kdVersion}`);
  else fail(`kd-hook missing, from before 0.14 (the sh one), or not running (${KD_HOOK}): run the installer`);
  if (!existsSync(HOOK_FILE)) {
    fail(`hook file missing: ${HOOK_FILE}`);
  } else {
    try {
      const missing = hookPrograms(readFileSync(HOOK_FILE, "utf8")).filter((p) => !existsSync(p));
      if (missing.length) fail(`the hook file starts programs that do not exist: ${missing.join(", ")}. Run the installer`);
      else pass(`hook file ${HOOK_FILE}`);
    } catch {
      fail(`hook file is not valid JSON: ${HOOK_FILE}`);
    }
  }
  for (const f of existsSync(join(HOME, ".kiro", "hooks")) ? readdirSync(join(HOME, ".kiro", "hooks")) : []) {
    if (f.endsWith(".json") && f !== basename(HOOK_FILE)) warn(`other global hooks run alongside: ${f}`);
  }
  for (const [surface, what, how] of [
    ["ide", "Kiro IDE", "open a NEW chat session, send a prompt, run doctor again"],
    ["cli", "kiro-cli", "start a NEW kiro-cli chat, send a prompt, run doctor again"],
  ]) {
    const marker = join(BASE, "run", `seen-${surface}`);
    if (existsSync(marker)) pass(`${what} called the hooks ${age(marker)}`);
    else warn(`no event from ${what} yet: ${how}`);
  }
  const g = gated();
  if (g.length) pass(`gated: ${g.join(" ")}. Those calls wait for the deck, and Allow there approves them (the agents' own deny rules still win)`);
  else pass("no gates (Mirror mode): the agents prompt exactly as before");
  if (existsSync(join(BASE, "lockdown"))) warn("lockdown is ON: ki-deck lockdown off");
  if (WIN) {
    const onPath = (process.env.PATH ?? "").split(";").some((d) => d && win32.resolve(d).toLowerCase() === win32.resolve(BASE, "bin").toLowerCase());
    if (onPath) pass("the ki-deck command is on your PATH");
    else warn(`${join(BASE, "bin")} is not on this terminal's PATH: open a new terminal (the installer added it to your user PATH)`);
  }

  const push = h && typeof h.push === "string" ? h.push : "";
  if (MAC || push) say("Optional");
  if (MAC) {
    if (which("terminal-notifier")) pass("terminal-notifier");
    else warn("terminal-notifier not installed (brew install terminal-notifier) for clickable notifications");
  }
  if (push === "off") pass("push notifications off (optional: notifications.push, then ki-deck push test)");
  else if (push.startsWith("invalid")) warn(`push notifications: ${push}`);
  else if (push) pass(`push notifications: ${push}`);

  say("");
  say(fails === 0 ? "No blocking problems." : `${fails} blocking problem(s). Cannot fix it? Run ki-deck debug-report and send the file it writes.`);
  return fails === 0 ? 0 : 1;
}

/** @param {string[]} args */
function cmdPermissions(args) {
  // The current folder as the shell names it (a symlink stays one), which Kiro may have hashed.
  const logical = !args[0] && process.env.PWD && existsSync(process.env.PWD) && realpathSync(process.env.PWD) === realpathSync(process.cwd()) ? process.env.PWD : undefined;
  const input = resolve(args[0] ?? logical ?? process.cwd());
  if (!existsSync(input) || !statSync(input).isDirectory()) die(`not a directory: ${input}`);
  // Observed, not documented: Kiro names the folder after the first 16 hex chars of
  // sha256(workspace path), on Windows with "/" and in lowercase. Try the path as given and real.
  const roots = join(HOME, ".kiro", "workspace-roots");
  const real = realpathSync(input);
  const dir = [input, real].map((p) => join(roots, kiroWorkspaceKey(p))).find((d) => existsSync(d));
  say(`Workspace: ${real}`);
  if (dir) say(`Permissions file: ${join(dir, "permissions.yaml")}`);
  else {
    say("Permissions file: not created yet. In Kiro, open the Command Palette and run");
    say('  "Open Permissions (Workspace)", or pick "Always allow → This workspace" once.');
  }
  const g = gated();
  if (!g.length) {
    say("");
    say("No category is gated, so no rules are needed.");
    return 0;
  }
  say("");
  say("Add these items under 'rules:' (this command never edits the file for you):");
  say("");
  for (const c of g) {
    if (c === "shell") say('  - capability: shell\n    effect: allow\n    match: ["*"]');
    if (c === "write") say('  - capability: fs_write\n    effect: allow\n    match: ["./**"]');
    if (c === "mcp") say('  - capability: mcp\n    effect: allow\n    match: ["*"]');
  }
  if (g.includes("shell")) {
    say("  - capability: shell");
    say("    effect: deny        # deny always wins, even over Stream Deck");
    say(WIN ? '    match: ["Remove-Item -Recurse *", "rm -rf *", "git push --force*"]' : '    match: ["sudo *", "rm -rf *", "git push --force*"]');
  }
  return 0;
}

// ---- Profiles --------------------------------------------------------------------------------

/**
 * The files of a zip archive (a .streamDeckProfile) by name, as scripts/lib/zip.mjs reads them:
 * stored and deflated entries, no folder entries. Copied here because this file stands alone.
 * @param {Buffer} archive
 * @returns {Map<string, Buffer>}
 */
export function unzip(archive) {
  let end = archive.length - 22;
  while (end >= 0 && archive.readUInt32LE(end) !== 0x06054b50) end--;
  if (end < 0) throw new Error("not a zip archive");
  const count = archive.readUInt16LE(end + 10);
  let at = archive.readUInt32LE(end + 16);
  /** @type {Map<string, Buffer>} */
  const files = new Map();
  for (let i = 0; i < count; i++) {
    if (archive.readUInt32LE(at) !== 0x02014b50) throw new Error("broken zip directory");
    const method = archive.readUInt16LE(at + 10);
    const size = archive.readUInt32LE(at + 20);
    const nameLength = archive.readUInt16LE(at + 28);
    const offset = archive.readUInt32LE(at + 42);
    const name = archive.toString("utf8", at + 46, at + 46 + nameLength);
    at += 46 + nameLength + archive.readUInt16LE(at + 30) + archive.readUInt16LE(at + 32);
    if (name.endsWith("/")) continue;
    const start = offset + 30 + archive.readUInt16LE(offset + 26) + archive.readUInt16LE(offset + 28);
    const body = archive.subarray(start, start + size);
    if (method === 0) files.set(name, Buffer.from(body));
    else if (method === 8) files.set(name, inflateRawSync(body));
    else throw new Error(`${name}: unsupported compression ${method}`);
  }
  return files;
}

/** Number of actions (keys, dials, folders) on a profile's pages. @param {string} profile */
function actionCount(profile) {
  const pages = join(profile, "Profiles");
  let count = 0;
  for (const page of existsSync(pages) ? readdirSync(pages) : []) count += (readText(join(pages, page, "manifest.json")).match(/"ActionID"/g) ?? []).length;
  return count;
}

/** The profiles in Stream Deck's ProfilesV3 folder that this plugin installed. @param {string} profilesDir */
function kiroProfiles(profilesDir) {
  return (existsSync(profilesDir) ? readdirSync(profilesDir) : [])
    .filter((d) => d.endsWith(".sdProfile"))
    .flatMap((d) => {
      try {
        /** @type {{ InstalledByPluginUUID?: unknown, Name?: unknown, PreconfiguredName?: unknown }} */
        const manifest = JSON.parse(readFileSync(join(profilesDir, d, "manifest.json"), "utf8"));
        if (manifest.InstalledByPluginUUID !== PLUGIN_UUID) return [];
        return [{ profile: join(profilesDir, d), name: typeof manifest.Name === "string" ? manifest.Name : d, bundled: typeof manifest.PreconfiguredName === "string" ? manifest.PreconfiguredName : "" }];
      } catch {
        return []; // not a readable profile
      }
    });
}

/**
 * What `profiles --replace` swaps: each installed Kiro profile with the current layout it was
 * installed from, unpacked into `work`. A profile whose layout the plugin no longer ships gets `skip`.
 * @param {string} profilesDir Stream Deck's ProfilesV3 folder
 * @param {string} pluginDir the installed plugin (its profiles/*.streamDeckProfile)
 * @param {string} work an empty folder
 */
export function planProfiles(profilesDir, pluginDir, work) {
  return kiroProfiles(profilesDir).map(({ profile, name, bundled }) => {
    const archive = bundled ? join(pluginDir, `${bundled}.streamDeckProfile`) : "";
    if (!archive || !existsSync(archive)) return { profile, name, fresh: "", before: 0, after: 0, skip: `the plugin no longer ships ${bundled || "its layout"}` };
    const unpack = join(work, basename(profile));
    for (const [file, data] of unzip(readFileSync(archive))) {
      const target = resolve(unpack, file);
      if (!target.startsWith(unpack + sep)) throw new Error(`${archive}: unexpected path ${file}`);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, data);
    }
    const top = readdirSync(unpack).find((d) => d.endsWith(".sdProfile"));
    if (!top) throw new Error(`${archive} holds no profile`);
    const fresh = join(unpack, top);
    return { profile, name, fresh, before: actionCount(profile), after: actionCount(fresh), skip: "" };
  });
}

/** Moves a folder, also to another drive (a redirected AppData). @param {string} from @param {string} to */
function move(from, to) {
  try {
    renameSync(from, to);
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code !== "EXDEV") throw error;
    cpSync(from, to, { recursive: true });
    rmSync(from, { recursive: true, force: true });
  }
}

/**
 * Puts the current layout's pages into each planned profile, keeping everything Stream Deck
 * stored about the installed one: its device, name and plugin link. Each profile is copied to
 * `backup` first; its old pages go to `work`. Stops at the first failure.
 * @param {Array<{ profile: string, fresh: string }>} plan
 * @param {string} backup
 * @param {string} work
 */
export function applyProfiles(plan, backup, work) {
  mkdirSync(backup, { recursive: true });
  for (const { profile, fresh } of plan) {
    const id = basename(profile);
    cpSync(profile, join(backup, id), { recursive: true });
    move(join(profile, "Profiles"), join(work, `${id}.old-pages`));
    move(join(fresh, "Profiles"), join(profile, "Profiles"));
    const file = join(profile, "manifest.json");
    const installed = JSON.parse(readFileSync(file, "utf8"));
    installed.Pages = JSON.parse(readFileSync(join(fresh, "manifest.json"), "utf8")).Pages;
    writeAtomic(file, JSON.stringify(installed));
    say(`  updated ${id}`);
  }
}

/** Local time as YYYYMMDD-HHMMSS, for backup folder names. */
function stamp() {
  const d = new Date();
  const two = (/** @type {number} */ n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${two(d.getMonth() + 1)}${two(d.getDate())}-${two(d.getHours())}${two(d.getMinutes())}${two(d.getSeconds())}`;
}

/**
 * Stream Deck never updates a profile it installed, so this updates the installed Kiro profiles
 * in place with the plugin's current layouts: same profile and device, new pages. Stream Deck has
 * to be quit while its files change. Deleting the old profiles instead makes Stream Deck count
 * fewer actions than it saved, call it data loss and offer to restore a backup.
 * Resolves false when the user declined, so nothing else should happen.
 *
 * With `offline`, Stream Deck is already quit (the Windows installer, scripts/win/installer.nsi,
 * as the macOS package's postinstall): update the files only, without quitting, restarting or
 * waiting for the plugin.
 * @param {boolean} yes
 * @param {boolean} [offline]
 */
async function replaceProfiles(yes, offline = false) {
  if (!kiroProfiles(SD_PROFILES).length) {
    say(offline ? "No Kiro profile is installed yet; nothing to update." : "No Kiro profile is installed yet, so there is nothing to replace; installing instead.");
    return true;
  }
  if (offline && streamDeckRunning()) die("Stream Deck is running; nothing changed. Quit it first, or leave out --offline.");
  const shipped = join(PLUGIN_DIR, "profiles");
  if (!existsSync(shipped)) die(`the plugin's profiles are missing (${shipped}): run the installer first`);
  const backup = join(BASE, "backups", `profiles-${stamp()}`);
  mkdirSync(join(BASE, "run"), { recursive: true });
  const work = mkdtempSync(join(BASE, "run", "profiles."));
  try {
    const entries = planProfiles(SD_PROFILES, PLUGIN_DIR, work);
    for (const e of entries) say(e.skip ? `  skip ${e.name}: ${e.skip}` : `  ${e.name}: ${e.before} actions now, ${e.after} in the current layout`);
    const plan = entries.filter((e) => !e.skip);
    if (!plan.length) {
      say("Nothing to replace.");
      return true;
    }
    say("Their keys change to the current layouts; keys you changed by hand in them are replaced too.");
    say(offline ? `Backups go to ${backup}.` : `Backups go to ${backup}. Stream Deck quits and restarts; its keys go blank for a few seconds.`);
    if (plan.some((e) => e.after < e.before)) {
      say("A layout has fewer actions than before, so Stream Deck may say it detected an error restoring");
      say("the last session and offer a backup: choose Cancel (Restore would undo this and more).");
    }
    if (!yes && !(await confirm("Continue?"))) {
      say("Nothing changed.");
      return false;
    }
    const undo = `Undo: quit Stream Deck, then put the folders from ${backup} back into ProfilesV3.`;

    if (offline) {
      try {
        applyProfiles(plan, backup, work);
      } catch (error) {
        die(`updating a profile failed (${/** @type {Error} */ (error).message}); the untouched copies are in ${backup}`);
      }
      say(`Done. ${undo}`);
      return true;
    }

    const before = (await health())?.pid;
    if (!(await quitStreamDeck())) die("Stream Deck did not quit; nothing changed.");
    try {
      applyProfiles(plan, backup, work);
    } catch (error) {
      startStreamDeck();
      die(`updating a profile failed (${/** @type {Error} */ (error).message}); the untouched copies are in ${backup}`);
    }
    startStreamDeck();
    let back = false;
    for (let i = 0; i < 60 && !back; i++) {
      const pid = (await health())?.pid;
      back = pid !== undefined && pid !== before;
      if (!back) await sleep(1000);
    }
    if (!back) die("the plugin did not come back after the restart; run ki-deck profiles once Stream Deck is up.");
    say(`Done. ${undo}`);
    return true;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/** @param {string[]} args */
async function cmdProfiles(args) {
  let replace = false;
  let yes = false;
  let offline = false;
  for (const a of args) {
    if (a === "--replace") replace = true;
    else if (a === "--yes" || a === "-y") yes = true;
    else if (a === "--offline") offline = true; // Stream Deck is quit: only update the files (the installers)
    else die("usage: ki-deck profiles [--replace [--offline]] [--yes]");
  }
  if (offline) {
    if (!replace) die("--offline only works with --replace");
    await replaceProfiles(yes, true);
    return 0;
  }
  if (replace && !(await replaceProfiles(yes))) return 0;
  await requireBridge();
  // Stream Deck drops a deep link that arrives before the plugin has connected to it.
  for (let i = 0; i < 30; i++) {
    const h = await health();
    if (!h || h.streamDeck !== false) break;
    await new Promise((r) => setTimeout(r, 1000));
  }
  open(`streamdeck://plugins/message/${PLUGIN_UUID}/profiles`);
  say("Stream Deck switches each connected device to its Kiro profile.");
  say("The first time, it asks whether to install the profile: confirm in the Stream Deck app,");
  say("and the device switches to it a few seconds later.");
  return 0;
}

function cmdTest() {
  requireInstall();
  say("Sending a synthetic 'shell: echo ki-deck self-test' through the gate...");
  if (!gated().includes("shell") && !existsSync(join(BASE, "lockdown"))) say("(shell is not gated, so the gate should pass straight through)");
  else say("(watch your Stream Deck and answer the request)");
  const event = { hook_event_name: "PreToolUse", session_id: "ki-deck-selftest", cwd: WIN ? process.env.TEMP ?? "C:\\" : "/tmp", tool_name: "shell", tool_input: { command: "echo ki-deck self-test" } };
  const result = spawnSync(KD_HOOK, ["gate", "shell"], { input: JSON.stringify(event), encoding: "utf8", windowsHide: true });
  const out = `${result.stdout ?? ""}${result.stderr ?? ""}`.trim();
  if (result.status === 0) say(out ? `Result: handed back to Kiro's own prompt -> ${out}` : "Result: allowed (exit 0)");
  else if (result.status === 2) say(`Result: denied (exit 2) -> ${out}`);
  else {
    say(`Result: unexpected exit ${result.status} -> ${out}`);
    return 1;
  }
  return 0;
}

function cmdConfig() {
  const file = join(BASE, "config.json");
  if (!existsSync(file)) die("no config yet. Run the installer first.");
  // In Kiro: Kiro.exe on Windows, the `kiro` command on macOS; else a text editor.
  const kiro = WIN ? kiroExe() : MAC ? kiroCommand() : undefined;
  if (kiro) spawn(kiro, [file], { detached: true, stdio: "ignore", env: appEnv() }).unref();
  else if (WIN) spawn(join(SYSTEM, "notepad.exe"), [file], { detached: true, stdio: "ignore" }).unref();
  else open(file, ["-t"]);
  return 0;
}

/** Removes `path`, saying so when it cannot (a kd-hook still running on Windows). @param {string} path */
function remove(path) {
  try {
    rmSync(path, { recursive: true, force: true });
  } catch (error) {
    say(`  could not remove ${path} (${/** @type {NodeJS.ErrnoException} */ (error).code}); remove it once nothing uses it`);
  }
}

/** Windows: takes the ki-deck folder off the user's PATH again. */
function removeFromUserPath() {
  const reg = join(SYSTEM, "System32", "reg.exe");
  const m = /^\s+Path\s+(REG_\w+)\s+(.*)$/im.exec(quiet(reg, ["query", "HKCU\\Environment", "/v", "Path"]));
  if (!m) return;
  const bin = win32.resolve(BASE, "bin").toLowerCase();
  const entries = (m[2] ?? "").trim().split(";");
  const kept = entries.filter((e) => !e.trim() || win32.resolve(e.trim().replace(/%USERPROFILE%/gi, HOME)).toLowerCase() !== bin);
  if (kept.length === entries.length) return;
  quiet(reg, ["add", "HKCU\\Environment", "/v", "Path", "/t", m[1] ?? "REG_EXPAND_SZ", "/d", kept.join(";"), "/f"]);
  say(`  took ${join(BASE, "bin")} off your user PATH`);
}

/** POSIX: removes the links to this command that the installer put on the PATH (and only those). */
function removeCommandLinks() {
  const target = join(BASE, "bin", "ki-deck");
  for (const dir of LINK_DIRS) {
    const link = join(dir, "ki-deck");
    try {
      if (lstatSync(link).isSymbolicLink() && readlinkSync(link) === target) unlinkSync(link);
    } catch {
      // not there, or not ours to remove
    }
  }
}

/** The Windows installer's entry in Settings > Apps (scripts/win/installer.nsi knows the key too). */
const INSTALLER_KEY = `HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${PLUGIN_UUID}`;
const INSTALLER_EXE = "Uninstall ki-deck.exe";

/** Windows: where the Windows installer put the plugin and its uninstaller, if it ran. */
function installerEntry() {
  if (!WIN) return undefined;
  const out = quiet(join(SYSTEM, "System32", "reg.exe"), ["query", INSTALLER_KEY]);
  if (!out) return undefined;
  const value = (/** @type {string} */ name) => new RegExp(`^\\s+${name}\\s+REG_\\w+\\s+(.*)$`, "im").exec(out)?.[1]?.trim() ?? "";
  return { location: value("InstallLocation"), uninstaller: value("UninstallString").replace(/^"|"$/g, "") };
}

/** macOS: the installer package (make pkg) left its receipt, which names the plugin folder as its own. */
const hasPkgReceipt = () => MAC && spawnSync("pkgutil", ["--volume", HOME, "--pkg-info", PLUGIN_UUID], { stdio: "ignore" }).status === 0;

/** macOS: the package's uninstaller app, recognized by its bundle identifier; only that one is ever removed. */
function uninstallerIsOurs() {
  try {
    if (!MAC || lstatSync(UNINSTALLER_APP).isSymbolicLink()) return false;
  } catch {
    return false;
  }
  return quiet("plutil", ["-extract", "CFBundleIdentifier", "raw", "-o", "-", join(UNINSTALLER_APP, "Contents", "Info.plist")]) === `${PLUGIN_UUID}.uninstaller`;
}

/**
 * Removes the plugin folder an installer (the Windows one, or the macOS package) put into Stream
 * Deck. Stream Deck must not run it meanwhile: quit it (as the installers do; on macOS ended
 * after 20 s) and start it again afterwards if it was running.
 */
async function removeInstalledPlugin() {
  const wasRunning = streamDeckRunning();
  if (wasRunning && !(await quitStreamDeck()) && !(MAC && (await terminateStreamDeck()))) {
    say(`Stream Deck did not quit, so the plugin stays in ${PLUGIN_DIR}; remove it in Stream Deck, Preferences, Plugins.`);
    return;
  }
  remove(PLUGIN_DIR);
  if (!existsSync(PLUGIN_DIR)) say("Removed the Stream Deck plugin. Kiro keys on your profiles stay until you delete them.");
  if (wasRunning) startStreamDeck();
}

/** Windows: forgets the installer's entry and removes its uninstaller (also when this runs from it). @param {{ uninstaller: string }} entry */
function removeInstallerEntry(entry) {
  quiet(join(SYSTEM, "System32", "reg.exe"), ["delete", INSTALLER_KEY, "/f"]);
  // The uninstaller runs from a copy in %TEMP%, so its own file can go. Only that file, by name.
  if (basename(entry.uninstaller).toLowerCase() === INSTALLER_EXE.toLowerCase()) {
    remove(entry.uninstaller);
    try {
      rmdirSync(dirname(entry.uninstaller)); // only when it is empty now
    } catch {
      // something else lives there
    }
  }
  say("Removed the Windows installer's entry in Settings > Apps.");
}

/** @param {string[]} args */
async function cmdUninstall(args) {
  const purge = args.includes("--purge");
  const yes = args.includes("--yes") || args.includes("-y");
  for (const a of args) if (!["--purge", "--yes", "-y"].includes(a)) die(`unknown option: ${a}`);
  if (!/[\\/]\.?ki-deck$/.test(BASE)) die(`refusing to remove unexpected path: ${BASE}`);
  let linked = false;
  try {
    linked = lstatSync(PLUGIN_DIR).isSymbolicLink(); // a junction on Windows counts too
  } catch {
    // not there
  }
  // A plugin folder the Windows installer put there: its entry names it, so it is ours to remove.
  // One from a double-clicked .streamDeckPlugin belongs to Stream Deck.
  const entry = installerEntry();
  const fromInstaller = !!entry && !linked && existsSync(PLUGIN_DIR) && win32.resolve(entry.location).toLowerCase() === win32.resolve(PLUGIN_DIR).toLowerCase();
  const fromPkg = !linked && existsSync(PLUGIN_DIR) && hasPkgReceipt();
  const uninstaller = uninstallerIsOurs();
  const companion = existsSync(KIRO_EXTENSIONS) && readdirSync(KIRO_EXTENSIONS).some((d) => d.startsWith(`${COMPANION_ID}-`));
  const vscodeCompanion = companionIn(VSCODE_EXTENSIONS) !== "";
  const claude = claudePluginIsOurs();
  const copilot = copilotHooksAreOurs();
  say("This removes:");
  say(`  ${HOOK_FILE}`);
  if (claude) say(`  ${CLAUDE_PLUGIN_DIR} (ki-deck's Claude Code plugin)`);
  if (copilot) say(`  ${COPILOT_HOOK_FILE} (ki-deck's Copilot hooks)`);
  say(`  ${join(BASE, "bin")}, ${join(BASE, "run")}, gate and lockdown state`);
  if (purge) say(`  ${BASE} (config, event ledger, backups)`);
  if (linked) say("  the linked Stream Deck plugin");
  if (fromInstaller) say("  the Stream Deck plugin from the Windows installer (Stream Deck quits and starts again)");
  if (fromPkg) say("  the Stream Deck plugin from the installer package (Stream Deck quits and starts again)");
  if (entry) say("  the Windows installer's entry in Settings > Apps, and its uninstaller");
  if (uninstaller) say(`  ${UNINSTALLER_APP}`);
  if (companion) say("  the Kiro companion extension");
  if (vscodeCompanion) say("  the companion extension in VS Code");
  if (!yes && !(await confirm("Continue?"))) {
    say("Nothing changed.");
    return 0;
  }
  rmSync(HOOK_FILE, { force: true });
  if (claude) remove(CLAUDE_PLUGIN_DIR);
  if (copilot) rmSync(COPILOT_HOOK_FILE, { force: true });
  if (linked) {
    unlinkSync(PLUGIN_DIR);
    say("Plugin unlinked. Quit and reopen Stream Deck to unload it.");
  } else if (fromInstaller || fromPkg) {
    await removeInstalledPlugin();
  } else if (existsSync(PLUGIN_DIR)) {
    // Keep the plugin from offering the setup again at every start (src/bridge/setup.ts).
    const packaged = join(PLUGIN_DIR, "setup", "PACKAGED");
    if (existsSync(packaged)) writeFileSync(join(PLUGIN_DIR, "setup", ".declined"), readText(packaged));
    say("The plugin was installed from a package: remove it in Stream Deck, Preferences, Plugins.");
  }
  // The macOS package installs for this user and leaves a receipt in ~/Library/Receipts: forget
  // it, so the Mac no longer lists the package as installed.
  if (hasPkgReceipt() && spawnSync("pkgutil", ["--volume", HOME, "--forget", PLUGIN_UUID], { stdio: "ignore" }).status === 0) say("Forgot the installer package's receipt.");
  if (companion) {
    if (kiroCli(["--uninstall-extension", COMPANION_ID])) say("Companion extension removed. Reload open Kiro windows to drop it.");
    else say(`Remove the companion extension in Kiro's Extensions view (${COMPANION_ID}).`);
  }
  if (vscodeCompanion) {
    if (codeCli(["--uninstall-extension", COMPANION_ID])) say("Companion extension removed from VS Code. Reload open VS Code windows to drop it.");
    else say(`Remove the companion extension in VS Code's Extensions view (${COMPANION_ID}).`);
  }
  if (WIN) removeFromUserPath();
  if (entry) removeInstallerEntry(entry);
  // Last of the files the package installed. When this runs from that app, Node has already read
  // this file, so removing the app does not stop it.
  if (uninstaller) {
    remove(UNINSTALLER_APP);
    say(`Removed ${UNINSTALLER_APP}.`);
  }
  if (!WIN) removeCommandLinks();
  if (purge) remove(BASE);
  else {
    for (const p of ["bin", "run", "gated", "lockdown", "VERSION"]) remove(join(BASE, p));
    say(`Kept ${join(BASE, "config.json")}, data and backups. Use --purge to delete them.`);
  }
  say("Uninstalled. Running Kiro, Claude Code and Copilot sessions keep the old hooks until they end; new sessions start clean.");
  return 0;
}

/** @param {string[]} args */
async function cmdDeck(args) {
  const sub = args.shift() ?? "help";
  if (["help", "-h", "--help"].includes(sub)) {
    say(DECK_USAGE);
    return 0;
  }
  await requireBridge();
  /** @type {Record<string, string | boolean>} */
  const o = {};
  let cwd = process.cwd();
  while (args.length) {
    const a = args[0];
    const value = () => {
      if (args.length < 2) die(`${a} needs a value`);
      args.shift();
      return /** @type {string} */ (args.shift());
    };
    if (a === "--session") o.session = value();
    else if (a === "--cwd") cwd = value();
    else if (a === "--model") o.model = value();
    else if (a === "--effort") o.effort = value();
    else if (a === "--autopilot" || a === "--supervised") {
      o.autopilot = a === "--autopilot";
      args.shift();
    } else if (a === "--") {
      args.shift();
      break;
    } else break;
  }
  let text = args.join(" ");
  if (text === "-") text = readFileSync(0, "utf8").replace(/\n+$/, ""); // as a shell's $(cat) reads it
  const session = typeof o.session === "string" ? { session: o.session } : {};
  switch (sub) {
    case "start": {
      if (!existsSync(cwd) || !statSync(cwd).isDirectory()) die(`not a folder: ${cwd}`);
      return post("/v1/deck/start", { ...o, cwd: realpathSync(cwd), ...(text ? { prompt: text } : {}) });
    }
    case "say":
      if (!text) die("usage: ki-deck deck say [--session ID] text");
      return post("/v1/deck/say", { ...session, text });
    case "stop":
    case "open":
    case "close":
    case "list":
    case "models":
      return post(`/v1/deck/${sub}`, session);
    case "model":
    case "effort":
      if (args.length !== 1) die(`usage: ki-deck deck ${sub} [--session ID] <value>`);
      return post("/v1/deck/set", { ...session, setting: sub === "effort" ? "effortLevel" : "model", value: args[0] });
    case "autopilot":
      if (args[0] !== "on" && args[0] !== "off") die("usage: ki-deck deck autopilot [--session ID] on|off");
      return post("/v1/deck/set", { ...session, setting: "autopilot", value: args[0] });
    case "set":
      if (args.length !== 2) die("usage: ki-deck deck set [--session ID] <setting> <value>");
      return post("/v1/deck/set", { ...session, setting: args[0], value: args[1] });
    default:
      process.stderr.write(`${DECK_USAGE}\n`);
      return 1;
  }
}

// ---- Debug report ----------------------------------------------------------------------------

/** The last `n` lines of a text file, "" when it cannot be read. @param {string} path @param {number} n */
function tail(path, n) {
  const lines = readText(path).replace(/\r\n/g, "\n").trimEnd().split("\n");
  return lines.slice(-n).join("\n");
}

/** Files in `dir` whose names match, newest first. @param {string} dir @param {RegExp} pattern */
function newestFiles(dir, pattern) {
  try {
    return readdirSync(dir)
      .filter((n) => pattern.test(n))
      .map((n) => ({ path: join(dir, n), mtime: statSync(join(dir, n)).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime)
      .map((f) => f.path);
  } catch {
    return [];
  }
}

/** Lines of a JSON or JSONC settings file that mention `pattern`, as written. @param {string} path @param {RegExp} pattern */
function settingsLines(path, pattern) {
  if (!existsSync(path)) return `${path}: none`;
  const lines = readText(path).split(/\r?\n/).filter((l) => pattern.test(l));
  return `${path}:\n${lines.length ? lines.map((l) => `  ${l.trim()}`).join("\n") : "  (no matching settings)"}`;
}

/**
 * config.json without what belongs to its owner alone: the push target keeps only its provider
 * and server. @param {string} text
 */
export function redactConfig(text) {
  try {
    const config = JSON.parse(text);
    const push = config?.notifications?.push;
    if (push && typeof push === "object") {
      let host = "";
      try {
        host = new URL(String(push.url)).host;
      } catch {
        // no url: Pushover
      }
      config.notifications.push = { provider: push.provider, ...(host ? { host } : {}), credentials: "<removed>" };
    }
    return JSON.stringify(config, null, 2);
  } catch {
    return "(not valid JSON)";
  }
}

/**
 * The whole report, last: the home folder as ~, and the value of any field that names a token,
 * key or password removed, wherever a log or settings file may have one.
 * @param {string} text @param {string} home
 */
export function redactReport(text, home) {
  let out = text;
  if (home.length > 3) {
    const variants = [...new Set([home, home.replace(/\\/g, "/"), home.replace(/\\/g, "\\\\")])];
    for (const v of variants) out = out.replace(new RegExp(v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), WIN ? "gi" : "g"), "~");
  }
  return out
    .replace(/\b(Bearer|Basic|token)\s+[A-Za-z0-9._~+/=-]{8,}/g, "$1 <removed>")
    .replace(/\b(gh[opsur]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-ant-[A-Za-z0-9_-]{20,}|tk_[A-Za-z0-9]{20,})/g, "<removed>")
    .replace(/("?(?:token|password|secret|api[_-]?key|authorization|access[_-]?token|user[_-]?key)"?\s*[:=]\s*"?)(?!<removed>)[^"\s,}]+/gi, "$1<removed>");
}

/** Lines that may quote what a user typed or a tool got; left out of everything the report copies from other programs' logs. */
const MAY_QUOTE_INPUT = /"prompt"|tool_?input|toolArgs|"input"|"arguments"/i;

/** Debug reports kept in ~/.ki-deck/reports: each run removes the older ones. */
export const DEBUG_REPORTS_KEPT = 5;

/**
 * Removes the files in `dir` that match `pattern`, but the newest `keep` (their names carry their
 * time, so they sort by it), as the bridge does with its own (src/bridge/retention.ts).
 * @param {string} dir @param {RegExp} pattern @param {number} keep
 */
export function keepNewestFiles(dir, pattern, keep) {
  const names = (existsSync(dir) ? readdirSync(dir) : []).filter((n) => pattern.test(n)).sort();
  for (const name of names.slice(0, Math.max(0, names.length - keep))) rmSync(join(dir, name), { force: true });
}

/** @param {unknown} v @returns {Record<string, unknown> | undefined} */
const recordOf = (v) => (typeof v === "object" && v !== null && !Array.isArray(v) ? /** @type {Record<string, unknown>} */ (v) : undefined);

/**
 * A companion trace line as the report may copy it: the companion's own events, by IDs, kinds,
 * statuses and folders (src/companion/trace.ts). Companions up to 0.11.0 also traced every hub
 * message (chats and diffs) and each ask's command, files and text: none of that is kept.
 * Undefined for a line to leave out.
 * @param {unknown} entry
 * @returns {Record<string, unknown> | undefined}
 */
export function safeCompanionEntry(entry) {
  const e = recordOf(entry);
  if (!e) return undefined;
  /** Scalar fields of `o` named in `keys`. @param {unknown} o @param {string[]} keys */
  const pick = (o, ...keys) =>
    Object.fromEntries(keys.map((k) => [k, recordOf(o)?.[k]]).filter(([, v]) => typeof v === "number" || typeof v === "boolean" || (typeof v === "string" && v.length <= 300)));
  /** @param {unknown} v */
  const strings = (v) => (Array.isArray(v) ? v.filter((s) => typeof s === "string").map((s) => s.slice(0, 300)) : []);
  /** @param {unknown} v */
  const list = (v) => (Array.isArray(v) ? v : []);
  const base = pick(e, "ts", "event");
  switch (e.event) {
    case "started":
      return { ...base, ...pick(e, "version", "pid", "trusted") };
    case "refused":
    case "closed":
      return { ...base, ...pick(e, "reason") };
    case "trusted-late":
      return base;
    case "endpoints":
      return { ...base, folders: strings(e.folders), endpoints: list(e.endpoints).map((x) => ({ ...pick(x, "windowId", "port"), folders: strings(recordOf(x)?.folders) })), ...pick(e, "picked") };
    case "initialized":
      return { ...base, ...pick(e, "windowId", "port") };
    case "ask": {
      const ask = recordOf(e.ask) ?? e; // up to 0.11.0 the whole ask, nested
      const options = list(ask.options).map((o) => (typeof o === "string" ? o : recordOf(o)?.kind)).filter((k) => typeof k === "string");
      return { ...base, ...pick(ask, "toolCallId", "sessionId", "consentRound", "toolId", "capability"), options };
    }
    case "resolved":
      return { ...base, ...pick(recordOf(e.resolved) ?? e, "toolCallId", "sessionId", "consentRound") };
    case "answered": {
      const decision = typeof e.decision === "string" ? e.decision : recordOf(e.decision)?.kind;
      return { ...base, ...pick(e, "toolCallId"), ...(typeof decision === "string" ? { decision } : {}) };
    }
    case "sessions":
      return { ...base, changed: list(e.changed).map((c) => pick(c, "sessionId", "status")) };
    default:
      return undefined; // "message" (a hub message), or an event this version does not know
  }
}

/**
 * The last `n` lines of a companion trace that the report may copy (safeCompanionEntry), and how
 * many it left out.
 * @param {string} text @param {number} n
 */
export function companionTraceLines(text, n) {
  /** @type {string[]} */
  const kept = [];
  let dropped = 0;
  for (const line of text.split(/\r?\n/)) {
    if (!line) continue;
    let entry;
    try {
      entry = safeCompanionEntry(JSON.parse(line));
    } catch {
      entry = undefined; // a line cut off
    }
    if (entry) kept.push(JSON.stringify(entry));
    else dropped++;
  }
  return { lines: kept.slice(-n), dropped };
}

/** Up to `bytes` from the end of a file, without the line cut off at its start. @param {string} path @param {number} bytes */
function textTail(path, bytes) {
  try {
    const size = statSync(path).size;
    const start = Math.max(0, size - bytes);
    const buffer = Buffer.alloc(size - start);
    const fd = openSync(path, "r");
    try {
      readSync(fd, buffer, 0, buffer.length, start);
    } finally {
      closeSync(fd);
    }
    const text = buffer.toString("utf8");
    return start > 0 ? text.slice(text.indexOf("\n") + 1) : text;
  } catch {
    return "";
  }
}

/**
 * Times of program starts: the first, and min, median and max of the rest.
 * @param {number[]} ms
 */
export function startTimes(ms) {
  if (!ms.length) return "no run";
  const [first, ...rest] = ms.map((m) => Math.round(m));
  const sorted = [...rest].sort((a, b) => a - b);
  return rest.length ? `first ${first} ms, then min ${sorted[0]}, median ${median(sorted)}, max ${sorted[sorted.length - 1]} ms (${rest.length} runs)` : `${first} ms`;
}

/**
 * How long this computer takes to start kd-hook, and a program of the system's own: a new
 * process each time, waited for, as an agent starts a hook. A security tool that checks kd-hook
 * at each start shows as the gap between the two lines, one that checks a new program once as a
 * slow first run.
 */
function processStarts() {
  const runs = 11;
  /** @param {string} cmd @param {string[]} args */
  const time = (cmd, args) => {
    /** @type {number[]} */
    const ms = [];
    for (let i = 0; i < runs; i++) {
      const begin = process.hrtime.bigint();
      const r = spawnSync(cmd, args, { stdio: "ignore", windowsHide: true, timeout: 15_000 });
      if (r.error) return `does not start: ${r.error.message}`;
      ms.push(Number(process.hrtime.bigint() - begin) / 1e6);
    }
    return startTimes(ms);
  };
  const system = WIN ? { label: "cmd.exe /d /c exit", cmd: join(SYSTEM, "System32", "cmd.exe"), args: ["/d", "/c", "exit"] } : { label: "/usr/bin/true", cmd: "/usr/bin/true", args: [] };
  return [
    `kd-hook version     ${existsSync(KD_HOOK) ? time(KD_HOOK, ["version"]) : "missing"}`,
    `${system.label.padEnd(20)}${time(system.cmd, system.args)}`,
  ].join("\n");
}

/** Copilot's hook types, by the events of ki-deck's hook file that kd-hook's trace names. */
const COPILOT_HOOK_EVENTS = /** @type {Record<string, string>} */ ({
  sessionStart: "SessionStart",
  userPromptSubmitted: "UserPromptSubmit",
  preToolUse: "PreToolUse",
  postToolUse: "PostToolUse",
  postToolUseFailure: "PostToolUseFailure",
  agentStop: "Stop",
  sessionEnd: "SessionEnd",
  preCompact: "PreCompact",
});

/**
 * @typedef {{ end: number, agent: string, event: string, session: string, total: number, launch?: number, steps: Array<[string, number]> }} TraceLine
 * `end`: when kd-hook was done; `total`: its time from its first line; `launch`: from the
 * process's creation to that line (kd-hook 0.16.0 and later, Windows and macOS); the steps in order.
 */

/**
 * The lines of kd-hook's trace (hooks/kd-hook/trace.go) that carry kd-hook's time.
 * @param {string} text
 * @returns {TraceLine[]}
 */
export function parseTrace(text) {
  /** @type {TraceLine[]} */
  const lines = [];
  for (const line of text.split(/\r?\n/)) {
    // time agent surface mode... event session= tool= harness=name(pid) -> outcome 12ms step=3ms...
    const m = /^(\S+) (\S+) \S+ \S+ .*?(\S+) session=(\S+) tool=\S+ harness=.*?\(-?\d+\) -> .*? (\d+)ms((?: [a-z]+=\d+ms)*)$/.exec(line);
    const end = m ? Date.parse(m[1] ?? "") : NaN;
    if (!m || Number.isNaN(end)) continue;
    /** @type {Array<[string, number]>} */
    const steps = [...(m[6] ?? "").matchAll(/ ([a-z]+)=(\d+)ms/g)].map((s) => [s[1] ?? "", Number(s[2])]);
    const launch = steps.find(([name]) => name === "launch")?.[1];
    lines.push({
      end,
      agent: m[2] ?? "",
      event: m[3] ?? "",
      session: m[4] ?? "",
      total: Number(m[5]),
      ...(launch !== undefined ? { launch } : {}),
      steps: steps.filter(([name]) => name !== "launch"),
    });
  }
  return lines;
}

/** The median of some numbers (the mean of the middle two for an even count). @param {number[]} sorted ascending */
function median(sorted) {
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? (sorted[mid] ?? 0) : Math.round(((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2);
}

/**
 * One hook run as Copilot recorded it, lined up with kd-hook's trace line for it: the time
 * before kd-hook's first line (split at the process's creation when the trace knows it), kd-hook's
 * own time and steps, and the time after it until Copilot noted the end.
 * @param {{ type: string, start: number, end: number, ok: boolean }} run
 * @param {TraceLine[]} trace this session's Copilot lines
 * @param {Set<TraceLine>} used lines already given to an earlier run
 */
function explainRun(run, trace, used) {
  const head = `${new Date(run.start).toISOString().slice(11, 23)} ${run.type.padEnd(21)} ${run.ok ? "ok  " : "FAIL"} ${String(run.end - run.start).padStart(5)}`;
  const event = COPILOT_HOOK_EVENTS[run.type];
  if (!event) return `${head}   not one of ki-deck's hooks`;
  // Both clocks tick (up to 16 ms on Windows); a run Copilot gave up on may start kd-hook later still.
  const slack = 20;
  const latest = run.ok ? run.end + slack : run.end + 60_000;
  const line = trace.find((l) => !used.has(l) && l.event === event && l.end - l.total >= run.start - slack && l.end - l.total <= latest);
  if (!line) return `${head}   no kd-hook trace line for it`;
  used.add(line);
  const kdStart = line.end - line.total;
  const before = Math.max(0, kdStart - run.start);
  const split = line.launch !== undefined ? ` (until created ${Math.max(0, before - line.launch)}, launch ${line.launch})` : "";
  const steps = line.steps.length ? ` (${line.steps.map(([name, ms]) => `${name} ${ms}`).join(", ")})` : "";
  const after = run.end - line.end;
  const tail = after >= 0 ? ` + after ${after}` : `; Copilot stopped waiting ${-after} before kd-hook ended`;
  return `${head} = before ${before}${split} + kd-hook ${line.total}${steps}${tail}`;
}

/**
 * What the Copilot runtime recorded of its hooks, from its newest sessions' events.jsonl: per
 * hook type how often it ran, failed and took, and the warnings that name hooks. Only names,
 * counts, times and error messages; never a hook's input or output (prompts, tool calls).
 * No hook at all in a session that had turns means ki-deck's hooks were not loaded for it.
 * For the newest two sessions, their last hook runs one by one, lined up with kd-hook's trace
 * (`trace`: its text), so a slow hook shows whether the time went before kd-hook ran, in it, or after.
 * @param {string} copilotHome
 * @param {string} [trace]
 */
export function copilotHookRecord(copilotHome, trace = "") {
  const root = join(copilotHome, "session-state");
  const dirs = newestFiles(root, /^[0-9a-f-]{36}$/);
  if (!dirs.length) return `${root}: ${existsSync(root) ? "no sessions" : "missing (no Copilot runtime session on this computer yet)"}`;
  const out = [`${root}: ${dirs.length} session(s), the newest 5:`];
  const traced = parseTrace(trace).filter((l) => l.agent === "copilot");
  let listed = 0; // sessions whose runs are listed one by one
  for (const dir of dirs.slice(0, 5)) {
    const file = join(dir, "events.jsonl");
    if (!existsSync(file)) {
      out.push(`  ${basename(dir)}  ${new Date(statSync(dir).mtimeMs).toISOString()}  no events (opened, nothing sent)`);
      continue;
    }
    /** @type {Map<string, { type: string, start: number }>} */
    const started = new Map();
    /** @type {Array<{ type: string, start: number, end: number, ok: boolean }>} */
    const runs = [];
    /** @type {Record<string, { runs: number, failed: number, ms: number[], errors: Set<string> }>} */
    const byType = {};
    /** @type {string[]} */
    const warnings = [];
    let events = 0;
    let turns = 0;
    let first = "";
    let last = "";
    for (const line of readText(file).split("\n")) {
      if (!line) continue;
      events++;
      // Only the events read below are parsed: the others hold the conversation.
      let type = /^\{"type":"([^"]+)"/.exec(line)?.[1];
      try {
        type ??= JSON.parse(line).type;
      } catch {
        // a cut line
      }
      if (!type || !/^(hook\.start|hook\.end|session\.warning|session\.error|user\.message|session\.start)$/.test(type)) continue;
      try {
        const e = JSON.parse(line);
        first ||= e.timestamp ?? "";
        last = e.timestamp ?? last;
        const d = e.data ?? {};
        if (type === "user.message") turns++;
        else if (type === "hook.start") started.set(d.hookInvocationId, { type: String(d.hookType), start: Date.parse(e.timestamp) });
        else if (type === "hook.end") {
          const t = (byType[d.hookType] ??= { runs: 0, failed: 0, ms: [], errors: new Set() });
          t.runs++;
          const since = started.get(d.hookInvocationId);
          const end = Date.parse(e.timestamp);
          if (since !== undefined && !Number.isNaN(since.start) && !Number.isNaN(end)) {
            t.ms.push(end - since.start);
            runs.push({ type: since.type, start: since.start, end, ok: Boolean(d.success) });
          }
          if (!d.success) {
            t.failed++;
            if (t.errors.size < 2 && d.error?.message) t.errors.add(String(d.error.message).replace(/\s+/g, " ").slice(0, 200));
          }
        } else if ((type === "session.warning" || type === "session.error") && /hook/i.test(String(d.message)) && warnings.length < 5) {
          warnings.push(`    ${type.slice(8)}: ${String(d.message).replace(/\s+/g, " ").slice(0, 300)}`);
        }
      } catch {
        // a cut line
      }
    }
    out.push(`  ${basename(dir)}  ${first || "?"} .. ${last || "?"}  ${events} events, ${turns} prompt(s)`);
    const types = Object.entries(byType);
    if (!types.length) out.push(turns ? "    no hook ran: ki-deck's hooks were not loaded for this session" : "    no hook ran");
    for (const [type, t] of types) {
      const ms = [...t.ms].sort((a, b) => a - b);
      const times = ms.length ? `, min ${ms[0]} ms, median ${median(ms)} ms, max ${ms[ms.length - 1]} ms` : "";
      out.push(`    ${type}: ${t.runs} run(s), ${t.failed} failed${times}${[...t.errors].map((m) => `\n      error: ${m}`).join("")}`);
    }
    out.push(...warnings);
    if (runs.length && listed < 2) {
      listed++;
      const session = basename(dir);
      const lines = traced.filter((l) => l.session === session);
      /** @type {Set<TraceLine>} */
      const used = new Set();
      runs.sort((a, b) => a.start - b.start);
      out.push(`    the last ${Math.min(runs.length, 20)} runs (UTC, ms):`);
      // Lined up in order, so each run gets the earliest trace line that fits; then the last 20.
      const explained = runs.map((run) => explainRun(run, lines, used));
      out.push(...explained.slice(-20).map((l) => `      ${l}`));
    }
  }
  if (listed) {
    out.push(
      "  before: from Copilot's hook.start to kd-hook's first line; until created: the part before the",
      "  process existed (Copilot starting it, and a check of the program before it runs), launch: from",
      "  then to kd-hook's first line (loading, checks of the new process). kd-hook: its own time and",
      "  steps (trace.go). after: from kd-hook's end to Copilot's hook.end.",
    );
  }
  return out.join("\n");
}

/**
 * VS Code's own log lines about hooks and harnesses, from its newest log folders that hold a
 * window: the agent host's (the Copilot harness: sessions it opened, hook files it could not
 * load) and the Copilot extension's (the Local harness runs hooks through its [HookExecutor]).
 */
function vscodeHookLog() {
  const root = WIN ? join(ROAMING, "Code", "logs") : join(HOME, "Library", "Application Support", "Code", "logs");
  const dirs = newestFiles(root, /^\d{8}T\d{6}$/)
    .filter((d) => existsSync(join(d, "agenthost.log")) || existsSync(join(d, "window1")))
    .slice(0, 2);
  if (!dirs.length) return `${root}: no logs of a VS Code window`;
  const out = [];
  for (const dir of dirs) {
    const windows = newestFiles(dir, /^window\d+$/);
    const files = [join(dir, "agenthost.log"), ...windows.flatMap((w) => newestFiles(join(w, "exthost", "GitHub.copilot-chat"), /\.log$/))];
    for (const file of files.filter((f) => existsSync(f))) {
      const lines = readText(file)
        .split(/\r?\n/)
        .filter((l) => /hook|harness|Session opened/i.test(l) && !MAY_QUOTE_INPUT.test(l))
        .map((l) => l.slice(0, 300));
      out.push(`--- ${file.slice(root.length + 1)}\n${lines.slice(-60).join("\n") || "(no lines about hooks or harnesses)"}`);
    }
  }
  return out.join("\n");
}

/**
 * Policies an organization set that decide which chat harness VS Code uses or which hooks may
 * run: VS Code's (registry on Windows, managed preferences on macOS) and the Copilot runtime's
 * policy folder.
 */
function managedPolicies() {
  const out = [];
  if (WIN) {
    const reg = join(SYSTEM, "System32", "reg.exe");
    for (const key of ["HKLM\\SOFTWARE\\Policies\\Microsoft\\VSCode", "HKCU\\SOFTWARE\\Policies\\Microsoft\\VSCode"]) {
      const values = quiet(reg, ["query", key, "/s"]).split(/\r?\n/).filter((l) => /REG_/.test(l));
      out.push(`${key}: ${values.length ? `\n${values.map((l) => `  ${l.trim()}`).join("\n")}` : "none"}`);
    }
  } else if (MAC) {
    const plist = "/Library/Managed Preferences/com.microsoft.VSCode.plist";
    out.push(`${plist}: ${existsSync(plist) ? `\n${quiet("defaults", ["read", plist.replace(/\.plist$/, "")])}` : "none"}`);
  }
  if (WIN) {
    const copilotPolicies = join(process.env.ProgramData || "C:\\ProgramData", "GitHub", "Copilot", "policy.d");
    out.push(`${copilotPolicies}: ${existsSync(copilotPolicies) ? readdirSync(copilotPolicies).join(", ") || "(empty)" : "none"}`);
  }
  return out.join("\n");
}

/** The version of VS Code that is installed, "" when none is found. */
function vscodeVersion() {
  if (MAC) return VSCODE_APPS.map(appVersion).find(Boolean) ?? "";
  if (!WIN) return "";
  for (const dir of VSCODE_DIRS) {
    // The user installer keeps each build in a folder named after its commit.
    const builds = newestFiles(dir, /^[0-9a-f]{10}$/).map((b) => join(b, "resources", "app", "package.json"));
    for (const file of [...builds, join(dir, "resources", "app", "package.json")]) {
      try {
        return JSON.parse(readFileSync(file, "utf8")).version;
      } catch {
        // the next one
      }
    }
  }
  return "";
}

/**
 * `ki-deck debug-report`: one text file with what it takes to tell why a session does not show
 * up on the deck, or a setup failed, on someone else's computer: doctor's checks, the bridge's
 * state, versions and hook settings of the agents, the hook files, kd-hook's trace (which hook
 * ran, what it took the session for, what the bridge answered), and the logs of the plugin,
 * Stream Deck, the companions and the installer. Prompts, commands and file contents are not in
 * any of them (the activity log has only hashes, the trace only names); push credentials are
 * removed and the home folder is written as ~.
 * @param {string[]} args
 */
async function cmdDebugReport(args) {
  for (const a of args) if (a !== "--no-open") die("usage: ki-deck debug-report [--no-open]");
  /** @type {string[]} */
  const parts = [];
  /** @param {string} title @param {string} body */
  const section = (title, body) => parts.push(`\n===== ${title} =====\n${body.trimEnd() || "(nothing)"}\n`);
  const json = (/** @type {unknown} */ v) => JSON.stringify(v, null, 2);

  say("Collecting... (doctor, the plugin, the agents' settings, the logs, 22 program starts)");
  const kdEndpoint = existsSync(KD_HOOK) ? quiet(KD_HOOK, ["endpoint"]) : "";
  parts.push(
    [
      "ki-deck debug report",
      `created:   ${new Date().toISOString()} (local ${new Date().toString()})`,
      `ki-deck:   ${readText(join(BASE, "VERSION")).trim() || "no version stamp"}; kd-hook ${existsSync(KD_HOOK) ? quiet(KD_HOOK, ["version"]) || "does not run" : "missing"}`,
      `system:    ${process.platform} ${process.arch}, ${version()} ${release()}, Node.js ${process.versions.node}`,
      `folder:    ${BASE}${process.env.KI_DECK_HOME ? " (KI_DECK_HOME)" : ""}`,
      `bridge:    ${ENDPOINT}${kdEndpoint && kdEndpoint !== ENDPOINT ? `  MISMATCH: kd-hook talks to ${kdEndpoint}` : ""}`,
    ].join("\n"),
  );

  // doctor, as the user would see it.
  /** @type {string[]} */
  const doctor = [];
  const before = sink;
  sink = (text) => void doctor.push(text);
  try {
    await cmdDoctor();
  } catch (error) {
    doctor.push(`doctor stopped: ${error instanceof Error ? error.message : String(error)}\n`);
  } finally {
    sink = before;
  }
  section("doctor", doctor.join(""));

  const h = await health();
  const sessions = h ? await bridge("GET", "/v1/sessions", undefined, 3000) : undefined;
  section("Bridge (the plugin)", h ? `${json(h)}\n\nSessions it knows:\n${sessions?.text ?? "(no answer)"}` : "not running (Stream Deck closed, or the plugin did not start)");

  const sd = WIN ? (existsSync(STREAM_DECK_EXE) ? installedVersion("Elgato Stream Deck") || "installed" : "not found") : MAC ? appVersion(SD_APP) || "not found" : "n/a";
  const kiroIde = WIN ? (kiroExe() ? "installed" : "not found") : MAC ? KIRO_APPS.map(appVersion).find(Boolean) || "not found" : "n/a";
  const claudeExe = which("claude", [join(HOME, ".local", "bin", WIN ? "claude.exe" : "claude")]);
  const extensionsIn = (/** @type {string} */ dir) =>
    (existsSync(dir) ? readdirSync(dir) : []).filter((n) => /^(anthropic\.claude-code|github\.copilot|sstreiner\.ki-deck-companion)/.test(n)).join("\n    ") || "(none of interest)";
  const vscodeUser = WIN ? join(ROAMING, "Code", "User") : join(HOME, "Library", "Application Support", "Code", "User");
  const managedClaude = WIN ? join(process.env.ProgramData || "C:\\ProgramData", "ClaudeCode", "managed-settings.json") : "/Library/Application Support/ClaudeCode/managed-settings.json";
  const copilotHome = dirname(dirname(COPILOT_HOOK_FILE));
  const hookSettings = /hook|harness|plugin|managed|strict|marketplace|disableAll/i;
  section(
    "Apps and agents",
    [
      `Stream Deck: ${sd}`,
      `Kiro IDE: ${kiroIde}`,
      `VS Code: ${vscodeVersion() || "not found"}`,
      `Claude Code: ${claudeExe ? `${claudeExe} (${quiet(claudeExe, ["--version"]) || "version unknown"})` : "no claude command"}; ~/.claude ${existsSync(join(HOME, ".claude")) ? "exists" : "missing"}`,
      `GitHub Copilot: ${copilotHome} ${existsSync(copilotHome) ? "exists" : "missing"}`,
      `Extensions in VS Code:\n    ${extensionsIn(VSCODE_EXTENSIONS)}`,
      `Extensions in Kiro:\n    ${extensionsIn(KIRO_EXTENSIONS)}`,
      "",
      "Settings that switch hooks or harnesses (matching lines only):",
      settingsLines(join(vscodeUser, "settings.json"), /hook|harness|chat\.agent/i),
      settingsLines(join(HOME, ".claude", "settings.json"), hookSettings),
      settingsLines(managedClaude, hookSettings),
      settingsLines(join(copilotHome, "settings.json"), hookSettings),
      settingsLines(join(copilotHome, "config.json"), hookSettings),
      "",
      "Policies of an organization (harness, hooks):",
      managedPolicies(),
    ].join("\n"),
  );

  const listing = (/** @type {string} */ dir) => `${dir}: ${existsSync(dir) ? readdirSync(dir).join(", ") || "(empty)" : "missing"}`;
  const claudeHooks = join(CLAUDE_PLUGIN_DIR, "hooks", "hooks.json");
  section(
    "Hook files",
    [
      listing(join(HOME, ".kiro", "hooks")),
      listing(join(HOME, ".claude", "skills")),
      listing(join(copilotHome, "hooks")),
      ...[HOOK_FILE, claudeHooks, COPILOT_HOOK_FILE].map((f) => `\n--- ${f}\n${existsSync(f) ? readText(f) : "(missing)"}`),
    ].join("\n"),
  );

  const run = join(BASE, "run");
  const seen = newestFiles(run, /^seen-/).map((f) => `${basename(f)}  ${new Date(statSync(f).mtimeMs).toISOString()}`);
  section("Hooks seen (the newest call per agent and surface)", seen.join("\n") || "no agent has called a hook yet");

  const trace = join(BASE, "logs", "kd-hook.log");
  const traced = [tail(`${trace}.1`, 300), tail(trace, 300)].filter(Boolean).join("\n").split("\n").slice(-300).join("\n");
  section(
    "kd-hook trace (newest last: when it was done, agent, surface, mode, event, session, tool, harness, the bridge's answer, kd-hook's time and its steps)",
    traced || "no trace yet (kd-hook 0.15.1 or later writes it)",
  );
  section("Copilot's own record of its hooks (runtime sessions: runs, failures, times, lined up with the trace; no prompts)", copilotHookRecord(copilotHome, traced));
  section("Process starts (each a new process, waited for; a gap between the two lines: kd-hook is checked at every start)", processStarts());
  section("VS Code's log lines about hooks and harnesses", vscodeHookLog());

  /** @type {Record<string, number>} */
  const counts = {};
  const ledgers = newestFiles(join(BASE, "data"), /^events-\d{4}-\d{2}-\d{2}\.jsonl$/).slice(0, 2);
  for (const file of ledgers) {
    for (const line of readText(file).split("\n")) {
      try {
        const e = JSON.parse(line);
        const key = `${basename(file).slice(7, 17)} ${e.agent ?? "kiro"} ${e.surface ?? "?"} ${e.event ?? "?"}`;
        counts[key] = (counts[key] ?? 0) + 1;
      } catch {
        // a blank or cut line
      }
    }
  }
  section(
    "Activity log (the two newest days: events per agent and surface, then today's last 60)",
    `${Object.entries(counts)
      .map(([k, n]) => `${String(n).padStart(6)}  ${k}`)
      .join("\n")}\n\n${ledgers[0] ? tail(ledgers[0], 60) : ""}`,
  );

  for (const log of newestFiles(join(PLUGIN_DIR, "logs"), /\.log$/).slice(0, 3)) section(`Plugin log ${basename(log)}`, tail(log, 200));
  const sdLogs = WIN ? join(ROAMING, "Elgato", "StreamDeck", "logs") : join(HOME, "Library", "Logs", "ElgatoStreamDeck");
  const sdLines = newestFiles(sdLogs, /\.log$/)
    .slice(0, 2)
    .reverse()
    .flatMap((f) => readText(f).split(/\r?\n/))
    .filter((l) => l.includes(PLUGIN_UUID) || /ki-deck/i.test(l));
  section("Stream Deck's log (lines about this plugin)", sdLines.slice(-100).join("\n"));
  for (const t of companionTraces().slice(0, 3)) {
    // The last 2 MB: a trace of companion 0.11.0 or older can be far larger, nearly all hub messages.
    const { lines, dropped } = companionTraceLines(textTail(t.file, 2 << 20), 60);
    const note = dropped ? `\n(${dropped} line(s) left out: hub messages of a companion before 0.11.1, which hold chats, commands and files)` : "";
    section(`Companion trace ${basename(t.file)} (the companion's own events only)`, `${lines.join("\n")}${note}`);
  }
  for (const log of newestFiles(join(BASE, "logs"), /^(install|setup)-.*\.log$/).slice(0, 3)) section(`Installer ${basename(log)}`, tail(log, 250));
  section("config.json (push credentials removed)", existsSync(join(BASE, "config.json")) ? redactConfig(readText(join(BASE, "config.json"))) : "none");

  // Which of the programs involved run, with their PIDs (the trace names the harness by PID).
  const agentProcess = /^(streamdeck|stream deck|kiro|kiro-cli|code|electron|copilot|copilot-runtime|claude|node)(\.exe)?$/i;
  /** @type {Array<[string, string]>} name, PID */
  const running = WIN
    ? quiet(join(SYSTEM, "System32", "tasklist.exe"), ["/FO", "CSV", "/NH"])
        .split(/\r?\n/)
        .map((l) => l.split('","').map((c) => c.replace(/"/g, "")))
        .filter(([name]) => name && agentProcess.test(name))
        .map(([name, pid]) => [name ?? "", pid ?? ""])
    : quiet("ps", ["-axo", "pid=,comm="])
        .split("\n")
        .map((l) => /^\s*(\d+)\s+(.*)$/.exec(l))
        .filter((m) => m !== null && agentProcess.test(basename(m[2] ?? "")))
        .map((m) => [basename(m?.[2] ?? ""), m?.[1] ?? ""]);
  /** @type {Map<string, string[]>} */
  const byName = new Map();
  for (const [name, pid] of running) byName.set(name, [...(byName.get(name) ?? []), pid]);
  section("Programs running (name, count: PIDs)", [...byName].map(([name, pids]) => `${name} (${pids.length}): ${pids.join(" ")}`).join("\n"));

  const dir = join(BASE, "reports");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, `ki-deck-debug-${stamp()}.txt`);
  writeFileSync(file, redactReport(parts.join("\n"), HOME), { mode: 0o600 });
  keepNewestFiles(dir, /^ki-deck-debug-\d{8}-\d{6}\.txt$/, DEBUG_REPORTS_KEPT);
  say(`\nWritten: ${file}`);
  say("It holds folder and workspace names, session IDs and logs; no prompts, commands, code or credentials.");
  say("Look it over, then send it to whoever helps you.");
  if (!args.includes("--no-open")) {
    if (WIN) spawn(join(SYSTEM, "explorer.exe"), [`/select,${file}`], { detached: true, stdio: "ignore" }).unref();
    else if (MAC) spawnSync("open", ["-R", file], { stdio: "ignore", timeout: 30_000 });
  }
  return 0;
}

/** @param {string[]} args */
async function cmdReport(args) {
  let days = 30;
  let openIt = true;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--days") days = Number(args[++i]);
    else if (args[i] === "--no-open") openIt = false;
    else die("usage: ki-deck report [--days N] [--no-open]");
  }
  if (!Number.isInteger(days) || days < 1 || days > 366) die("--days needs a number from 1 to 366");
  await requireBridge();
  return post("/v1/report", { days, open: openIt });
}

/** @param {string[]} args */
async function cmdPush(args) {
  const sub = args[0] ?? "status";
  const h = await requireBridge();
  if (sub === "status") say(`push: ${h.push ?? "unknown (the running plugin is older than 0.9.0)"}`);
  else if (sub === "test") return post("/v1/push/test", {});
  else die("usage: ki-deck push [status|test]");
  return 0;
}

/** @param {string[]} argv @returns {Promise<number>} */
export async function main(argv) {
  const [cmd = "help", ...args] = argv;
  try {
    switch (cmd) {
      case "doctor":
        return await cmdDoctor();
      case "status":
        return await cmdStatus();
      case "gate":
        return cmdGate(args);
      case "lockdown":
        return cmdLockdown(args);
      case "permissions":
        return cmdPermissions(args);
      case "profiles":
        return await cmdProfiles(args);
      case "test":
        return cmdTest();
      case "config":
        return cmdConfig();
      case "uninstall":
        return await cmdUninstall(args);
      case "deck":
        return await cmdDeck(args);
      case "report":
        return await cmdReport(args);
      case "debug-report":
        return await cmdDebugReport(args);
      case "push":
        return await cmdPush(args);
      case "help":
      case "-h":
      case "--help":
        say(USAGE);
        return 0;
      default:
        process.stderr.write(`${USAGE}\n`);
        return 1;
    }
  } catch (error) {
    if (!(error instanceof Die)) throw error;
    process.stderr.write(`ki-deck: ${error.message}\n`);
    return 1;
  }
}

// Run as a program, not imported (by the tests). import.meta.main needs Node 24.2, and Stream
// Deck's or Kiro's Node may be older.
const invoked = process.argv[1] ? realpathSync(process.argv[1]) : "";
const self = fileURLToPath(import.meta.url);
if (WIN ? invoked.toLowerCase() === self.toLowerCase() : invoked === self) {
  // A reader that stops early (`ki-deck status | head -2`) closes the pipe: end quietly, as a
  // shell command does, instead of with a stack trace.
  for (const stream of [process.stdout, process.stderr]) {
    stream.on("error", (/** @type {NodeJS.ErrnoException} */ error) => {
      if (error.code === "EPIPE") process.exit(process.exitCode ?? 0);
      throw error;
    });
  }
  process.exitCode = await main(process.argv.slice(2));
}
