// Plan limits of Claude Code and Copilot (src/bridge/agent-usage.ts), the shape every agent's
// limits share (src/bridge/limits.ts), and how the bridge keeps them: only for agents the deck
// has seen, one monitor per agent, ki-deck's own probe kept off the deck.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Bridge, bridgePaths } from "../src/bridge";
import { claudeInEditors, ClaudeUsageClient, CopilotUsageClient, parseClaudeUsage, parseCopilotUser } from "../src/bridge/agent-usage";
import { copilotQuota, readCopilotQuota, type Fetch } from "../src/companion/copilot";
import { headline, kiroLimits, pickLimits, type AgentLimits, type LimitsState } from "../src/bridge/limits";
import { silentLogger } from "../src/bridge/logger";
import type { RunOptions, RunResult } from "../src/bridge/system";
import { parseUsage } from "../src/bridge/usage";
import { runHook } from "./support/kd-hook";

const lines = (...objects: object[]) => objects.map((o) => JSON.stringify(o)).join("\n") + "\n";

// What `claude -p /usage --output-format stream-json --verbose` printed (Claude Code 2.1.346, a
// Max plan), shortened: the SessionStart hook, init, the local command's message, the result.
const CLAUDE_USAGE = lines(
  { type: "system", subtype: "hook_started", hook_name: "SessionStart:startup", hook_event: "SessionStart" },
  { type: "system", subtype: "init", cwd: "/Users/me/.ki-deck", session_id: "5c0e", apiKeySource: "none", claude_code_version: "2.1.346" },
  {
    type: "assistant",
    message: { role: "assistant", content: [{ type: "text", text: "Current session: 0% used · resets Dec 15 at 4:50am" }] },
    local_command_run: { command: "usage", args: "" },
    usage_report: {
      session: { total_cost_usd: 0 },
      rate_limits: {
        limits: [
          { kind: "session", group: "session", percent: 0, resets_at: "2026-12-15T03:50:00.271801+00:00", scope: null, severity: "normal", is_active: false },
          { kind: "weekly_all", group: "weekly", percent: 29, resets_at: "2026-12-15T15:00:00.271826+00:00", scope: null, severity: "normal", is_active: true },
        ],
        extra_usage: { is_enabled: false, monthly_limit: 4000, used_credits: 0, utilization: 0, currency: "USD" },
      },
    },
  },
  { type: "result", subtype: "success", is_error: false, num_turns: 0, total_cost_usd: 0 },
);

// `gh api /copilot_internal/user` for a Copilot Business seat (2026-12-15), the parts read.
const COPILOT_BUSINESS = {
  login: "me_corp",
  copilot_plan: "business",
  access_type_sku: "copilot_for_business_seat_quota",
  quota_reset_date: "2027-01-01",
  token_based_billing: true,
  quota_snapshots: {
    chat: { unlimited: true, entitlement: 0, quota_remaining: 0, percent_remaining: 100 },
    premium_interactions: {
      entitlement: 22000,
      quota_remaining: 21998.6,
      percent_remaining: 99.9,
      overage_count: 0,
      overage_permitted: true,
      unlimited: false,
      token_based_billing: true,
      credits_used: 33, // GitHub's billing page: 0.3267 of 220
    },
  },
};

describe("Claude Code's limits", () => {
  it("reads the 5-hour and weekly windows from the usage report", () => {
    expect(parseClaudeUsage(CLAUDE_USAGE)).toEqual({
      agent: "claude",
      windows: [
        { label: "5h", percent: 0, resetsAt: "2026-12-15T03:50:00.271Z" },
        { label: "7d", percent: 29, resetsAt: "2026-12-15T15:00:00.271Z" },
      ],
    });
  });

  it("names a weekly limit for one model after the model", () => {
    const out = lines({ usage_report: { rate_limits: { limits: [{ kind: "weekly_scoped", group: "weekly", percent: 61, scope: "opus" }, { kind: "weekly_scoped", percent: 3, scope: null }] } } });
    expect(parseClaudeUsage(out).windows.map((w) => w.label)).toEqual(["Opus", "7d model"]);
  });

  it("says when Claude Code could not load the limits, rather than showing its last text (Claude Code 2.1.347, a 429)", () => {
    const refused = lines(
      { type: "system", subtype: "init", cwd: "/Users/me/.ki-deck", session_id: "072f", claude_code_version: "2.1.347" },
      {
        type: "assistant",
        message: { role: "assistant", content: [{ type: "text", text: "Current session: 29% used · resets Dec 15, 4:50am (Europe/Berlin)" }] },
        local_command_run: { command: "usage", args: "" },
        usage_report: { session: { total_cost_usd: 0 }, rate_limits: { limits: null, extra_usage: { is_enabled: false } } },
      },
      { type: "result", subtype: "success", is_error: false, result: "Current session: 29% used" },
    );
    expect(() => parseClaudeUsage(refused)).toThrow("Claude Code could not load the plan limits just now");
  });

  it("fails with Claude Code's own words, or says there are no plan limits", () => {
    expect(() => parseClaudeUsage(lines({ type: "result", is_error: true, result: "Not logged in · Please run /login\nmore" }))).toThrow("Not logged in · Please run /login");
    expect(() => parseClaudeUsage(lines({ type: "result", is_error: false, result: "" }))).toThrow("no plan limits");
    expect(() => parseClaudeUsage("not json\n")).toThrow("no plan limits");
  });

  it("runs claude -p /usage in ki-deck's folder, marked as ki-deck's probe, with a 30 s limit", async () => {
    const calls: Array<{ cmd: string; args: string[]; options?: RunOptions }> = [];
    const client = new ClaudeUsageClient({
      run: async (cmd, args, options) => {
        calls.push({ cmd, args, options });
        return { ok: true, stdout: CLAUDE_USAGE, stderr: "" };
      },
      find: () => "/Users/me/.kiro/extensions/anthropic.claude-code-2.1.346-darwin-arm64/resources/native-binary/claude",
      cwd: "/Users/me/.ki-deck",
    });
    expect(headline(await client.fetch())).toMatchObject({ label: "7d", percent: 29 });
    expect(calls[0]!.args).toEqual(["-p", "/usage", "--output-format", "stream-json", "--verbose", "--no-session-persistence"]);
    expect(calls[0]!.options).toMatchObject({ cwd: "/Users/me/.ki-deck", timeoutMs: 30_000, env: { KI_DECK_PROBE: "1" } });
  });

  it("says when Claude Code is missing, and passes on what a failed run printed", async () => {
    const missing = new ClaudeUsageClient({ run: async () => ({ ok: true, stdout: "", stderr: "" }), find: () => undefined, cwd: "/x" });
    await expect(missing.fetch()).rejects.toThrow("Claude Code not found");
    const failed = new ClaudeUsageClient({ run: async () => ({ ok: false, stdout: "", stderr: "warming up\nno answer within 30 s" }), find: () => "/bin/claude", cwd: "/x" });
    await expect(failed.fetch()).rejects.toThrow("claude: no answer within 30 s");
  });

  it("finds the binary editors' extensions ship, newest version first", () => {
    const home = mkdtempSync(join(tmpdir(), "kd-editors-"));
    try {
      for (const dir of [
        ".vscode/extensions/anthropic.claude-code-2.1.341-darwin-arm64",
        ".vscode/extensions/anthropic.claude-code-2.1.346-darwin-arm64",
        ".vscode/extensions/ms-python.python-2026.1.0",
        ".kiro/extensions/anthropic.claude-code-2.10.0",
      ]) {
        mkdirSync(join(home, dir), { recursive: true });
      }
      const bin = (dir: string, exe = "claude") => join(home, dir, "resources", "native-binary", exe);
      expect(claudeInEditors(home, "darwin")).toEqual([
        bin(".kiro/extensions/anthropic.claude-code-2.10.0"),
        bin(".vscode/extensions/anthropic.claude-code-2.1.346-darwin-arm64"),
        bin(".vscode/extensions/anthropic.claude-code-2.1.341-darwin-arm64"),
      ]);
      expect(claudeInEditors(home, "win32")[0]).toBe(bin(".kiro/extensions/anthropic.claude-code-2.10.0", "claude.exe"));
      expect(claudeInEditors(join(home, "nobody"), "linux")).toEqual([]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("Copilot's AI credits", () => {
  it("reads AI credits used of the entitlement, in the billing page's units, and the reset date of a paid seat", () => {
    const limits = parseCopilotUser(COPILOT_BUSINESS);
    expect(limits).toMatchObject({ agent: "copilot", plan: "Business", windows: [{ label: "AI credits", used: 0.33, limit: 220, resetsAt: "2027-01-01" }] });
    expect(limits.windows[0]!.percent).toBeCloseTo(0.15, 2);
    // Without credits_used: the entitlement less what is left.
    const { credits_used: _, ...older } = COPILOT_BUSINESS.quota_snapshots.premium_interactions;
    expect(parseCopilotUser({ ...COPILOT_BUSINESS, quota_snapshots: { premium_interactions: older } }).windows[0]!.used).toBeCloseTo(0.014, 3);
  });

  it("counts use past the entitlement, names premium requests where billing is not by tokens, and has no window for an unlimited quota", () => {
    const over = { copilot_plan: "individual_pro", quota_snapshots: { premium_interactions: { entitlement: 300, quota_remaining: 0, overage_count: 15, unlimited: false } } };
    expect(parseCopilotUser(over)).toMatchObject({ plan: "Individual Pro", windows: [{ label: "premium requests", used: 315, percent: 105 }] });
    const unlimited = { copilot_plan: "enterprise", quota_snapshots: { premium_interactions: { unlimited: true } } };
    expect(parseCopilotUser(unlimited)).toEqual({ agent: "copilot", plan: "Enterprise", windows: [] });
  });

  it("reads Copilot Free's chat quota", () => {
    const free = { copilot_plan: "free", monthly_quotas: { chat: 50, completions: 2000 }, limited_user_quotas: { chat: 35, completions: 1900 }, limited_user_reset_date: "2026-12-05" };
    expect(parseCopilotUser(free).windows).toEqual([{ label: "chat", percent: 30, used: 15, limit: 50, resetsAt: "2026-12-05" }]);
  });

  it("says when the account has no Copilot", () => {
    expect(() => parseCopilotUser({ login: "me", copilot_plan: "individual", access_type_sku: "no_access" })).toThrow("me has no Copilot plan");
    expect(() => parseCopilotUser({ message: "Not Found" })).toThrow("has no Copilot plan");
  });

  it("asks gh for the active account, or hands gh its own token for the configured one", async () => {
    const calls: Array<{ args: string[]; env?: Record<string, string> }> = [];
    let account = "";
    const client = new CopilotUsageClient({
      run: async (_cmd, args, options): Promise<RunResult> => {
        calls.push({ args, ...(options?.env ? { env: options.env } : {}) });
        if (args[0] === "auth") return { ok: true, stdout: "gho_token\n", stderr: "" };
        return { ok: true, stdout: JSON.stringify(COPILOT_BUSINESS), stderr: "" };
      },
      find: () => "/opt/homebrew/bin/gh",
      account: () => account,
    });
    await client.fetch();
    expect(calls.map((c) => c.args)).toEqual([["api", "--hostname", "github.com", "/copilot_internal/user"]]);
    // Only what the probe adds: the PATH and gh's quiet switches, never a copy of the plugin's
    // environment (which may hold a GH_TOKEN, as it does while release.sh runs the tests).
    expect(Object.keys(calls[0]!.env ?? {}).filter((k) => k.toUpperCase() !== "PATH").sort()).toEqual(["GH_NO_UPDATE_NOTIFIER", "GH_PROMPT_DISABLED", "NO_COLOR"]);

    calls.length = 0;
    account = "me_corp";
    await client.fetch();
    expect(calls.map((c) => c.args[0])).toEqual(["auth", "api"]);
    expect(calls[0]!.args).toEqual(["auth", "token", "--hostname", "github.com", "--user", "me_corp"]);
    expect(calls[1]!.env?.GH_TOKEN).toBe("gho_token");

    account = "--hostname=evil";
    await expect(client.fetch()).rejects.toThrow("is not a GitHub login");
  });

  it("says when gh is missing, has no such login, or fails", async () => {
    const run = (result: RunResult) => async () => result;
    await expect(new CopilotUsageClient({ run: run({ ok: true, stdout: "", stderr: "" }), find: () => undefined, account: () => "" }).fetch()).rejects.toThrow(
      "open VS Code with the ki-deck companion, or install the GitHub CLI (gh) and run gh auth login",
    );
    const noLogin = new CopilotUsageClient({ run: run({ ok: false, stdout: "", stderr: "no account found for me_corp\n" }), find: () => "/bin/gh", account: () => "me_corp" });
    await expect(noLogin.fetch()).rejects.toThrow("gh has no login for me_corp: no account found for me_corp");
    const offline = new CopilotUsageClient({ run: run({ ok: false, stdout: "", stderr: "error connecting to api.github.com\n" }), find: () => "/bin/gh", account: () => "" });
    await expect(offline.fetch()).rejects.toThrow("gh api: error connecting to api.github.com");
  });

  it("reads the quota through a VS Code window first, and gh only when that window cannot", async () => {
    const ran: string[][] = [];
    let editor: (() => Promise<unknown> | undefined) | undefined = () => Promise.resolve(copilotQuota(COPILOT_BUSINESS));
    let gh: string | undefined = "/bin/gh";
    let account = "";
    const client = new CopilotUsageClient({
      run: async (_cmd, args): Promise<RunResult> => {
        ran.push(args);
        return { ok: true, stdout: JSON.stringify({ ...COPILOT_BUSINESS, copilot_plan: "enterprise" }), stderr: "" };
      },
      find: () => gh,
      account: () => account,
      editor: () => editor?.(),
    });
    expect(await client.fetch()).toMatchObject({ plan: "Business", windows: [{ label: "AI credits", used: 0.33 }] });
    expect(ran).toEqual([]); // gh was not started
    expect(client.source).toBe("vscode");

    // The window answered with a failure: gh reads it.
    editor = () => Promise.reject(new Error("waiting for your OK in VS Code to read Copilot's limits with your GitHub sign-in"));
    expect(await client.fetch()).toMatchObject({ plan: "Enterprise" });
    expect(client.source).toBe("gh");
    // Both failed: VS Code's reason first.
    editor = () => Promise.reject(new Error("GitHub answered 401"));
    const failing = new CopilotUsageClient({ run: async () => ({ ok: false, stdout: "", stderr: "not logged in\n" }), find: () => "/bin/gh", account: () => "", editor: () => editor?.() });
    await expect(failing.fetch()).rejects.toThrow("VS Code: GitHub answered 401; gh api: not logged in");
    // No gh: the window's reason alone.
    gh = undefined;
    await expect(client.fetch()).rejects.toThrow(/^VS Code: GitHub answered 401$/);
    // No VS Code window either.
    editor = () => undefined;
    await expect(client.fetch()).rejects.toThrow("open VS Code with the ki-deck companion");

    // A configured gh login is read through gh alone: VS Code's sign-in may be another account.
    gh = "/bin/gh";
    let asked = false;
    editor = () => ((asked = true), Promise.resolve(copilotQuota(COPILOT_BUSINESS)));
    account = "me_corp";
    ran.length = 0;
    await client.fetch();
    expect(asked).toBe(false);
    expect(ran.map((a) => a[0])).toEqual(["auth", "api"]);
  });
});

describe("Copilot's quota in VS Code (the companion)", () => {
  it("hands the bridge only what parseCopilotUser reads, and reads the same from it", () => {
    const full = { ...COPILOT_BUSINESS, analytics_tracking_id: "abc", endpoints: { api: "https://api.business.githubcopilot.com" }, organization_list: [{ login: "corp" }] };
    const picked = copilotQuota(full);
    expect(Object.keys(picked).sort()).toEqual(["access_type_sku", "copilot_plan", "login", "quota_reset_date", "quota_snapshots", "token_based_billing"]);
    expect(picked.quota_snapshots).toEqual({ premium_interactions: { unlimited: false, entitlement: 22000, quota_remaining: 21998.6, percent_remaining: 99.9, overage_count: 0, credits_used: 33, token_based_billing: true } });
    expect(parseCopilotUser(picked)).toEqual(parseCopilotUser(full));
    const free = { copilot_plan: "free", monthly_quotas: { chat: 50, completions: 2000 }, limited_user_quotas: { chat: 35, completions: 1900 }, limited_user_reset_date: "2026-12-05" };
    expect(copilotQuota(free)).toEqual({ copilot_plan: "free", monthly_quotas: { chat: 50 }, limited_user_quotas: { chat: 35 }, limited_user_reset_date: "2026-12-05" });
    expect(parseCopilotUser(copilotQuota(free))).toEqual(parseCopilotUser(free));
  });

  it("asks GitHub with VS Code's token, and says what GitHub refused", async () => {
    const calls: Array<{ url: string; headers: Record<string, string> }> = [];
    const answer = (status: number, body: unknown): Fetch => async (url, init) => {
      calls.push({ url, headers: init.headers });
      return { ok: status < 300, status, json: async () => body };
    };
    expect(await readCopilotQuota("gho_vscode", "0.11.0", answer(200, COPILOT_BUSINESS))).toMatchObject({ copilot_plan: "business" });
    expect(calls[0]).toEqual({ url: "https://api.github.com/copilot_internal/user", headers: { authorization: "token gho_vscode", accept: "application/json", "user-agent": "ki-deck-companion/0.11.0" } });
    await expect(readCopilotQuota("t", "0.11.0", answer(404, { message: "Not Found" }))).rejects.toThrow("this GitHub account has no Copilot (GitHub answered 404: Not Found)");
    await expect(readCopilotQuota("t", "0.11.0", answer(401, { message: "Bad credentials" }))).rejects.toThrow("GitHub answered 401: Bad credentials");
    await expect(readCopilotQuota("t", "0.11.0", answer(200, "<html>"))).rejects.toThrow("not JSON");
  });
});

describe("every agent's limits", () => {
  const state = (agent: LimitsState["agent"], percents: number[]): LimitsState => ({
    agent,
    fetching: false,
    ...(percents.length ? { limits: { agent, windows: percents.map((percent, i) => ({ label: `w${i}`, percent })) } } : {}),
  });

  it("show the fullest window, and auto picks the agent closest to a limit (ties in agent order)", () => {
    expect(headline({ windows: [{ label: "5h", percent: 10 }, { label: "7d", percent: 29 }, { label: "Opus", percent: 29 }] })?.label).toBe("7d");
    expect(pickLimits([state("kiro", [59]), state("claude", [12, 41]), state("copilot", [80])])?.agent).toBe("copilot");
    expect(pickLimits([state("kiro", [40]), state("claude", [40])])?.agent).toBe("kiro");
    expect(pickLimits([state("kiro", []), state("claude", [0])])?.agent).toBe("claude"); // a reading beats none
    expect(pickLimits([state("kiro", []), state("copilot", [])])?.agent).toBe("kiro");
  });

  it("turn Kiro's credits into one window", () => {
    const snapshot = parseUsage({ success: true, data: { planName: "KIRO PRO", billingCycleReset: "2026-12-01", usageBreakdowns: [{ resourceType: "CREDIT", used: 250, limit: 1000, percentage: 25, overageCharges: 3.2, currency: "USD" }] } });
    expect(kiroLimits(snapshot)).toEqual({
      agent: "kiro",
      plan: "Pro",
      windows: [{ label: "credits", percent: 25, used: 250, limit: 1000, resetsAt: "2026-12-01" }],
      overage: { amount: 3.2, currency: "USD" },
    });
    expect(kiroLimits({ plan: "Managed by admin", overagesEnabled: false, managedByAdmin: true }).windows).toEqual([]);
  });
});

describe("the bridge's limits", () => {
  const home = mkdtempSync(join(tmpdir(), "sdk-limits-"));
  const paths = bridgePaths(home);
  const fetched = { kiro: 0, claude: 0, copilot: 0 };
  const claudeLimits: AgentLimits = { agent: "claude", windows: [{ label: "5h", percent: 12 }, { label: "7d", percent: 41 }] };
  const bridge = new Bridge({
    version: "test",
    logger: silentLogger,
    paths,
    bins: {},
    isAlive: () => true,
    tickMs: 50,
    platform: "darwin",
    run: async () => ({ ok: true, stdout: "", stderr: "" }),
    fetchUsage: async () => {
      fetched.kiro++;
      return parseUsage({ success: true, data: { planName: "KIRO PRO", usageBreakdowns: [{ resourceType: "CREDIT", used: 100, limit: 1000, percentage: 10 }] } });
    },
    fetchLimits: {
      claude: async () => {
        fetched.claude++;
        return claudeLimits;
      },
      copilot: async () => {
        fetched.copilot++;
        throw new Error("open VS Code with the ki-deck companion, or install the GitHub CLI (gh) and run gh auth login");
      },
    },
  });
  const until = async (probe: () => boolean) => {
    for (let i = 0; i < 150 && !probe(); i++) await new Promise((r) => setTimeout(r, 20));
    expect(probe()).toBe(true);
  };

  beforeAll(async () => {
    writeFileSync(paths.config, JSON.stringify({ notifications: { quietHours: "" } }));
    await bridge.start();
  });
  afterAll(async () => {
    await bridge.stop();
    rmSync(home, { recursive: true, force: true });
  });

  it("tries every agent before one was seen, and shows those whose program answered", async () => {
    bridge.watchLimits("auto");
    await until(() => fetched.kiro === 1 && fetched.claude === 1 && fetched.copilot === 1);
    expect(bridge.limitAgents()).toEqual(["kiro", "claude", "copilot"]);
    expect(bridge.availableLimitAgents()).toEqual(["kiro", "claude"]); // gh is missing: Copilot stays out
    expect(bridge.shownLimits("auto")).toMatchObject({ agent: "claude", limits: claudeLimits }); // 41 % over 10 %
  });

  it("keeps ki-deck's own usage check off the deck", async () => {
    const probe = await runHook(home, ["observe", "--agent", "claude"], { hook_event_name: "SessionStart", session_id: "probe-1", cwd: home }, { KI_DECK_PROBE: "1" });
    expect(probe).toEqual({ code: 0, stdout: "", stderr: "" });
    await new Promise((r) => setTimeout(r, 150));
    expect(bridge.registry.get("probe-1")).toBeUndefined();
    expect(bridge.agentsSeen()).toEqual([]); // Claude Code was not seen
  });

  it("reads only the agents seen once one is, and auto shows the one closest to a limit", async () => {
    const before = { ...fetched };
    await runHook(home, ["observe", "--agent", "claude"], { hook_event_name: "SessionStart", session_id: "c-1", cwd: "/Users/me/shop" });
    await until(() => bridge.limitAgents().length === 1);
    expect(bridge.limitAgents()).toEqual(["claude"]);
    expect(bridge.shownLimits("auto")).toMatchObject({ agent: "claude", limits: claudeLimits });
    // Only Claude Code's monitor is watched now: the others are not read again on their own.
    await new Promise((r) => setTimeout(r, 200));
    expect([fetched.kiro, fetched.copilot]).toEqual([before.kiro, before.copilot]);

    // A key pinned to Copilot reads it all the same, and says why it cannot.
    expect(await bridge.refreshLimits("copilot")).toBe(false);
    expect(bridge.limitsOf("copilot")).toMatchObject({ error: "open VS Code with the ki-deck companion, or install the GitHub CLI (gh) and run gh auth login" });
    expect(await bridge.refreshLimits("auto")).toBe(true);
    expect(bridge.limitTiming("copilot")).toEqual({ activeMs: 60_000, idleMs: 600_000, minGapMs: 60_000 });
    // Anthropic's usage endpoint answers 429 to frequent reads: Claude Code's at most every 5 minutes, presses included.
    expect(bridge.limitTiming("claude")).toEqual({ activeMs: 300_000, idleMs: 600_000, minGapMs: 300_000, floorMs: 300_000 });
  });

  it("follows the last pressed session's agent, and a press on the key moves on to the next agent", async () => {
    await runHook(home, ["observe"], { hook_event_name: "SessionStart", session_id: "k-1", cwd: "/Users/me/shop" }, { __CFBundleIdentifier: "dev.kiro.desktop" });
    await until(() => bridge.limitAgents().length === 2);
    expect(bridge.limitAgents()).toEqual(["kiro", "claude"]);
    expect(bridge.shownLimits("auto").agent).toBe("claude"); // nothing pressed yet: closest to a limit (41 % over 10 %)

    expect(await bridge.focus("k-1")).toBe(true);
    expect(bridge.shownLimits("auto")).toMatchObject({ agent: "kiro", limits: { windows: [{ percent: 10 }] } });
    expect(bridge.shownLimits("claude").agent).toBe("claude"); // a key set to one agent stays on it

    const before = fetched.claude;
    expect(await bridge.pressLimits("auto")).toBe("next");
    expect(bridge.shownLimits("auto").agent).toBe("claude");
    expect(fetched.claude).toBe(before); // read less than a minute ago: not again
    expect(await bridge.pressLimits("auto")).toBe("next");
    expect(bridge.shownLimits("auto").agent).toBe("kiro"); // around again

    await bridge.focus("c-1"); // a terminal without a window to raise here: the press still selects it
    expect(bridge.shownLimits("auto").agent).toBe("claude");
    // A key set to one agent reads it again instead.
    expect(await bridge.pressLimits("kiro")).toBe("refreshed");
    expect(await bridge.pressLimits("copilot")).toBe("failed");
  });

  it("cycles only through agents whose numbers it could read, but shows a pressed session's agent anyway", async () => {
    await runHook(home, ["observe", "--agent", "copilot"], { hook_event_name: "SessionStart", session_id: "p-1", cwd: "/Users/me/shop" });
    await until(() => bridge.limitAgents().length === 3);
    expect(bridge.availableLimitAgents()).toEqual(["kiro", "claude"]); // Copilot's gh is missing
    expect(bridge.shownLimits("auto").agent).toBe("claude");
    expect(await bridge.pressLimits("auto")).toBe("next");
    expect(bridge.shownLimits("auto").agent).toBe("kiro"); // past Copilot, around to Kiro
    expect(await bridge.pressLimits("auto")).toBe("next");
    expect(bridge.shownLimits("auto").agent).toBe("claude");

    // A Copilot session pressed: its account's state, with the reason it has no numbers.
    await bridge.focus("p-1");
    expect(bridge.shownLimits("auto")).toMatchObject({ agent: "copilot", error: expect.stringContaining("gh") });
    expect(await bridge.pressLimits("auto")).toBe("next");
    expect(bridge.shownLimits("auto").agent).toBe("kiro");

    // Copilot alone answers (no Kiro, no Claude Code here): only Copilot shows, and a press reads it again.
    const aloneHome = mkdtempSync(join(tmpdir(), "sdk-limits-one-"));
    const alone = new Bridge({
      version: "test",
      logger: silentLogger,
      paths: bridgePaths(aloneHome),
      bins: {},
      isAlive: () => true,
      platform: "darwin",
      run: async () => ({ ok: true, stdout: "", stderr: "" }),
      fetchUsage: async () => {
        throw new Error("open a Kiro window (companion 0.9.0 or later) or install kiro-cli");
      },
      fetchLimits: { claude: async () => Promise.reject(new Error("Claude Code not found")), copilot: async () => parseCopilotUser(COPILOT_BUSINESS) },
    });
    await Promise.all([alone.usage.refresh(), alone.limitMonitors.claude.refresh(), alone.limitMonitors.copilot.refresh()]);
    expect(alone.availableLimitAgents()).toEqual(["copilot"]);
    expect(alone.shownLimits("auto")).toMatchObject({ agent: "copilot", limits: { windows: [{ label: "AI credits", limit: 220 }] } });
    expect(await alone.pressLimits("auto")).toBe("refreshed");
    expect(alone.shownLimits("auto").agent).toBe("copilot");
    rmSync(aloneHome, { recursive: true, force: true });
  });

  it("lists each agent's fullest limit in /v1/health", async () => {
    const { request } = await import("node:http");
    const health = await new Promise<Record<string, unknown>>((resolve, reject) => {
      request({ socketPath: paths.socket, path: "/v1/health" }, (res) => {
        let body = "";
        res.on("data", (d) => (body += d));
        res.on("end", () => resolve(JSON.parse(body) as Record<string, unknown>));
      })
        .on("error", reject)
        .end();
    });
    expect(health.limits).toMatchObject({ kiro: { percent: 10 }, claude: { percent: 41 }, copilot: { error: expect.stringContaining("gh") } });
  });

  it("stops reading when the last key goes", async () => {
    bridge.unwatchLimits("auto");
    const before = { ...fetched };
    expect(await bridge.refreshLimits("kiro")).toBe(true); // a press still reads
    await new Promise((r) => setTimeout(r, 200));
    expect(fetched.claude).toBe(before.claude);
  });
});
