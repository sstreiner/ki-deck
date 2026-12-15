// The companion -> bridge -> deck flow end to end: BridgeLink posts a native permission ask the
// way the companion observed it from Kiro's hub, the bridge merges it into the same approval
// queue the gate uses, and decide()/lockdown settle it. The reply is what the companion then
// answers Kiro with. The hub side (parsing, responding) is covered in companion.test.ts.

import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Bridge, bridgePaths, LOCKDOWN_REASON } from "../src/bridge";
import { CompanionRoutes, type CompanionRoutesDeps } from "../src/bridge/companion-routes";
import { Companions, type CompanionCommand, type CompanionInfo } from "../src/bridge/companions";
import { silentLogger } from "../src/bridge/logger";
import { kiroWorkspaceKey } from "../src/bridge/paths";
import type { RunResult } from "../src/bridge/system";
import { parseUsage, UsageClient } from "../src/bridge/usage";
import type { PermissionAsk } from "../src/companion/ask";
import { BridgeLink } from "../src/companion/bridge-link";

const home = mkdtempSync(join(tmpdir(), "sdk-companion-bridge-"));
const paths = bridgePaths(home);
const kiroSessionsDir = join(home, "kiro-sessions");
const commands: Array<{ cmd: string; args: string[] }> = [];

const bridge = new Bridge({
  version: "test",
  logger: silentLogger,
  paths,
  kiroSessionsDir,
  bins: {},
  isAlive: () => true,
  tickMs: 50, // prompt-only sessions leave on the tick after their prompt
  platform: "darwin",
  run: async (cmd, args): Promise<RunResult> => {
    commands.push({ cmd, args });
    return { ok: true, stdout: "", stderr: "" };
  },
});

const link = new BridgeLink(paths.socket, paths.key);

/** An IDE chat as kd-hook reports it. */
const IDE = { surface: "ide" as const, bundle: "dev.kiro.desktop", term: "", termSession: "", tmuxPane: "", tty: "", pid: 4321 };

const OPTIONS = [
  { optionId: "accept", name: "Allow", kind: "allow_once" },
  { optionId: "reject", name: "Deny", kind: "reject_once" },
];

const writeAsk = (toolCallId: string): PermissionAsk => ({
  sessionId: "sess_1",
  toolCallId,
  consentRound: 1,
  title: "Write File",
  toolId: "fs_write",
  capability: "fs_write",
  resource: "/Users/me/shop/src/app.ts",
  workspaceRoot: "/Users/me/shop",
  paths: ["/Users/me/shop/src/app.ts"],
  options: OPTIONS,
});

const shellAsk = (toolCallId: string): PermissionAsk => ({
  sessionId: "sess_1",
  toolCallId,
  consentRound: 1,
  title: "npm install left-pad",
  toolId: "run_command",
  capability: "shell",
  command: "npm install left-pad",
  workspaceRoot: "/Users/me/shop",
  paths: [],
  options: OPTIONS,
});

function health(): Promise<{ noHooks?: string[] }> {
  return new Promise((resolve, reject) => {
    request({ socketPath: paths.socket, path: "/v1/health" }, (res) => {
      let body = "";
      res.on("data", (d) => (body += d));
      res.on("end", () => resolve(JSON.parse(body)));
    })
      .on("error", reject)
      .end();
  });
}

/** One observed hook event, as kd-hook posts it from an IDE chat. Resolves the status code. */
function postHook(event: object): Promise<number | undefined> {
  const body = JSON.stringify(event);
  return new Promise((resolve, reject) => {
    request(
      {
        socketPath: paths.socket,
        path: "/v1/hook",
        method: "POST",
        headers: { "content-type": "application/json", "x-kd-mode": "observe", "x-kd-surface": "ide", "x-kd-bundle": "dev.kiro.desktop" },
      },
      (res) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode));
      },
    )
      .on("error", reject)
      .end(body);
  });
}

async function waitFor<T>(probe: () => T | undefined, ms = 3000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const value = probe();
    if (value !== undefined) return value;
    if (Date.now() > end) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 20));
  }
}

beforeAll(async () => {
  mkdirSync(join(home, "run"), { recursive: true, mode: 0o700 });
  writeFileSync(paths.config, JSON.stringify({ notifications: { quietHours: "" }, ledger: { storeRaw: true }, deck: { models: ["auto"] } }));
  await bridge.start();
});

afterAll(async () => {
  link.close();
  await bridge.stop();
  rmSync(home, { recursive: true, force: true });
});

/** What a Kiro window's agent returns for `_kiro/account/getUsage` (the same handler as kiro-cli's). */
const GET_USAGE = {
  success: true,
  message: "Plan: KIRO PRO | 1 usage breakdowns",
  data: {
    planName: "KIRO PRO",
    billingCycleReset: "2027-01-01",
    overagesEnabled: false,
    isEnterprise: false,
    usageBreakdowns: [{ resourceType: "CREDIT", used: 250, limit: 1000, percentage: 25, overageCharges: 0, currency: "USD", hasLimit: true }],
  },
};

/** A companion's command stream on `bridgeLink`, with the usage commands it received. */
async function openWindow(bridgeLink: BridgeLink, hello: CompanionInfo) {
  const received: CompanionCommand[] = [];
  let opened = false;
  const close = bridgeLink.commands(hello, { onOpen: () => void (opened = true), onCommand: (c) => void received.push(c), onClose: () => undefined });
  await waitFor(() => (opened ? true : undefined));
  const answered = { usage: 0, "copilot-usage": 0 };
  /** Waits for the next usage (or Copilot usage) command and posts `result` for it. */
  const answer = async (result: { ok: boolean; result?: unknown; error?: string }, kind: "usage" | "copilot-usage" = "usage") => {
    const command = await waitFor(() => received.filter((c) => c.kind === kind)[answered[kind]]);
    answered[kind]++;
    return bridgeLink.usageResult(hello.pid, (command as { requestId: string }).requestId, result);
  };
  return { received, close, answer };
}

const healthOf = (socketPath: string) =>
  new Promise<Record<string, unknown>>((resolve, reject) => {
    request({ socketPath, path: "/v1/health" }, (res) => {
      let body = "";
      res.on("data", (d) => (body += d));
      res.on("end", () => resolve(JSON.parse(body)));
    })
      .on("error", reject)
      .end();
  });

describe("credits through a Kiro window", () => {
  it("asks the newest window that can report usage, and the next one when it cannot", async () => {
    const older = await openWindow(link, { pid: 6101, version: "0.9.0", folders: ["/Users/me/shop"], features: ["usage"] });
    const old = await openWindow(link, { pid: 6102, version: "0.8.0", folders: ["/Users/me/shop"] }); // knows no usage command
    const newest = await openWindow(link, { pid: 6103, version: "0.9.0", folders: ["/Users/me/garden"], features: ["usage"] });
    await waitFor(() => (bridge.companions.list().length === 3 ? true : undefined));

    const first = bridge.usage.refresh();
    expect(await newest.answer({ ok: true, result: GET_USAGE })).toBe(true);
    expect(await first).toBe(true);
    expect(bridge.usage.state.snapshot).toMatchObject({ plan: "Pro", credits: { used: 250, limit: 1000, percent: 25 } });
    expect((await healthOf(paths.socket)).usageSource).toBe("kiro");
    expect(older.received).toEqual([]);

    // Not signed in there: Kiro answers success false, so the older window is asked too.
    const second = bridge.usage.refresh();
    await newest.answer({ ok: true, result: { success: false, message: "Not logged in" } });
    expect(await link.usageResult(6103, "usage-00000000-0000-0000-0000-000000000000", { ok: true })).toBe(false); // nothing pending under that ID
    await older.answer({ ok: true, result: GET_USAGE });
    expect(await second).toBe(true);
    expect(old.received).toEqual([]);

    // A window whose hub is down says so at once; with no other window and no kiro-cli, that is the error.
    newest.close();
    old.close();
    await waitFor(() => (bridge.companions.list().length === 1 ? true : undefined));
    const third = bridge.usage.refresh();
    const command = await waitFor(() => older.received[1]);
    expect(await link.usageResult(6103, (command as { requestId: string }).requestId, { ok: true, result: GET_USAGE })).toBe(false); // the wrong window
    await link.usageResult(6101, (command as { requestId: string }).requestId, { ok: false, error: "Kiro agent hub is not connected" });
    expect(await third).toBe(false);
    expect(bridge.usage.state.error).toBe("Kiro agent hub is not connected");
    expect(bridge.usage.state.snapshot?.plan).toBe("Pro"); // the last snapshot stays

    older.close();
    await waitFor(() => (bridge.companions.list().length === 0 ? true : undefined));
    expect(await bridge.usage.refresh()).toBe(false);
    expect(bridge.usage.state.error).toContain("open a Kiro window");
  });

  it("falls back to kiro-cli when no window can answer, and leaves it alone when one does", async () => {
    const cliHome = mkdtempSync(join(tmpdir(), "sdk-usage-fallback-"));
    const cliPaths = bridgePaths(cliHome);
    writeFileSync(cliPaths.config, JSON.stringify({ notifications: { quietHours: "" } }));
    const cliBridge = new Bridge({ version: "test", logger: silentLogger, paths: cliPaths, bins: { kiroCli: join(cliHome, "kiro-cli") }, isAlive: () => true, platform: "darwin" });
    const kiroCli = vi.spyOn(UsageClient.prototype, "fetch").mockImplementation(async () => parseUsage({ ...GET_USAGE, data: { ...GET_USAGE.data, planName: "KIRO PRO MAX" } }));
    const cliLink = new BridgeLink(cliPaths.socket, cliPaths.key);
    await cliBridge.start();
    try {
      expect(await cliBridge.usage.refresh()).toBe(true); // no window at all
      expect(kiroCli).toHaveBeenCalledTimes(1);
      expect((await healthOf(cliPaths.socket)).usageSource).toBe("kiro-cli");

      const win = await openWindow(cliLink, { pid: 7101, version: "0.9.0", folders: ["/Users/me/shop"], features: ["usage"] });
      const viaWindow = cliBridge.usage.refresh();
      await win.answer({ ok: true, result: GET_USAGE });
      expect(await viaWindow).toBe(true);
      expect(kiroCli).toHaveBeenCalledTimes(1); // the window answered, kiro-cli was not asked
      expect(cliBridge.usage.state.snapshot?.plan).toBe("Pro");
      expect((await healthOf(cliPaths.socket)).usageSource).toBe("kiro");

      const fallback = cliBridge.usage.refresh();
      await win.answer({ ok: false, error: "Kiro agent hub is not connected" });
      expect(await fallback).toBe(true);
      expect(kiroCli).toHaveBeenCalledTimes(2);
      expect(cliBridge.usage.state.snapshot?.plan).toBe("Pro Max");
      win.close();
    } finally {
      kiroCli.mockRestore();
      cliLink.close();
      await cliBridge.stop();
      rmSync(cliHome, { recursive: true, force: true });
    }
  });
});

describe("Copilot's limits through a VS Code window", () => {
  const VSCODE = { version: "0.11.0", folders: [], features: ["copilot-usage" as const], app: "vscode" as const };
  /** The parts of `/copilot_internal/user` a companion in VS Code posts (copilot.ts). */
  const QUOTA = {
    login: "me",
    copilot_plan: "business",
    token_based_billing: true,
    quota_reset_date: "2027-01-01",
    quota_snapshots: { premium_interactions: { entitlement: 22000, credits_used: 4400, unlimited: false, token_based_billing: true } },
  };

  it("reads the quota from the newest VS Code window, and lists it in /v1/health", async () => {
    const kiro = await openWindow(link, { pid: 6201, version: "0.10.0", folders: ["/Users/me/shop"], features: ["usage", "claude-session"] });
    const older = await openWindow(link, { pid: 6202, ...VSCODE });
    const newest = await openWindow(link, { pid: 6203, ...VSCODE });
    await waitFor(() => (bridge.companions.list().length === 3 ? true : undefined));

    const read = bridge.limitMonitors.copilot.refresh();
    expect(await newest.answer({ ok: true, result: QUOTA }, "copilot-usage")).toBe(true);
    expect(await read).toBe(true);
    expect(bridge.limitsOf("copilot").limits).toMatchObject({ plan: "Business", windows: [{ label: "AI credits", used: 44, limit: 220, percent: 20 }] });
    // Nothing on this deck has seen Copilot: the window may not ask the user for the sign-in.
    expect(newest.received).toEqual([{ kind: "copilot-usage", requestId: expect.stringMatching(/^usage-/), ask: false }]);
    expect(older.received).toEqual([]);
    expect(kiro.received).toEqual([]);
    const health = await healthOf(paths.socket);
    expect(health.copilotSource).toBe("vscode");
    expect(health.companions).toEqual([
      { host: 6201, version: "0.10.0" },
      { host: 6202, version: "0.11.0", app: "vscode" },
      { host: 6203, version: "0.11.0", app: "vscode" },
    ]);

    // An answer that says no is the answer of every window (one sign-in, one OK): the older one
    // is not asked the same question.
    const refused = bridge.limitMonitors.copilot.refresh();
    await newest.answer({ ok: false, error: "waiting for your OK in VS Code to read Copilot's limits with your GitHub sign-in" }, "copilot-usage");
    expect(await refused).toBe(false);
    expect(bridge.limitsOf("copilot").error).toContain("waiting for your OK in VS Code");
    expect(older.received).toEqual([]);

    // A window that goes away without answering hands the request on.
    const handedOn = bridge.limitMonitors.copilot.refresh();
    await waitFor(() => (newest.received.length === 3 ? true : undefined));
    newest.close();
    await older.answer({ ok: true, result: QUOTA }, "copilot-usage");
    expect(await handedOn).toBe(true);
    older.close();
    kiro.close();
    await waitFor(() => (bridge.companions.list().length === 0 ? true : undefined));
  });

  it("never sends a VS Code window a session's commands, even for a folder it has open", () => {
    const companions = new Companions();
    const toKiro: CompanionCommand[] = [];
    const toVsCode: CompanionCommand[] = [];
    const removeKiro = companions.add({ pid: 3001, version: "0.10.0", folders: ["/work"], features: ["usage", "claude-session"] }, (l) => toKiro.push(JSON.parse(l)));
    const removeVsCode = companions.add({ pid: 3002, version: "0.11.0", folders: ["/work/api"], features: ["copilot-usage"], app: "vscode" }, (l) => toVsCode.push(JSON.parse(l)));
    expect(companions.send("s1", "/work/api", { kind: "focus", sessionId: "s1" })).toBe(true);
    expect(toKiro).toEqual([{ kind: "focus", sessionId: "s1" }]);
    expect(companions.claim(3002, "s1")).toBe(false); // a VS Code window cannot own a session
    expect(companions.listKiro().map((c) => c.pid)).toEqual([3001]);
    removeKiro();
    expect(companions.send("s2", "/work/api", { kind: "focus", sessionId: "s2" })).toBe(false);
    expect(companions.supports("s2", "/work/api", "copilot-usage")).toBe(false);
    expect(companions.canReportUsage()).toBe(false);
    expect(companions.canReportCopilotUsage()).toBe(true);
    expect(toVsCode).toEqual([]);
    removeVsCode();
  });

  it("asks the bridge to read again when a VS Code window connects", () => {
    let nudged = 0;
    const routes = new CompanionRoutes({ companions: new Companions(), log: silentLogger, changed: () => undefined, copilotWindow: () => void nudged++ } as unknown as CompanionRoutesDeps);
    const closeKiro = routes.connect({ pid: 3101, version: "0.10.0", folders: [], features: ["usage"] }, () => undefined);
    expect(nudged).toBe(0);
    const closeVsCode = routes.connect({ pid: 3102, ...VSCODE }, () => undefined);
    expect(nudged).toBe(1);
    expect(routes.connect({ pid: 3103, version: "0.11.0", folders: [], app: "other" }, () => undefined)).toBeDefined(); // an unknown app is a Kiro window
    closeKiro?.();
    closeVsCode?.();
  });
});

describe("companion setting ownership", () => {
  it("rejects an in-flight write when the session moves to another window", async () => {
    const companions = new Companions();
    const sent: CompanionCommand[] = [];
    const removeFirst = companions.add({ pid: 1001, version: "test", folders: ["/workspace"] }, (line) => sent.push(JSON.parse(line)));
    const removeSecond = companions.add({ pid: 1002, version: "test", folders: ["/workspace"] }, () => undefined);
    companions.claim(1001, "sess_move");
    const pending = companions.requestConfig("sess_move", "model", "auto");
    expect(sent[0]).toMatchObject({ kind: "set_config", sessionId: "sess_move" });

    companions.claim(1002, "sess_move");
    await expect(pending).rejects.toThrow("another window");
    expect(companions.settleConfig(1001, (sent[0] as Extract<CompanionCommand, { kind: "set_config" }>).requestId, { ok: true })).toBe(false);
    removeSecond();
    removeFirst();
  });
});

describe("companion asks through the bridge", () => {
  it("holds a native write prompt until Allow, then tells the companion to allow", async () => {
    const pending = link.ask(writeAsk("toolu_write_1"));
    const approval = await waitFor(() => bridge.targetApproval());
    expect(approval).toMatchObject({ sessionId: "sess_1", workspace: "shop", category: "write", toolName: "fs_write" });
    expect(approval.summary).toBe("src/app.ts");

    expect(bridge.decide(approval.id, "allow", { by: "mobile" })).toBe(true);
    expect(await pending).toEqual({ kind: "allow" });
    expect(bridge.approvals.pending()).toHaveLength(0);
  });

  it("maps a preset deny reason into the answer the agent sees", async () => {
    const pending = link.ask(shellAsk("toolu_shell_1"));
    const approval = await waitFor(() => bridge.targetApproval());
    expect(approval).toMatchObject({ category: "shell", toolName: "run_command" });
    expect(approval.summary).toBe("npm install left-pad");

    expect(bridge.decide(approval.id, "deny", { by: "mobile", reasonIndex: 0 })).toBe(true);
    const decision = await pending;
    expect(decision?.kind).toBe("deny");
    expect(decision?.reason).toContain("Explain your plan first");
  });

  it("leaves the prompt to Kiro when the deck decides in Kiro", async () => {
    const pending = link.ask(writeAsk("toolu_write_2"));
    const approval = await waitFor(() => bridge.targetApproval());
    expect(bridge.decide(approval.id, "ask", { by: "mobile" })).toBe(true);
    expect(await pending).toMatchObject({ kind: "ask" }); // the companion ignores "ask" and leaves Kiro's dialog
  });

  it("answers nothing when Kiro resolves the ask itself", async () => {
    const ask = shellAsk("toolu_shell_2");
    const pending = link.ask(ask);
    await waitFor(() => bridge.targetApproval());
    link.cancel(ask.toolCallId, ask.consentRound); // Kiro's own dialog answered it
    expect(await pending).toBeUndefined();
    await waitFor(() => (bridge.approvals.pending().length === 0 ? true : undefined));
  });

  it("shows a prompt from a session the hooks never reported, and drops it with the prompt", async () => {
    const pending = link.ask({ ...writeAsk("toolu_write_4"), sessionId: "sess_nohooks" });
    const approval = await waitFor(() => bridge.targetApproval());
    expect(bridge.inbox().map((i) => `${i.session.id}:${i.attention.kind}`)).toContain("sess_nohooks:approval");
    expect(bridge.sessionAt(0)).toMatchObject({ id: "sess_nohooks", workspace: "shop", surface: "ide", promptOnly: true });
    expect(bridge.clear("sess_nohooks")).toBe("busy"); // its approval keeps its key

    expect(bridge.decide(approval.id, "allow", { by: "mobile" })).toBe(true);
    expect(await pending).toEqual({ kind: "allow" });
    await waitFor(() => (bridge.registry.get("sess_nohooks") ? undefined : true));
  });

  it("reports workspaces whose chats send no hook events until one arrives", async () => {
    const ask = { ...writeAsk("toolu_write_5"), sessionId: "sess_garden", workspaceRoot: "/Users/me/garden", resource: "/Users/me/garden/a.ts", paths: ["/Users/me/garden/a.ts"] };
    const pending = link.ask(ask);
    const approval = await waitFor(() => bridge.targetApproval());
    expect((await health()).noHooks).toContain("garden");
    bridge.decide(approval.id, "allow", { by: "mobile" });
    await pending;
    await waitFor(() => (bridge.registry.get("sess_garden") ? undefined : true));
    expect((await health()).noHooks).toContain("garden"); // still reported after the prompt left the deck

    expect(await postHook({ hook_event_name: "UserPromptSubmit", session_id: "sess_garden", cwd: "/Users/me/garden" })).toBe(204);
    expect((await health()).noHooks).not.toContain("garden");
    bridge.registry.removeWhere((s) => s.id === "sess_garden", "dismissed");
  });

  it("denies a native ask under lockdown without queuing it", async () => {
    await bridge.setLockdown(true);
    expect(await link.ask(writeAsk("toolu_write_3"))).toEqual({ kind: "deny", reason: LOCKDOWN_REASON });
    expect(bridge.approvals.pending()).toHaveLength(0);
    await bridge.setLockdown(false);
  });

  it("takes context use only for sessions on the deck", async () => {
    bridge.registry.ingest({ hook_event_name: "UserPromptSubmit", session_id: "sess_ctx", cwd: "/Users/me/shop" }, IDE, Date.now());
    expect(await link.context(4242, "sess_ctx", 41.26)).toBe(true);
    expect(bridge.registry.get("sess_ctx")?.contextPercent).toBe(41.3);
    expect(await link.context(4242, "sess_unknown", 10)).toBe(false);
    expect(bridge.registry.get("sess_unknown")).toBeUndefined();
  });

  it("reads an IDE session's settings, then enables changes after the hub probe", async () => {
    const workspace = join(home, "live-shop");
    const sessionId = "sess_live-settings";
    mkdirSync(workspace, { recursive: true });
    const canonicalWorkspace = realpathSync.native(workspace); // as the bridge resolves it (ide-settings.test.ts)
    const hash = kiroWorkspaceKey(canonicalWorkspace);
    const sessionDir = join(kiroSessionsDir, hash, sessionId);
    mkdirSync(sessionDir, { recursive: true });
    const sessionJson = join(sessionDir, "session.json");
    writeFileSync(
      sessionJson,
      JSON.stringify({ id: sessionId, workspacePaths: [canonicalWorkspace], modelId: "gpt-5.6-sol", effortLevel: "xhigh", autopilot: true, contextSnapshotModelDisplay: { display: "GPT 5.6 Sol" } }),
    );
    bridge.registry.ingest({ hook_event_name: "SessionStart", session_id: sessionId, cwd: workspace }, IDE, Date.now());

    const received: CompanionCommand[] = [];
    let opened = false;
    const close = link.commands(
      { pid: 4242, version: "0.5.0", folders: [workspace] },
      { onOpen: () => void (opened = true), onCommand: (command) => void received.push(command), onClose: () => undefined },
    );
    await waitFor(() => (opened ? true : undefined));
    bridge.companions.claim(4242, sessionId);
    expect(await bridge.focus(sessionId)).toBe(true);
    await waitFor(() => (bridge.settingsTarget()?.model?.value === "gpt-5.6-sol" ? true : undefined));
    expect(bridge.settingsTarget()).toMatchObject({ effort: "xhigh", autopilot: true, writableSettings: [] });

    const probe = (await waitFor(() => received.find((command) => command.kind === "set_config"))) as Extract<(typeof received)[number], { kind: "set_config" }>;
    const options = (effort: string, autopilot = "on") => [
      { type: "select", id: "model", currentValue: "gpt-5.6-sol", options: [{ value: "auto", name: "Auto" }, { value: "gpt-5.6-sol", name: "GPT 5.6 Sol" }] },
      { type: "select", id: "effortLevel", currentValue: effort, options: [{ value: "high", name: "High" }, { value: "xhigh", name: "Extra high" }] },
      { type: "select", id: "autopilot", currentValue: autopilot, options: [{ value: "on", name: "Autopilot" }, { value: "off", name: "Supervised" }] },
    ];
    await link.configResult(4242, probe.requestId, { ok: true, configOptions: options("xhigh") });
    await waitFor(() => (bridge.settingsTarget()?.writableSettings.length === 3 ? true : undefined));

    const changed = bridge.settingsSet("effortLevel", "high", sessionId);
    const command = (await waitFor(() => received.filter((item) => item.kind === "set_config")[1])) as Extract<(typeof received)[number], { kind: "set_config" }>;
    await link.configResult(4242, command.requestId, { ok: true, configOptions: options("high") });
    expect(await changed).toMatchObject({ effort: "high", writableSettings: ["model", "effortLevel", "autopilot"] });
    expect(JSON.parse(readFileSync(sessionJson, "utf8")).effortLevel).toBe("xhigh"); // bridge never writes Kiro's file

    const supervised = bridge.settingsSet("autopilot", "off", sessionId);
    const restored = bridge.settingsSet("autopilot", "on", sessionId);
    const firstAutonomy = (await waitFor(() => received.filter((item) => item.kind === "set_config")[2])) as Extract<(typeof received)[number], { kind: "set_config" }>;
    expect(received.filter((item) => item.kind === "set_config")).toHaveLength(3); // the second write waits for the first
    await link.configResult(4242, firstAutonomy.requestId, { ok: true, configOptions: options("high", "off") });
    expect(await supervised).toMatchObject({ autopilot: false });
    const secondAutonomy = (await waitFor(() => received.filter((item) => item.kind === "set_config")[3])) as Extract<(typeof received)[number], { kind: "set_config" }>;
    await link.configResult(4242, secondAutonomy.requestId, { ok: true, configOptions: options("high", "on") });
    expect(await restored).toMatchObject({ autopilot: true });

    bridge.ideSettings.applyConfigOptions(sessionId, [
      ...options("high").slice(0, 2),
      { type: "select", id: "autopilot", currentValue: "on", options: [{ value: "on", name: "Autopilot" }] },
    ]);
    await expect(bridge.settingsSet("autopilot", "off", sessionId)).rejects.toThrow("not a autopilot Kiro offers");

    bridge.ideSettings.applyConfigOptions(sessionId, options("high"));
    const firstOwnerWrite = bridge.settingsSet("effortLevel", "xhigh", sessionId);
    const staleQueuedWrite = bridge.settingsSet("effortLevel", "high", sessionId);
    const firstRejected = expect(firstOwnerWrite).rejects.toThrow("another window");
    const queuedRejected = expect(staleQueuedWrite).rejects.toThrow("changed windows");
    await waitFor(() => received.filter((item) => item.kind === "set_config")[4]);
    const secondReceived: CompanionCommand[] = [];
    let secondOpened = false;
    const closeSecond = link.commands(
      { pid: 5252, version: "0.5.0", folders: [workspace] },
      { onOpen: () => void (secondOpened = true), onCommand: (command) => void secondReceived.push(command), onClose: () => undefined },
    );
    await waitFor(() => (secondOpened ? true : undefined));
    expect(await link.context(5252, sessionId, 20)).toBe(true); // ownership transfers while two writes wait
    await firstRejected;
    await queuedRejected;
    const newOwnerProbe = (await waitFor(() => secondReceived.find((item) => item.kind === "set_config"))) as Extract<CompanionCommand, { kind: "set_config" }>;
    expect(newOwnerProbe).toMatchObject({ configId: "model", value: "gpt-5.6-sol" });
    await link.configResult(5252, newOwnerProbe.requestId, { ok: true, configOptions: options("high") });
    await waitFor(() => (bridge.settingsTarget()?.writableSettings.length === 3 ? true : undefined));

    closeSecond();
    close();
    await waitFor(() => (bridge.companions.list().length === 0 ? true : undefined));
  });

  it("asks the window's companion to show the chat or terminal of a pressed Session key", async () => {
    const lines: unknown[] = [];
    let opened = false;
    let closedWith = "";
    const close = link.commands(
      { pid: 4242, version: "0.4.0", folders: ["/Users/me/shop"] },
      { onOpen: () => void (opened = true), onCommand: (c) => void lines.push(c), onClose: (r) => void (closedWith = r) },
    );
    await waitFor(() => (opened && bridge.companions.list().length === 1 ? true : undefined));
    const other = link.commands({ pid: 5151, version: "0.4.0", folders: ["/Users/me/other"] }, { onOpen: () => undefined, onCommand: (c) => void lines.push({ wrong: c }), onClose: () => undefined });
    await waitFor(() => (bridge.companions.list().length === 2 ? true : undefined));

    bridge.registry.ingest({ hook_event_name: "UserPromptSubmit", session_id: "sess_ctx", cwd: "/Users/me/shop" }, IDE, Date.now());
    commands.length = 0;
    expect(await bridge.focus("sess_ctx")).toBe(true);
    expect(bridge.settingsTarget()).toMatchObject({ id: "sess_ctx", metadataAvailable: false });
    expect(bridge.settingsModels()).toEqual([]); // selected session with unavailable metadata stays blank despite configured model slots
    expect(commands[0]).toEqual({ cmd: "/usr/bin/open", args: ["-b", "dev.kiro.desktop", "/Users/me/shop"] }); // raises the window
    await waitFor(() => (lines.length ? true : undefined));
    expect(lines).toEqual([{ kind: "focus", sessionId: "sess_ctx" }]); // then the window shows the chat

    // kiro-cli in Kiro's integrated terminal: the window whose folder holds it brings that terminal forward.
    const CLI_IN_KIRO = { ...IDE, surface: "cli" as const, tty: "ttys009", pid: 777 };
    bridge.registry.ingest({ hook_event_name: "UserPromptSubmit", session_id: "cli_1", cwd: "/Users/me/shop/api" }, CLI_IN_KIRO, Date.now());
    expect(await bridge.focus("cli_1")).toBe(true);
    expect(bridge.settingsTarget()?.id).toBe("sess_ctx"); // CLI focus does not discard the IDE/deck settings target
    await waitFor(() => (lines.length === 2 ? true : undefined));
    expect(lines[1]).toEqual({ kind: "terminal", tty: "ttys009" });

    // Windows has no ttys: the companion finds the terminal by its shell among kiro-cli's ancestors.
    const CLI_ON_WINDOWS = { ...IDE, surface: "cli" as const, tty: "", pid: 888, ancestors: [888, 777, 666] };
    bridge.registry.ingest({ hook_event_name: "UserPromptSubmit", session_id: "cli_2", cwd: "/Users/me/shop/web" }, CLI_ON_WINDOWS, Date.now());
    expect(await bridge.focus("cli_2")).toBe(true);
    await waitFor(() => (lines.length === 3 ? true : undefined));
    expect(lines[2]).toEqual({ kind: "terminal", tty: "", pids: [888, 777, 666] });

    other();
    close();
    await waitFor(() => (bridge.companions.list().length === 0 ? true : undefined));
    expect(closedWith).toBe("");
  });

  it("shows a Claude Code conversation in its Kiro window, never as a Kiro chat", async () => {
    const id = "fdd0b04a-9eee-4f9f-b500-302f433175ef";
    const CLAUDE_IN_KIRO = { ...IDE, agent: "claude" as const, project: "/Users/me/shop" };
    bridge.registry.ingest({ hook_event_name: "UserPromptSubmit", session_id: id, cwd: "/Users/me/shop/src" }, CLAUDE_IN_KIRO, Date.now());

    // Companion 0.10.0: the plan raises the window, and the window opens Claude Code's link itself.
    const lines: unknown[] = [];
    let opened = false;
    const close = link.commands(
      { pid: 4343, version: "0.10.0", folders: ["/Users/me/shop"], features: ["usage", "claude-session"] },
      { onOpen: () => void (opened = true), onCommand: (c) => void lines.push(c), onClose: () => undefined },
    );
    await waitFor(() => (opened && bridge.companions.list().length === 1 ? true : undefined));
    commands.length = 0;
    expect(await bridge.focus(id)).toBe(true);
    expect(commands).toEqual([{ cmd: "/usr/bin/open", args: ["-b", "dev.kiro.desktop", "/Users/me/shop"] }]);
    await waitFor(() => (lines.length ? true : undefined));
    expect(lines).toEqual([{ kind: "claude-session", sessionId: id }]);
    close();
    await waitFor(() => (bridge.companions.list().length === 0 ? true : undefined));

    // An older companion: the plan opens Kiro's link for the conversation, and the window gets nothing.
    const older: unknown[] = [];
    opened = false;
    const closeOlder = link.commands(
      { pid: 4344, version: "0.9.0", folders: ["/Users/me/shop"], features: ["usage"] },
      { onOpen: () => void (opened = true), onCommand: (c) => void older.push(c), onClose: () => undefined },
    );
    await waitFor(() => (opened && bridge.companions.list().length === 1 ? true : undefined));
    commands.length = 0;
    expect(await bridge.focus(id)).toBe(true);
    expect(commands.map((c) => c.args.at(-1))).toEqual(["/Users/me/shop", `kiro://anthropic.claude-code/open?session=${id}`]);
    await new Promise((r) => setTimeout(r, 50));
    expect(older).toEqual([]);
    closeOlder();
    await waitFor(() => (bridge.companions.list().length === 0 ? true : undefined));
    bridge.registry.dismiss(id);
  });

  it("round-trips a live session setting through its owning companion", async () => {
    const received: unknown[] = [];
    let opened = false;
    const close = link.commands(
      { pid: 4242, version: "0.5.0", folders: ["/Users/me/shop"] },
      { onOpen: () => void (opened = true), onCommand: (command) => void received.push(command), onClose: () => undefined },
    );
    await waitFor(() => (opened && bridge.companions.list().length === 1 ? true : undefined));
    await expect(bridge.companions.requestConfig("sess_cfg", "effortLevel", "high")).rejects.toThrow("claimed");
    bridge.companions.claim(4242, "sess_cfg");

    const pending = bridge.companions.requestConfig("sess_cfg", "effortLevel", "high");
    const command = (await waitFor(() => received[0])) as { requestId: string };
    expect(command).toMatchObject({ kind: "set_config", sessionId: "sess_cfg", configId: "effortLevel", value: "high" });
    expect(command.requestId).toMatch(/^config-[0-9a-f-]{36}$/);
    const configOptions = [{ type: "select", id: "effortLevel", currentValue: "high", options: [{ value: "high", name: "High" }] }];
    expect(await link.configResult(5151, command.requestId, { ok: true, configOptions })).toBe(false);
    expect(await link.configResult(4242, command.requestId, { ok: true, configOptions })).toBe(true);
    expect(await pending).toEqual({ ok: true, configOptions });

    bridge.companions.claim(4242, "sess_gone");
    const abandoned = bridge.companions.requestConfig("sess_gone", "model", "auto");
    await waitFor(() => received[1]);
    bridge.companions.forgetSession("sess_gone");
    await expect(abandoned).rejects.toThrow("session ended");

    close();
    await waitFor(() => (bridge.companions.list().length === 0 ? true : undefined));
  });

  it("refuses a command stream without a usable hello", async () => {
    const reason = await new Promise<string>((resolve) => {
      link.commands({ pid: 0, version: "x", folders: [] }, { onOpen: () => resolve("opened"), onCommand: () => undefined, onClose: resolve });
    });
    expect(reason).toBe("bridge answered 400");
  });

  it("writes each decision to the audit trail", () => {
    const file = readdirSync(paths.data).find((f) => f.startsWith("events-"))!;
    const decisions = readFileSync(join(paths.data, file), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l))
      .filter((e) => e.event === "Decision");
    expect(decisions.map((d) => `${d.decision}:${d.by}`)).toEqual(
      expect.arrayContaining(["allow:mobile", "deny:mobile", "ask:mobile", "ask:cancelled"]),
    );
    expect(decisions.find((d) => d.decision === "allow")).toMatchObject({ category: "write", tool: "fs_write", workspace: "shop" });
  });
});
