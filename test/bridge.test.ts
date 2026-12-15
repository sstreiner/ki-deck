// End to end: the real kd-hook (a test build, test/global-setup.ts) talks to a running bridge
// over a temporary socket, or a named pipe on Windows. The bridge uses the macOS desktop here
// (its commands are recorded, not run), and kd-hook macOS's rules for IDE and CLI, unless a test
// says otherwise, so these run the same on every OS.

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Bridge, bridgePaths } from "../src/bridge";
import { silentLogger } from "../src/bridge/logger";
import type { RunResult } from "../src/bridge/system";
import { runHook, type HookOptions } from "./support/kd-hook";

const home = mkdtempSync(join(tmpdir(), "sdk-"));
const paths = bridgePaths(home);
const commands: Array<{ cmd: string; args: string[] }> = [];
let clock = 1_000_000;

const bridge = new Bridge({
  version: "test",
  logger: silentLogger,
  paths,
  now: () => clock,
  bins: {},
  isAlive: () => true,
  tickMs: 60_000,
  platform: "darwin",
  run: async (cmd, args): Promise<RunResult> => {
    commands.push({ cmd, args });
    return { ok: true, stdout: "", stderr: "" };
  },
});

function hook(args: string[], event: object, env: Record<string, string> = {}, viaShell = false, options: HookOptions = {}) {
  return runHook(home, args, event, env, { viaShell, ...options });
}

function get(path: string): Promise<unknown> {
  return new Promise((resolve, reject) => {
    request({ socketPath: paths.socket, path }, (res) => {
      let body = "";
      res.on("data", (d) => (body += d));
      res.on("end", () => resolve(JSON.parse(body)));
    })
      .on("error", reject)
      .end();
  });
}

beforeAll(async () => {
  writeFileSync(paths.config, JSON.stringify({ notifications: { quietHours: "", minTurnSeconds: 30 } }));
  await bridge.start();
});

afterAll(async () => {
  await bridge.stop();
  rmSync(home, { recursive: true, force: true });
});

describe("bridge with kd-hook", () => {
  const iterm = { __CFBundleIdentifier: "com.googlecode.iterm2", TERM_PROGRAM: "iTerm.app", ITERM_SESSION_ID: "w0t2p0:UUID-1" };

  it("answers health checks", async () => {
    expect(await get("/v1/health")).toMatchObject({ ok: true, version: "test" });
  });

  it("records where a CLI session runs, including the harness PID", async () => {
    const result = await hook(["observe"], { hook_event_name: "SessionStart", session_id: "cli-1", cwd: "/tmp/shop" }, iterm);
    expect(result).toEqual({ code: 0, stdout: "", stderr: "" });
    expect(bridge.registry.get("cli-1")).toMatchObject({
      workspace: "shop",
      surface: "cli",
      origin: { bundle: "com.googlecode.iterm2", term: "iTerm.app", termSession: "w0t2p0:UUID-1", pid: process.pid },
    });
  });

  it("finds the harness PID when Kiro's sh -c sits in between", async () => {
    await hook(["observe"], { hook_event_name: "SessionStart", session_id: "cli-2", cwd: "/tmp/x" }, iterm, true);
    expect(bridge.registry.get("cli-2")?.origin.pid).toBe(process.pid);
  });

  it("notifies when a long turn finishes", async () => {
    await hook(["observe"], { hook_event_name: "UserPromptSubmit", session_id: "cli-1", cwd: "/tmp/shop" }, iterm);
    clock += 45_000;
    await hook(["observe"], { hook_event_name: "Stop", session_id: "cli-1", cwd: "/tmp/shop" }, iterm);
    await new Promise((r) => setTimeout(r, 50));
    const notification = commands.find((c) => c.cmd === "/usr/bin/osascript");
    expect(notification?.args.slice(2)).toEqual(["Kiro: shop", "Finished after 45s. Waiting for you.", "Glass"]);
    expect(bridge.inbox().map((i) => i.session.id)).toContain("cli-1");
  });

  it("lists sessions without tool summaries", async () => {
    await hook(["observe"], { hook_event_name: "PreToolUse", session_id: "cli-1", tool_name: "execute_bash", tool_input: { command: "echo secret" } }, iterm);
    const list = (await get("/v1/sessions")) as Array<{ id: string }>;
    expect(list.map((s) => s.id).sort()).toEqual(["cli-1", "cli-2"]);
    expect(JSON.stringify(list)).not.toContain("echo secret");
  });

  it("hands waiting gated calls to Kiro's prompt when the plugin stops", async () => {
    writeFileSync(join(home, "gated"), "shell\n");
    const pending = hook(["gate", "shell"], { hook_event_name: "PreToolUse", session_id: "cli-1", tool_name: "execute_bash" });
    for (let i = 0; i < 100 && bridge.approvals.pending().length === 0; i++) await new Promise((r) => setTimeout(r, 20));
    expect(bridge.approvals.pending()).toHaveLength(1);
    bridge.approvals.settleAll({ kind: "ask", reason: "Stream Deck closed. Decide in Kiro.", by: "shutdown" }); // as stop() does
    const result = await pending;
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ hookSpecificOutput: { permissionDecision: "ask" } });
    rmSync(join(home, "gated"));
  });

  it("takes the terminal of kiro-cli 3.x from the TUI above its detached agent process", async () => {
    // The process chain seen live: agent node (no tty) -> bun TUI (ttys002) -> kiro-cli (ttys002).
    // The hook's parent is this test process ("*"), standing in for the agent.
    const procs = {
      "9001": { ppid: 9002, tty: "ttys002", exe: "/Users/me/Library/Application Support/kiro-cli/bun" },
      "9002": { ppid: 9003, tty: "ttys002", exe: "kiro-cli" },
      "*": { ppid: 9001, tty: "??", exe: "/Users/me/Library/Application Support/kiro-cli/node" },
    };
    // Inside Kiro's integrated terminal the agent inherits Kiro's bundle ID: still a CLI session.
    await hook(["observe"], { hook_event_name: "SessionStart", session_id: "cli-kiro-term", cwd: "/tmp/shop" }, { __CFBundleIdentifier: "dev.kiro.desktop", TERM_PROGRAM: "kiro" }, false, { procs });
    expect(bridge.registry.get("cli-kiro-term")).toMatchObject({
      surface: "cli",
      origin: { tty: "ttys002", bundle: "dev.kiro.desktop", pid: process.pid, ancestors: [process.pid, 9001, 9002, 9003] },
    });
    // Terminal.app: the tab is found by this tty.
    await hook(["observe"], { hook_event_name: "SessionStart", session_id: "cli-terminal", cwd: "/tmp/shop" }, { __CFBundleIdentifier: "com.apple.Terminal", TERM_PROGRAM: "Apple_Terminal" }, false, { procs });
    expect(bridge.registry.get("cli-terminal")?.origin.tty).toBe("ttys002");
  });

  it("tells a Kiro IDE chat from kiro-cli by the harness executable where there are no bundle IDs", async () => {
    // Windows: the IDE's agent runs inside Kiro.exe, which starts hooks through cmd.exe.
    const windows: HookOptions = { originOS: "windows", procs: { "*": { ppid: 7000, exe: "Kiro.exe" }, "7000": { ppid: 1, exe: "explorer.exe" } } };
    await hook(["observe"], { hook_event_name: "SessionStart", session_id: "win-ide", cwd: "C:\\Users\\me\\shop" }, {}, false, windows);
    expect(bridge.registry.get("win-ide")).toMatchObject({ surface: "ide", workspace: "shop", origin: { bundle: "dev.kiro.desktop", pid: process.pid } });
    // kiro-cli in Kiro's integrated terminal: CLI, in that Kiro window.
    const cli: HookOptions = { originOS: "windows", procs: { "*": { ppid: 7001, exe: "kiro-cli.exe" }, "7001": { ppid: 7002, exe: "pwsh.exe" } } };
    await hook(["observe"], { hook_event_name: "SessionStart", session_id: "win-cli", cwd: "C:\\Users\\me\\shop" }, { TERM_PROGRAM: "kiro" }, false, cli);
    expect(bridge.registry.get("win-cli")).toMatchObject({ surface: "cli", origin: { bundle: "dev.kiro.desktop", ancestors: [process.pid, 7001, 7002] } });
    for (const id of ["win-ide", "win-cli"]) bridge.registry.dismiss(id);
  });

  it("keeps sessions whose process still runs when Stream Deck reports that Kiro quit", async () => {
    await hook(["observe"], { hook_event_name: "SessionStart", session_id: "ide-1", cwd: "/tmp/app" }, { __CFBundleIdentifier: "dev.kiro.desktop" });
    expect(bridge.registry.get("ide-1")?.origin.bundle).toBe("dev.kiro.desktop");
    bridge.applicationTerminated("dev.kiro.desktop");
    expect(bridge.registry.get("ide-1")).toBeDefined();
  });

  it("focuses an iTerm2 session with AppleScript and acknowledges it", async () => {
    commands.length = 0;
    expect(await bridge.focus("cli-1")).toBe(true);
    expect(commands[0]?.cmd).toBe("/usr/bin/osascript");
    expect(commands[0]?.args.at(-1)).toBe("UUID-1");
  });
  it("reports usage as unavailable without a Kiro window or kiro-cli", async () => {
    expect(await bridge.usage.refresh()).toBe(false);
    expect(bridge.usage.state.error).toBe("open a Kiro window (companion 0.9.0 or later) or install kiro-cli");
    expect(await get("/v1/health")).not.toHaveProperty("usage");
  });
});

describe("bridge usage", () => {
  // The gate test sends no observe event, so its tool call is not counted. Seven sessions: two
  // iTerm2, the two kiro-cli 3.x terminal ones, the two Windows ones and the IDE one.
  const sofar = { sessions: 7, prompts: 1, turns: 1, toolCalls: 1 };

  it("counts today's activity live, as the ledger records it", () => {
    expect(bridge.today.value).toMatchObject(sofar);
  });

  it("uses the fetcher it is given, and a new bridge starts from today's ledger file", async () => {
    const fetched = { plan: "Pro", credits: { used: 10, limit: 100, percent: 10, overageCharges: 0, currency: "USD" }, overagesEnabled: false, managedByAdmin: false };
    const b = new Bridge({ version: "test", logger: silentLogger, paths, now: () => clock, bins: {}, isAlive: () => true, fetchUsage: async () => fetched });
    expect(await b.usage.refresh()).toBe(true);
    expect(b.usage.state.snapshot).toEqual(fetched);
    await b.today.load();
    expect(b.today.value).toMatchObject(sofar);
  });

  it("reads the refresh intervals from config, with floors", () => {
    expect(bridge.usageTiming()).toEqual({ activeMs: 15_000, idleMs: 600_000 });
  });
});

describe("holding a session key", () => {
  // Straight into the registry, so the activity counts above stay as they are.
  const ide = { surface: "ide", bundle: "dev.kiro.desktop", term: "", termSession: "", tmuxPane: "", tty: "", pid: process.pid } as const;
  const event = (hook_event_name: string) => ({ hook_event_name, session_id: "ide-hold", cwd: "/tmp/app" });

  it("marks a finished turn seen first, then removes the session until its next event", () => {
    bridge.registry.ingest(event("UserPromptSubmit"), ide, clock);
    expect(bridge.clear("ide-hold")).toBe("busy"); // working: it would come straight back
    bridge.registry.ingest(event("Stop"), ide, clock + 1_000);
    expect(bridge.clear("ide-hold")).toBe("acknowledged");
    expect(bridge.clear("ide-hold")).toBe("dismissed");
    expect(bridge.registry.get("ide-hold")).toBeUndefined();
    expect(bridge.clear("ide-hold")).toBe("gone");

    bridge.registry.ingest(event("UserPromptSubmit"), ide, clock + 2_000);
    expect(bridge.registry.get("ide-hold")?.state).toBe("working");
    bridge.registry.dismiss("ide-hold");
  });

  it("marks a finished turn seen on a press even when no window can be raised, so the Inbox moves on", async () => {
    // A terminal ki-deck knows nothing about: no plan raises it on any OS.
    const bare = { ...ide, surface: "cli", bundle: "" } as const;
    const ev = (hook_event_name: string) => ({ hook_event_name, session_id: "cli-bare", cwd: "/tmp/app" });
    bridge.registry.ingest(ev("UserPromptSubmit"), bare, clock);
    bridge.registry.ingest(ev("Stop"), bare, clock + 1_000);
    const waiting = () => bridge.inbox().some((i) => i.session.id === "cli-bare");
    expect(waiting()).toBe(true);
    expect(await bridge.focus("cli-bare")).toBe(false); // the key says "could not focus"
    expect(waiting()).toBe(false);
    bridge.registry.dismiss("cli-bare");
  });
});
