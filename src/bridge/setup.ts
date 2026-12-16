// One-click setup for the packaged plugin (`npm run package` -> dist/*.streamDeckPlugin). The
// package carries the Kiro side in the plugin's `setup/` folder: the installer, kd-hook, the
// ki-deck command, the hook file, the default config and the companion extension. When
// they are missing on this computer, or older than the package's, the plugin offers to install them:
// once per package in a dialog when it starts, and on the Inbox key until it is done.
//
// Nothing changes without a click on "Set up". It then runs the same installer as the repo
// (`setup/scripts/install.mjs --yes`, with the Node that runs this plugin: Stream Deck's own),
// which backs up every file it replaces, gates nothing, and can be undone with
// `ki-deck uninstall`. A plugin linked from the repo has no `setup/` folder, so it never
// asks.

import { execFile } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join, sep } from "node:path";
import { compareVersions, parseVersion } from "../companion/update";
import { desktopOS, dialogFailed, notification, parseAnswer, question, type DesktopOS } from "./desktop";
import type { Logger } from "./logger";
import { keepNewest, SETUP_LOG, SETUP_LOGS_KEPT } from "./retention";
import type { Executables, RunResult } from "./system";

export type SetupNeed = "none" | "install" | "update";

export type LongRunner = (cmd: string, args: string[], timeoutMs: number, env: NodeJS.ProcessEnv) => Promise<RunResult>;

export interface SetupOptions {
  /** The plugin's own folder (`<uuid>.sdPlugin`). */
  pluginDir: string;
  /** ~/.ki-deck */
  base: string;
  home: string;
  log: Logger;
  /** Environment for the installer: a PATH that finds `kiro` (Stream Deck gives plugins a minimal one). */
  env: NodeJS.ProcessEnv;
  /** Node to run the installer with; default the plugin's own (Stream Deck's bundled Node). */
  node?: string;
  exec?: LongRunner;
  now?: () => Date;
  /** Whose dialog and notification to use (desktop.ts); default this machine's. */
  platform?: NodeJS.Platform;
  /** The machine's architecture, to find the kd-hook built for it; default this process's. */
  arch?: string;
  /** Linux: zenity and notify-send, when installed. */
  bins?: Executables;
}

const DIALOG_WAIT_S = 900;
/**
 * How the installer's PATH line starts (`PATH_HINT_PREFIX` and `WINDOWS_PATH_HINT` in
 * scripts/install/core.mjs, which test/setup.test.ts uses): printed when the command may not
 * be on the user's PATH.
 */
const PATH_HINT = 'export PATH="';
const WINDOWS_PATH_HINT = "add this folder to your user PATH: ";

/** kd-hook's file name, and the folder of the build for this machine (scripts/build-kd-hook.mjs). */
export function kdHookName(os: DesktopOS): string {
  return os === "win32" ? "kd-hook.exe" : "kd-hook";
}

export function goTarget(platform: NodeJS.Platform | DesktopOS, arch: string): string {
  const goos = platform === "win32" ? "windows" : platform;
  const goarch = arch === "x64" ? "amd64" : arch;
  return `${goos}-${goarch}`;
}

/**
 * The kd-hook built with this plugin, for its desktop helpers: the package's (`setup/hooks/bin`),
 * or in a plugin linked from the repository the build next to it (`npm run build`). Never the
 * one in ~/.ki-deck/bin, which can be older than the plugin and not know a newer helper.
 */
export function ownKdHook(pluginDir: string, os: DesktopOS, arch: string, exists: (path: string) => boolean = existsSync): string | undefined {
  const build = ["hooks", "bin", goTarget(os, arch), kdHookName(os)];
  return [join(pluginDir, "setup", ...build), join(dirname(pluginDir), ...build)].find((p) => exists(p));
}
const INSTALL_TIMEOUT_MS = 5 * 60_000;
/** need() reads a few small files; cache it this long between redraws. */
const NEED_CACHE_MS = 30_000;

const execLong: LongRunner = (cmd, args, timeoutMs, env) =>
  new Promise((resolve) => {
    execFile(cmd, args, { timeout: timeoutMs, env, maxBuffer: 4 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) =>
      resolve({
        ok: !err,
        stdout: String(stdout),
        stderr: err && !stderr ? err.message : String(stderr),
        ...(err && typeof err.code === "number" ? { code: err.code } : {}),
      }),
    );
  });

function sameFile(a: string, b: string): boolean {
  try {
    return readFileSync(a).equals(readFileSync(b));
  } catch {
    return false;
  }
}

function readText(path: string): string {
  try {
    return readFileSync(path, "utf8").trim();
  } catch {
    return "";
  }
}

/**
 * `changed`: the need or the running state changed (the Inbox key redraws).
 * `packageInstalled`: the installer package's consent set up a Kiro side that was missing. The
 * package bypasses Stream Deck's own plugin install, which is what offers bundled profiles, so
 * the plugin offers them now (src/plugin.ts).
 */
export class Setup extends EventEmitter<{ changed: []; packageInstalled: [] }> {
  private cached?: { need: SetupNeed; at: number };
  private busy = false;
  private asking = false;

  private readonly os: DesktopOS;

  constructor(private readonly options: SetupOptions) {
    super();
    this.os = desktopOS(options.platform);
  }

  private get dir(): string {
    return join(this.options.pluginDir, "setup");
  }

  /** The plugin came from a package that carries the Kiro side. */
  get packaged(): boolean {
    return existsSync(this.installer);
  }

  private get installer(): string {
    return join(this.dir, "scripts", "install.mjs");
  }

  /** The package's kd-hook for this machine: what gets installed, and on Windows the dialog. */
  private get shippedHook(): string {
    return join(this.dir, "hooks", "bin", goTarget(this.os, this.options.arch ?? process.arch), kdHookName(this.os));
  }

  /** The installer is running. */
  get running(): boolean {
    return this.busy;
  }

  /** The package's version, from `setup/PACKAGED`. */
  get version(): string {
    return readText(join(this.dir, "PACKAGED")) || "?";
  }

  /**
   * What the Kiro side on this computer lacks compared with the package: `install` when kd-hook or the
   * hook file is missing, `update` when one of them, the command or the companion is older.
   */
  need(): SetupNeed {
    const now = Date.now();
    if (this.cached && now - this.cached.at < NEED_CACHE_MS) return this.cached.need;
    const need = this.compute();
    this.cached = { need, at: now };
    return need;
  }

  /**
   * The installer stamps `~/.ki-deck/VERSION` when it finishes, from the repo or a package.
   * Only a package newer than the stamp offers an update, so a newer repo install or a hand-edited
   * hook file is never overwritten with older files. Installs from before the stamp (0.8 and
   * older) count as older when one of their files differs from the package's. The companion is
   * not compared: the installer can only install it when Kiro IDE is there, and an offer that a
   * successful run cannot satisfy would come back forever.
   */
  private compute(): SetupNeed {
    if (!this.packaged) return "none";
    const { base, home } = this.options;
    const name = kdHookName(this.os);
    const kdHook = join(base, "bin", name);
    const hookFile = join(home, ".kiro", "hooks", "ki-deck.json");
    if (!existsSync(kdHook) || !existsSync(hookFile)) return "install";
    // An agent that came after the install has no hooks yet, and its sessions never reach the deck.
    if (this.agentsWithoutHooks().length > 0) return "update";
    const stamped = readText(join(base, "VERSION"));
    if (stamped) return parseVersion(this.version) && parseVersion(stamped) && compareVersions(this.version, stamped) > 0 ? "update" : "none";
    // Installs from before the VERSION stamp (macOS only): compare what they installed.
    const files: Array<[string, string]> = [
      [this.shippedHook, kdHook],
      [join(this.dir, "bin", "ki-deck"), join(base, "bin", "ki-deck")],
      [join(this.dir, "hooks", "ki-deck.json"), hookFile],
    ];
    return files.some(([shipped, installed]) => !sameFile(shipped, installed)) ? "update" : "none";
  }

  /**
   * Claude Code and Copilot when they are on this computer without ki-deck's hooks. Only signs
   * the installer looks for too (scripts/install/core.mjs), so its run always satisfies the
   * offer: their config folders, Claude Code's extension in VS Code or Kiro, and VS Code's own
   * folder for Copilot, which comes with it.
   */
  agentsWithoutHooks(): Array<"Claude Code" | "GitHub Copilot"> {
    const { home, env } = this.options;
    const missing: Array<"Claude Code" | "GitHub Copilot"> = [];
    const extensions = (dir: string, prefix: string) => {
      try {
        return readdirSync(dir).some((n) => n.startsWith(prefix));
      } catch {
        return false;
      }
    };
    const vscode = join(home, ".vscode", "extensions");
    const claude = existsSync(join(home, ".claude")) || extensions(vscode, "anthropic.claude-code-") || extensions(join(home, ".kiro", "extensions"), "anthropic.claude-code-");
    if (claude && !existsSync(join(home, ".claude", "skills", "ki-deck", "hooks", "hooks.json"))) missing.push("Claude Code");
    const copilotHome = env.COPILOT_HOME || join(home, ".copilot");
    const copilot = existsSync(copilotHome) || existsSync(join(home, ".vscode"));
    if (copilot && !existsSync(join(copilotHome, "hooks", "ki-deck.json"))) missing.push("GitHub Copilot");
    return missing;
  }

  /**
   * Asks with a dialog and, on "Set up", installs. At start (`fromKey` false) it asks once per
   * package: "Not now" is remembered until the next package. From the Inbox key it always asks.
   * No button is the default, so a stray Return cannot start the installer; Escape is "Not now".
   * After the macOS installer package (scripts/pkg/), whose user already chose Install, it
   * installs once without asking. Never rejects.
   */
  async offer(fromKey = false): Promise<void> {
    if (this.busy || this.asking) return;
    const need = this.need();
    if (this.takeConsent() && need !== "none") {
      this.options.log.info("setup: installing, as agreed in the installer package");
      const ok = await this.install().catch((err: unknown) => {
        this.options.log.warn(`setup: ${err instanceof Error ? err.message : String(err)}`);
        return false;
      });
      if (ok && need === "install") this.emit("packageInstalled");
      return;
    }
    if (need === "none") return;
    // "Not now" holds for this package only: the file names the version it was given for.
    const declined = join(this.dir, ".declined");
    if (!fromKey && readText(declined) === this.version) return;
    this.asking = true;
    try {
      const update = need === "update";
      const button = update ? "Update" : "Set up";
      const unhooked = this.agentsWithoutHooks();
      const text = update
        ? unhooked.length > 0
          ? `${unhooked.join(" and ")} ${unhooked.length > 1 ? "are" : "is"} on this computer without ki-deck's hooks, so ${unhooked.length > 1 ? "their" : "its"} sessions do not show on the deck. Add them?\n\nThe installer backs up every file it replaces.`
          : `ki-deck's hooks and tools on this computer are older than this plugin (${this.version}). Update them?\n\nThe installer backs up every file it replaces.`
        : [
            "ki-deck needs a one-time setup on this computer:",
            "",
            "• kd-hook and the ki-deck command in ~/.ki-deck",
            `• hooks, so new sessions report to the deck: ${["Kiro", ...unhooked].join(", ")}`,
            "• the companion extension in Kiro and VS Code: the deck answers Kiro's own prompts and reads Copilot's limits",
            "",
            "Nothing is gated: every agent keeps asking exactly as before. Undo any time with: ki-deck uninstall",
          ].join("\n");
      const exec = this.options.exec ?? execLong;
      // The package's own kd-hook asks on Windows: an installed one may be older than `_dialog`.
      const tools = { kdHook: this.shippedHook, ...(this.options.bins?.zenity ? { zenity: this.options.bins.zenity } : {}) };
      const step = question("ki-deck", text, button, DIALOG_WAIT_S, this.os, tools);
      const answer = step ? await exec(step.cmd, step.args, (DIALOG_WAIT_S + 30) * 1000, { ...this.options.env, ...step.env }) : undefined;
      if (answer && dialogFailed(this.os, answer)) this.options.log.warn(`setup: the question could not be shown (${answer.stderr.trim() || "no reason given"})`);
      // No way to ask on this desktop (Linux without zenity, a blocked dialog): only a press on
      // the Inbox key's Set up, which says what it does, installs.
      const choice = answer && !dialogFailed(this.os, answer) ? parseAnswer(this.os, button, answer) : fromKey ? "yes" : "later";
      if (choice === "yes") {
        await this.install().catch((err: unknown) => this.options.log.warn(`setup: ${err instanceof Error ? err.message : String(err)}`));
      } else if (choice === "no") {
        try {
          writeFileSync(declined, `${this.version}\n`);
        } catch {
          // a read-only plugin folder: it asks again next start
        }
        this.options.log.info("setup: postponed by the user");
      }
    } finally {
      this.asking = false;
    }
  }

  /**
   * The installer package's one-time consent (`setup/.consented`, written by
   * scripts/pkg/postinstall): true when it names this package's version. Always deleted, so it
   * counts once: a later `ki-deck uninstall` is never undone at the next start, and a
   * failed setup falls back to the dialog.
   */
  private takeConsent(): boolean {
    const file = join(this.dir, ".consented");
    if (!existsSync(file)) return false;
    const forThis = readText(file) === this.version;
    try {
      unlinkSync(file);
    } catch {
      // a read-only plugin folder: it would install again at the next start, so ask instead
      return false;
    }
    return forThis;
  }

  /** Runs the packaged installer. True when it finished without an error. */
  async install(): Promise<boolean> {
    if (this.busy || !this.packaged) return false;
    this.busy = true;
    this.emit("changed");
    const exec = this.options.exec ?? execLong;
    const now = this.options.now?.() ?? new Date();
    const stamp = now.toISOString().replace(/[-:]/g, "").replace(/\..*$/, "").replace("T", "-");
    const logFile = join(this.options.base, "logs", `setup-${stamp}.log`);
    try {
      this.options.log.info(`setup: running the packaged installer (${this.version})`);
      const result = await exec(this.options.node ?? process.execPath, [this.installer, "--yes"], INSTALL_TIMEOUT_MS, this.options.env);
      await mkdir(join(this.options.base, "logs"), { recursive: true, mode: 0o700 });
      await writeFile(logFile, `${result.stdout}\n${result.stderr}`, { mode: 0o600 }).catch(() => undefined);
      await keepNewest(join(this.options.base, "logs"), SETUP_LOG, SETUP_LOGS_KEPT);
      if (result.ok) {
        this.options.log.info(`setup: done (${logFile})`);
        // The installer prints the PATH line when the command may not be on the user's PATH.
        const hinted = result.stdout.includes(PATH_HINT) || result.stdout.includes(WINDOWS_PATH_HINT);
        const doctor = hinted ? `${this.shortPath(join(this.options.base, "bin", "ki-deck"))} doctor` : "ki-deck doctor";
        await this.notify(
          "ki-deck is set up for Stream Deck",
          `New chats in Kiro, Claude Code and Copilot report to the deck (in an open Claude Code session: /reload-plugins). Reload open Kiro and VS Code windows once. Check with: ${doctor}`,
        );
      } else {
        this.options.log.warn(`setup: the installer failed, see ${logFile}`);
        await this.notify("ki-deck: setup failed", `See ${logFile}`);
      }
      return result.ok;
    } finally {
      this.busy = false;
      this.cached = undefined;
      this.emit("changed");
    }
  }

  /** `path` with the home folder written as `~` (POSIX shells; Windows gets the full path). */
  private shortPath(path: string): string {
    if (this.os === "win32") return path;
    const home = this.options.home.replace(/[\\/]+$/, "");
    return path.startsWith(`${home}${sep}`) || path.startsWith(`${home}/`) ? `~${path.slice(home.length).replace(/\\/g, "/")}` : path;
  }

  private async notify(title: string, message: string): Promise<void> {
    const step = notification({ title, message }, this.os, this.options.bins?.notifySend);
    if (!step) return;
    const exec = this.options.exec ?? execLong;
    await exec(step.cmd, step.args, 10_000, { ...this.options.env, ...step.env });
  }
}
