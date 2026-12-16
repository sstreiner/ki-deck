// One-click setup of a packaged plugin (src/bridge/setup.ts), against temporary folders.

import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { powershellPath } from "../src/bridge/desktop";
import { silentLogger } from "../src/bridge/logger";
import { ownKdHook, Setup, type LongRunner } from "../src/bridge/setup";
import { PATH_HINT_PREFIX } from "../scripts/install/core.mjs";

/** Stands in for Stream Deck's bundled Node, which runs the plugin and so the installer. */
const NODE = "/streamdeck/NodeJS/24/node";

const roots: string[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

function write(path: string, text: string): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, text);
}

/** A packaged plugin folder and an empty home, plus a runner that records what it ran. */
function fixture(answer = "Set up", installerOutput = "installed\n") {
  const root = mkdtempSync(join(tmpdir(), "sdk-setup-"));
  roots.push(root);
  const pluginDir = join(root, "net.streiner.ki-deck.sdPlugin");
  const home = join(root, "home");
  const base = join(home, ".ki-deck");
  const setupDir = join(pluginDir, "setup");
  write(join(setupDir, "scripts", "install.mjs"), "// installer\n");
  write(join(setupDir, "hooks", "bin", "darwin-arm64", "kd-hook"), "kd-hook v2\n");
  write(join(setupDir, "hooks", "ki-deck.json"), "{}\n");
  write(join(setupDir, "bin", "ki-deck"), "cli v2\n");
  write(join(setupDir, "extension", "ki-deck-companion-0.4.0.vsix"), "zip");
  write(join(setupDir, "PACKAGED"), "0.9.0\n");
  const ran: Array<{ cmd: string; args: string[] }> = [];
  const exec: LongRunner = async (cmd, args) => {
    ran.push({ cmd, args });
    // The dialog catches Cancel (-128) and prints "Not now", so osascript exits 0 for every answer.
    if (cmd === "/usr/bin/osascript" && args[1]!.includes("display dialog")) return { ok: true, stdout: `${answer}\n`, stderr: "" };
    if (cmd === NODE) {
      // What the real installer does, in short.
      write(join(base, "bin", "kd-hook"), "kd-hook v2\n");
      write(join(base, "bin", "ki-deck"), "cli v2\n");
      write(join(home, ".kiro", "hooks", "ki-deck.json"), "{}\n");
      return { ok: true, stdout: installerOutput, stderr: "" };
    }
    return { ok: true, stdout: "", stderr: "" };
  };
  // The macOS desktop on any OS: its commands are recorded, not run.
  // The log file is named in UTC: a UTC clock keeps the expected name the same in every timezone.
  const setup = new Setup({ pluginDir, base, home, log: silentLogger, env: {}, node: NODE, exec, now: () => new Date(Date.UTC(2026, 10, 11, 8, 30)), platform: "darwin", arch: "arm64" });
  return { setup, ran, pluginDir, home, base };
}

describe("Setup", () => {
  it("never asks for a plugin linked from the repo", async () => {
    const { setup, ran, pluginDir } = fixture();
    rmSync(join(pluginDir, "setup"), { recursive: true });
    expect(setup.packaged).toBe(false);
    expect(setup.need()).toBe("none");
    await setup.offer();
    expect(ran).toHaveLength(0);
  });

  it("asks, runs the packaged installer on Set up, logs it and notifies", async () => {
    const { setup, ran, pluginDir, base } = fixture();
    // Six logs of earlier setups, and the installer's own log, which the installer prunes itself.
    for (const day of [1, 2, 3, 4, 5, 6]) write(join(base, "logs", `setup-2026110${day}-120000.log`), "old\n");
    write(join(base, "logs", "install-20261101-120000.log"), "the installer's\n");
    expect(setup.need()).toBe("install");
    await setup.offer();
    expect(ran.map((r) => r.cmd)).toEqual(["/usr/bin/osascript", NODE, "/usr/bin/osascript"]);
    expect(ran[0]!.args).toContain("Set up");
    expect(ran[1]!.args).toEqual([join(pluginDir, "setup", "scripts", "install.mjs"), "--yes"]);
    expect(ran[2]!.args).toContain("ki-deck is set up for Stream Deck");
    expect(ran[2]!.args.at(-1)).toContain("Check with: ki-deck doctor");
    expect(readFileSync(join(base, "logs", "setup-20261111-083000.log"), "utf8")).toContain("installed");
    // The newest 5 setup logs stay, this one included.
    expect(readdirSync(join(base, "logs")).sort()).toEqual([
      "install-20261101-120000.log",
      "setup-20261103-120000.log",
      "setup-20261104-120000.log",
      "setup-20261105-120000.log",
      "setup-20261106-120000.log",
      "setup-20261111-083000.log",
    ]);
    expect(setup.need()).toBe("none");
  });

  it("names the full path in the notification when the command is not on the PATH", async () => {
    const { setup, ran } = fixture("Set up", `installed\n    ${PATH_HINT_PREFIX}$HOME/.ki-deck/bin:$PATH"\n`);
    await setup.offer();
    expect(ran[2]!.args.at(-1)).toContain("Check with: ~/.ki-deck/bin/ki-deck doctor");
  });

  it("remembers Not now for this package at start, but the Inbox key still asks", async () => {
    const { setup, ran } = fixture("Not now");
    await setup.offer();
    await setup.offer();
    expect(ran).toHaveLength(1); // one dialog, nothing installed
    await setup.offer(true);
    expect(ran).toHaveLength(2);
  });

  /** A Kiro side already installed, stamped with `version` (or unstamped, as 0.8 and older). */
  function installed(f: ReturnType<typeof fixture>, version?: string, kdHook = "kd-hook v2\n") {
    write(join(f.base, "bin", "kd-hook"), kdHook);
    write(join(f.base, "bin", "ki-deck"), "cli v2\n");
    write(join(f.home, ".kiro", "hooks", "ki-deck.json"), "{}\n");
    if (version) write(join(f.base, "VERSION"), `${version}\n`);
  }

  it("offers an update only when the package is newer than what the installer stamped", () => {
    const older = fixture();
    installed(older, "0.8.0", "kd-hook v1\n");
    expect(older.setup.need()).toBe("update");

    const same = fixture();
    installed(same, "0.9.0");
    expect(same.setup.need()).toBe("none");

    // Installed from a newer repo checkout, or a hook file edited by hand: never "updated" back.
    const newer = fixture();
    installed(newer, "1.0.0", "kd-hook v3, edited\n");
    expect(newer.setup.need()).toBe("none");
  });

  it("offers to add hooks for an agent that came after the install, and names it", async () => {
    const f = fixture("Not now");
    installed(f, "0.9.0");
    expect(f.setup.agentsWithoutHooks()).toEqual([]);
    // Claude Code's extension in VS Code, never started: no ~/.claude yet.
    mkdirSync(join(f.home, ".vscode", "extensions", "anthropic.claude-code-2.1.347"), { recursive: true });
    mkdirSync(join(f.home, ".copilot"), { recursive: true });
    expect(f.setup.agentsWithoutHooks()).toEqual(["Claude Code", "GitHub Copilot"]);
    expect(f.setup.need()).toBe("update");
    await f.setup.offer();
    expect(f.ran[0]!.args.join(" ")).toContain("Claude Code and GitHub Copilot are on this computer without ki-deck's hooks");

    // What the installer then writes satisfies the offer.
    const after = fixture();
    installed(after, "0.9.0");
    mkdirSync(join(after.home, ".copilot"), { recursive: true });
    write(join(after.home, ".copilot", "hooks", "ki-deck.json"), "{}\n");
    expect(after.setup.need()).toBe("none");
  });

  it("falls back to comparing files for installs from before the version stamp", () => {
    const unchanged = fixture();
    installed(unchanged);
    expect(unchanged.setup.need()).toBe("none");
    const differs = fixture();
    installed(differs, undefined, "kd-hook v1\n");
    expect(differs.setup.need()).toBe("update");
  });

  it("asks again after Not now once a newer package arrives", async () => {
    const f = fixture("Not now");
    await f.setup.offer();
    expect(readFileSync(join(f.pluginDir, "setup", ".declined"), "utf8").trim()).toBe("0.9.0");
    writeFileSync(join(f.pluginDir, "setup", "PACKAGED"), "0.9.1\n");
    await f.setup.offer();
    expect(f.ran.filter((r) => r.cmd === "/usr/bin/osascript")).toHaveLength(2);
  });

  it("installs once without asking after the installer package, then forgets the consent", async () => {
    const f = fixture();
    writeFileSync(join(f.pluginDir, "setup", ".consented"), "0.9.0\n");
    await f.setup.offer();
    expect(f.ran.map((r) => r.cmd)).toEqual([NODE, "/usr/bin/osascript"]); // the installer, then the notification
    expect(existsSync(join(f.pluginDir, "setup", ".consented"))).toBe(false);
  });

  it("announces a package install of a missing Kiro side, so the plugin can offer its profiles", async () => {
    const fresh = fixture();
    let announced = 0;
    fresh.setup.on("packageInstalled", () => announced++);
    writeFileSync(join(fresh.pluginDir, "setup", ".consented"), "0.9.0\n");
    await fresh.setup.offer();
    expect(announced).toBe(1);

    // An update keeps the profiles the package's postinstall already updated.
    const update = fixture();
    installed(update, "0.8.0", "kd-hook v1\n");
    update.setup.on("packageInstalled", () => announced++);
    writeFileSync(join(update.pluginDir, "setup", ".consented"), "0.9.0\n");
    await update.setup.offer();
    expect(announced).toBe(1);

    // After the dialog, Stream Deck's own plugin install already offered the profiles.
    const dialog = fixture();
    dialog.setup.on("packageInstalled", () => announced++);
    await dialog.setup.offer();
    expect(announced).toBe(1);
  });

  it("asks as usual when the consent is for another version, and drops it", async () => {
    const f = fixture("Not now");
    writeFileSync(join(f.pluginDir, "setup", ".consented"), "0.8.0\n");
    await f.setup.offer();
    expect(f.ran.map((r) => r.cmd)).toEqual(["/usr/bin/osascript"]); // the dialog only
    expect(existsSync(join(f.pluginDir, "setup", ".consented"))).toBe(false);
  });

  it("drops the consent when the Kiro side is already current", async () => {
    const f = fixture();
    installed(f, "0.9.0");
    writeFileSync(join(f.pluginDir, "setup", ".consented"), "0.9.0\n");
    await f.setup.offer();
    expect(f.ran).toHaveLength(0);
    expect(existsSync(join(f.pluginDir, "setup", ".consented"))).toBe(false);
  });

  it("gives the dialog no default button, so Return cannot start the installer", async () => {
    const f = fixture("later");
    await f.setup.offer();
    expect(f.ran[0]!.args[1]).not.toContain("default button");
    expect(f.ran[0]!.args[1]).toContain('cancel button 1');
  });

  /** The Windows desktop on any OS, with `dialog` standing in for the package's kd-hook.exe. */
  function windowsFixture(dialog: (args: string[]) => { ok: boolean; stdout: string; stderr: string }) {
    const f = fixture();
    const kdHook = join(f.pluginDir, "setup", "hooks", "bin", "windows-amd64", "kd-hook.exe");
    write(kdHook, "kd-hook v2\n");
    const ran: Array<{ cmd: string; args: string[]; env: NodeJS.ProcessEnv }> = [];
    const exec: LongRunner = async (cmd, args, _ms, env) => {
      ran.push({ cmd, args, env });
      if (cmd === kdHook) return dialog(args);
      if (cmd === NODE) {
        write(join(f.base, "bin", "kd-hook.exe"), "kd-hook v2\n");
        write(join(f.home, ".kiro", "hooks", "ki-deck.json"), "{}\n");
        write(join(f.base, "VERSION"), "0.9.0\n");
        return { ok: true, stdout: "installed\n", stderr: "" };
      }
      return { ok: true, stdout: "", stderr: "" };
    };
    const setup = new Setup({ pluginDir: f.pluginDir, base: f.base, home: f.home, log: silentLogger, env: {}, node: NODE, exec, platform: "win32", arch: "x64" });
    return { ...f, setup, ran, kdHook };
  }

  it("asks with the package's kd-hook on Windows, not PowerShell, and notifies with a toast", async () => {
    const f = windowsFixture(() => ({ ok: true, stdout: "yes\r\n", stderr: "" }));
    expect(f.setup.need()).toBe("install");
    await f.setup.offer();
    expect(f.ran.map((r) => r.cmd)).toEqual([f.kdHook, NODE, powershellPath()]);
    // Plain arguments to a program: nothing the text says can become code.
    expect(f.ran[0]!.args.slice(0, 2)).toEqual(["_dialog", "ki-deck"]);
    expect(f.ran[0]!.args[2]).toContain("Yes: Set up    No: Not now");
    expect(f.ran[0]!.args[3]).toBe("900");
    expect(f.ran[2]!.env).toMatchObject({ KD_TITLE: "ki-deck is set up for Stream Deck" });
    expect(f.setup.need()).toBe("none");
  });

  it("installs on the Inbox key's Set up when no question can be shown, but not at start", async () => {
    // A dialog that cannot open (no desktop session, a program blocked by policy).
    const failing = () => ({ ok: false, stdout: "", stderr: "Access is denied." });
    const atStart = windowsFixture(failing);
    await atStart.setup.offer();
    expect(atStart.ran.map((r) => r.cmd)).toEqual([atStart.kdHook]); // asked, nothing installed
    expect(existsSync(join(atStart.pluginDir, "setup", ".declined"))).toBe(false); // asks again next start

    const fromKey = windowsFixture(failing);
    await fromKey.setup.offer(true);
    expect(fromKey.ran.map((r) => r.cmd)).toEqual([fromKey.kdHook, NODE, powershellPath()]);
  });

  it("still takes No for an answer from the key", async () => {
    const f = windowsFixture(() => ({ ok: true, stdout: "no\r\n", stderr: "" }));
    await f.setup.offer(true);
    expect(f.ran.map((r) => r.cmd)).toEqual([f.kdHook]);
  });
});

describe("ownKdHook", () => {
  const plugin = join("Plugins", "net.streiner.ki-deck.sdPlugin");
  const packaged = join(plugin, "setup", "hooks", "bin", "windows-amd64", "kd-hook.exe");
  const repo = join("Plugins", "hooks", "bin", "windows-amd64", "kd-hook.exe"); // a plugin linked from the repository

  it("takes the package's kd-hook, else the repository's build next to a linked plugin, never ~/.ki-deck's", () => {
    expect(ownKdHook(plugin, "win32", "x64", (p) => p === packaged || p === repo)).toBe(packaged);
    expect(ownKdHook(plugin, "win32", "x64", (p) => p === repo)).toBe(repo);
    expect(ownKdHook(plugin, "win32", "x64", () => false)).toBeUndefined();
    expect(ownKdHook(plugin, "darwin", "arm64", (p) => p.endsWith(join("darwin-arm64", "kd-hook")))).toBe(join(plugin, "setup", "hooks", "bin", "darwin-arm64", "kd-hook"));
  });
});
