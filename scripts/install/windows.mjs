// @ts-check
// Windows specifics of the installer (core.mjs): app versions, Stream Deck's folders and
// restart, the kd-hook build for this PC, and the user's PATH. Only Windows' own tools (reg,
// tasklist, taskkill) and, once, PowerShell to tell running programs the PATH changed.

import { execFileSync, spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { release, version } from "node:os";
import { join, win32 } from "node:path";

/** Output of a quick command, "" when it fails. @param {string} cmd @param {string[]} args */
function quiet(cmd, args) {
  try {
    return execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 15_000, windowsHide: true }).trim();
  } catch {
    return "";
  }
}

/**
 * One value from `reg query <key> /v <name>`: its type and data, undefined when missing.
 * @param {string} out
 * @param {string} name
 */
export function regValue(out, name) {
  const re = new RegExp(`^\\s+${name}\\s+(REG_\\w+)\\s+(.*)$`, "im");
  const m = re.exec(out);
  return m ? { type: /** @type {string} */ (m[1]), data: (m[2] ?? "").trim() } : undefined;
}

/**
 * `dir` (or the same folder written with %USERPROFILE%) is one of the PATH's entries.
 * @param {string} path
 * @param {string} dir
 * @param {string} home
 */
export function pathHas(path, dir, home) {
  const key = (/** @type {string} */ p) => win32.resolve(p.replace(/%USERPROFILE%/gi, home)).toLowerCase();
  return path.split(";").some((entry) => entry.trim() !== "" && key(entry.trim()) === key(dir));
}

/**
 * @param {string} home
 * @param {NodeJS.ProcessEnv} env
 * @returns {import("./core.mjs").Platform}
 */
export function windows(home, env) {
  const system = env.SystemRoot || "C:\\Windows";
  const tool = (/** @type {string} */ name) => join(system, "System32", name);
  const local = env.LOCALAPPDATA || join(home, "AppData", "Local");
  const roaming = env.APPDATA || join(home, "AppData", "Roaming");
  const programFiles = env.ProgramFiles || "C:\\Program Files";
  // Kiro installs for the user (the default) or for all users.
  const kiroDirs = [join(local, "Programs", "Kiro"), join(programFiles, "Kiro")];
  // VS Code too: per user (the default) or for all users.
  const codeDirs = [join(local, "Programs", "Microsoft VS Code"), join(programFiles, "Microsoft VS Code")];
  const streamDeckExe = join(programFiles, "Elgato", "StreamDeck", "StreamDeck.exe");
  const streamDeckData = join(roaming, "Elgato", "StreamDeck");

  /** The DisplayVersion of an installed program, from the uninstall entries. @param {string} displayName */
  const installedVersion = (displayName) => {
    for (const root of ["HKCU", "HKLM"]) {
      const uninstall = `${root}\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall`;
      const found = quiet(tool("reg.exe"), ["query", uninstall, "/s", "/f", displayName, "/d", "/e"]);
      const key = found.split(/\r?\n/).find((l) => l.startsWith("HKEY_"));
      if (!key) continue;
      const data = regValue(quiet(tool("reg.exe"), ["query", key.trim(), "/v", "DisplayVersion"]), "DisplayVersion")?.data;
      if (data) return data;
    }
    return "";
  };

  const running = () => quiet(tool("tasklist.exe"), ["/FI", "IMAGENAME eq StreamDeck.exe", "/FO", "CSV", "/NH"]).toLowerCase().includes("streamdeck.exe");

  return {
    style: "windows",
    machine: "PC",
    // The command is Node (ki-deck.cmd), kd-hook a program of its own: nothing else to have.
    requiredTools: [],
    offersNotifier: false,

    // x64 builds also run on Windows on ARM; an arm64 Node there gets the native one.
    kdHookTarget() {
      return ["windows", process.arch === "arm64" ? "arm64" : "amd64"];
    },

    checkSystem() {
      const major = Number.parseInt(release(), 10);
      if (!(major >= 10)) throw new Error(`Windows ${release()} is too old (Windows 10 or later required)`);
      return `${version()} (${release()})`;
    },

    appVersion(name) {
      if (name === "Kiro") {
        for (const dir of kiroDirs) {
          try {
            const v = JSON.parse(readFileSync(join(dir, "resources", "app", "package.json"), "utf8")).version;
            if (typeof v === "string") return v;
          } catch {
            // not installed here
          }
        }
        return "";
      }
      if (name === "Elgato Stream Deck") return existsSync(streamDeckExe) ? installedVersion("Elgato Stream Deck") || "unknown" : "";
      return "";
    },

    // Kiro's `kiro` command (bin\kiro.cmd), also when it is not on the PATH.
    bundledKiro() {
      return kiroDirs.map((dir) => join(dir, "bin", "kiro.cmd")).find((cmd) => existsSync(cmd));
    },

    // VS Code's `code` command (bin\code.cmd), also when it is not on the PATH.
    bundledCode() {
      return codeDirs.map((dir) => join(dir, "bin", "code.cmd")).find((cmd) => existsSync(cmd));
    },

    pluginsDir: join(streamDeckData, "Plugins"),
    sharedBinDirs: [],
    shellProfile: "your user PATH",
    streamDeckLog: join(streamDeckData, "logs", "StreamDeck0.log"),

    // What a new terminal gets: the machine's PATH, then the user's.
    async loginShellPath() {
      const machine = regValue(quiet(tool("reg.exe"), ["query", "HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment", "/v", "Path"]), "Path");
      const user = regValue(quiet(tool("reg.exe"), ["query", "HKCU\\Environment", "/v", "Path"]), "Path");
      const expand = (/** @type {string} */ p) => p.replace(/%([^%]+)%/g, (all, name) => env[name] ?? all);
      const joined = [machine?.data, user?.data].filter(Boolean).map((p) => expand(/** @type {string} */ (p))).join(";");
      return joined || undefined;
    },

    async addToUserPath(dir, dry) {
      const reg = tool("reg.exe");
      const current = regValue(quiet(reg, ["query", "HKCU\\Environment", "/v", "Path"]), "Path");
      if (current && pathHas(current.data, dir, home)) return "present";
      if (dry) return "added";
      // Written as %USERPROFILE%\... in an expandable value, like Windows' own entries.
      const entry = win32.resolve(dir).toLowerCase().startsWith(`${win32.resolve(home).toLowerCase()}\\`) ? `%USERPROFILE%${dir.slice(home.length)}` : dir;
      const data = current?.data ? `${current.data.replace(/;+$/, "")};${entry}` : entry;
      const type = current?.type === "REG_SZ" && !entry.includes("%") ? "REG_SZ" : "REG_EXPAND_SZ";
      try {
        execFileSync(reg, ["add", "HKCU\\Environment", "/v", "Path", "/t", type, "/d", data, "/f"], { stdio: "ignore", windowsHide: true });
      } catch {
        return "failed";
      }
      // Tell Explorer, so terminals started from now on get the new PATH (setting and removing
      // an unused variable through .NET broadcasts WM_SETTINGCHANGE; the PATH itself stays as reg wrote it).
      const notify = "[Environment]::SetEnvironmentVariable('KI_DECK_PATH_CHANGED', '1', 'User'); [Environment]::SetEnvironmentVariable('KI_DECK_PATH_CHANGED', $null, 'User')";
      quiet(join(system, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"), ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(notify, "utf16le").toString("base64")]);
      return "added";
    },

    streamDeckRunning: running,

    // Stream Deck lives in the tray: ask it to close, then end it.
    async quitStreamDeck() {
      quiet(tool("taskkill.exe"), ["/IM", "StreamDeck.exe"]);
      for (let i = 0; i < 5 && running(); i++) await new Promise((resolve) => setTimeout(resolve, 1000));
      if (running()) quiet(tool("taskkill.exe"), ["/F", "/T", "/IM", "StreamDeck.exe"]);
    },

    async openStreamDeck() {
      if (!existsSync(streamDeckExe)) return;
      spawn(streamDeckExe, [], { detached: true, stdio: "ignore" }).unref();
    },
  };
}
