// The command line (bin/ki-deck.mjs) against a running bridge, as a user runs it: through its
// launcher, ki-deck.cmd on Windows and ki-deck (sh) elsewhere.

import { execFile } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Bridge, bridgePaths } from "../src/bridge";
import { silentLogger } from "../src/bridge/logger";
import type { RunResult } from "../src/bridge/system";
import { KD_HOOK } from "./support/kd-hook";

// Every call starts cmd.exe and Node (about half a second on Windows).
vi.setConfig({ testTimeout: 60_000 });

const REPO = join(import.meta.dirname, "..");
const home = mkdtempSync(join(tmpdir(), "sdk-cli-"));
const base = join(home, ".ki-deck");
const paths = bridgePaths(base);
const commands: Array<{ cmd: string; args: string[] }> = [];
const bridge = new Bridge({
  version: "test",
  logger: silentLogger,
  paths,
  bins: {},
  isAlive: () => true,
  tickMs: 60_000,
  platform: "darwin",
  run: async (cmd, args): Promise<RunResult> => {
    commands.push({ cmd, args });
    return { ok: true, stdout: "", stderr: "" };
  },
});

/** Runs `ki-deck <args>` the way the installed command does. */
function ki(...args: string[]): Promise<{ code: number; out: string }> {
  const bin = join(base, "bin");
  const env = { ...process.env, HOME: home, USERPROFILE: home, KI_DECK_HOME: base };
  const [file, argv] = process.platform === "win32" ? [process.env.ComSpec ?? "cmd.exe", ["/d", "/c", join(bin, "ki-deck.cmd"), ...args]] : ["/bin/sh", [join(bin, "ki-deck"), ...args]];
  return new Promise((resolve) =>
    execFile(file, argv, { env, timeout: 30_000 }, (err, stdout, stderr) => resolve({ code: err ? Number(err.code ?? 1) : 0, out: `${stdout}${stderr}` })),
  );
}

beforeAll(async () => {
  mkdirSync(join(base, "bin"), { recursive: true });
  copyFileSync(join(REPO, "bin", "ki-deck.mjs"), join(base, "bin", "ki-deck.mjs"));
  copyFileSync(join(REPO, "bin", "ki-deck.cmd"), join(base, "bin", "ki-deck.cmd"));
  copyFileSync(join(REPO, "bin", "ki-deck"), join(base, "bin", "ki-deck"));
  copyFileSync(KD_HOOK, join(base, "bin", process.platform === "win32" ? "kd-hook.exe" : "kd-hook"));
  writeFileSync(paths.config, JSON.stringify({ notifications: { quietHours: "" } }));
  await bridge.start();
});

afterAll(async () => {
  await bridge.stop();
  rmSync(home, { recursive: true, force: true });
});

describe("ki-deck (Node)", () => {
  it("prints its help and fails on an unknown command, with the exit code", async () => {
    expect(await ki("help")).toMatchObject({ code: 0, out: expect.stringContaining("Usage: ki-deck <command>") });
    expect((await ki("nonsense")).code).toBe(1);
  });

  it.skipIf(process.platform === "win32")("ends quietly when its reader stops early, as in `ki-deck status | head -2`", async () => {
    const env = { ...process.env, HOME: home, KI_DECK_HOME: base };
    const stderr = join(home, "status.stderr");
    const status = join(home, "status.code");
    // The reader closes its end before the command writes anything, so every write fails.
    await new Promise<void>((resolve) =>
      execFile("/bin/sh", ["-c", '{ "$0" status 2>"$1"; echo $? >"$2"; } | { exec 0<&-; sleep 1; }', join(base, "bin", "ki-deck"), stderr, status], { env, timeout: 30_000 }, () => resolve()),
    );
    expect(readFileSync(stderr, "utf8")).toBe("");
    expect(readFileSync(status, "utf8").trim()).toBe("0");
  });

  it("switches gates and lockdown through the files kd-hook reads, and the bridge follows", async () => {
    expect((await ki("gate", "shell", "on")).out).toContain("Gate on for shell");
    expect(readFileSync(paths.gated, "utf8")).toBe("shell\n");
    await ki("gate", "mcp", "on");
    expect(readFileSync(paths.gated, "utf8")).toBe("shell\nmcp\n"); // the order the bridge writes too
    await ki("gate", "shell", "off");
    expect(readFileSync(paths.gated, "utf8")).toBe("mcp\n");
    expect((await ki("gate", "nope", "on")).code).toBe(1);
    expect(await ki("profiles", "--offline")).toMatchObject({ code: 1, out: expect.stringContaining("--offline only works with --replace") });

    await ki("lockdown", "on");
    expect(existsSync(paths.lockdown)).toBe(true);
    const status = await ki("status");
    expect(status.out).toMatch(/Gated categories: mcp/);
    expect(status.out).toMatch(/Lockdown: +ON/);
    expect(status.out).toMatch(/Bridge: +running/);
    await ki("lockdown", "off");
    expect(existsSync(paths.lockdown)).toBe(false);
  });

  it("sends a synthetic call through the gate with the installed kd-hook", async () => {
    const result = await ki("test");
    expect(result.code).toBe(0);
    expect(result.out).toContain("Result: allowed (exit 0)"); // shell is not gated
  });

  it("talks to the bridge for deck sessions and the report", async () => {
    const list = await ki("deck", "list");
    expect(list).toMatchObject({ code: 0, out: expect.stringContaining("No deck sessions.") });
    const report = await ki("report", "--days", "3", "--no-open");
    expect(report.code).toBe(0);
    expect(report.out).toContain(join(base, "reports"));
    expect((await ki("report", "--days", "0")).code).toBe(1);
  });

  it("finds the workspace's permissions file by Kiro's key", async () => {
    const workspace = join(home, "shop");
    mkdirSync(workspace);
    const result = await ki("permissions", workspace);
    expect(result.out).toContain("Permissions file: not created yet");
  });

  it("checks that the programs the hook file starts exist", async () => {
    mkdirSync(join(home, ".kiro", "hooks"), { recursive: true });
    const hookFile = join(home, ".kiro", "hooks", "ki-deck.json");
    const missing = process.platform === "win32" ? '"%USERPROFILE%\\.ki-deck\\bin\\missing.exe" observe' : '"$HOME/.ki-deck/bin/missing" observe';
    writeFileSync(hookFile, JSON.stringify({ version: "v1", hooks: [{ action: { type: "command", command: missing.replace("missing", "kd-hook") } }] }));
    const ok = await ki("doctor");
    expect(ok.out).toMatch(/ok +kd-hook test/);
    expect(ok.out).toMatch(/ok +hook file/);
    writeFileSync(hookFile, JSON.stringify({ version: "v1", hooks: [{ action: { type: "command", command: missing.replace("missing", "kd-hook-gone") } }] }));
    const bad = await ki("doctor");
    expect(bad.code).toBe(1);
    expect(bad.out).toContain("the hook file starts programs that do not exist");
  }, 60_000);
});

describe.skipIf(process.platform === "win32")("the launcher (sh)", () => {
  /** Runs `ki-deck help` through `launcher` with no Node.js on the PATH. */
  function help(launcher: string) {
    return new Promise<{ code: number; out: string }>((resolve) =>
      execFile("/bin/sh", [launcher, "help"], { env: { HOME: home, KI_DECK_HOME: base, PATH: "/usr/bin:/bin:/usr/sbin:/sbin" }, timeout: 30_000 }, (err, stdout, stderr) =>
        resolve({ code: err ? Number(err.code ?? 1) : 0, out: `${stdout}${stderr}` }),
      ),
    );
  }

  it("finds the Node.js the plugin noted when none is on the PATH, also through a link", async () => {
    writeFileSync(join(base, "run", "node-path"), `${process.execPath}\n`);
    const links = join(home, "links");
    mkdirSync(links, { recursive: true });
    symlinkSync(join(base, "bin", "ki-deck"), join(links, "ki-deck")); // as ~/.local/bin/ki-deck
    for (const launcher of [join(base, "bin", "ki-deck"), join(links, "ki-deck")]) {
      expect(await help(launcher)).toMatchObject({ code: 0, out: expect.stringContaining("Usage: ki-deck <command>") });
    }
  });

  it("names what is missing when ki-deck.mjs is not next to it", async () => {
    const alone = join(home, "alone");
    mkdirSync(alone, { recursive: true });
    copyFileSync(join(REPO, "bin", "ki-deck"), join(alone, "ki-deck"));
    expect(await help(join(alone, "ki-deck"))).toMatchObject({ code: 1, out: expect.stringContaining("ki-deck.mjs is missing") });
  });
});
