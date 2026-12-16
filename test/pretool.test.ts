// kd-hook's combined PreToolUse hook (`kd-hook pretool --agent ...`) against a running bridge:
// one process reports the call and, when a gate covers it, holds it for the deck, and the answer
// comes in each agent's own format. The same keys mean the same for Kiro, Claude Code and Copilot.

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Bridge, bridgePaths, LOCKDOWN_REASON } from "../src/bridge";
import { CLAUDE_ASKS_ITSELF } from "../src/bridge/gates";
import { silentLogger } from "../src/bridge/logger";
import { GATE_COVERED } from "../src/bridge/tools";
import { runHook, type HookResult } from "./support/kd-hook";

const home = mkdtempSync(join(tmpdir(), "sdk-pretool-"));
const paths = bridgePaths(home);
const bridge = new Bridge({
  version: "test",
  logger: silentLogger,
  paths,
  bins: {},
  isAlive: () => true,
  tickMs: 50,
  platform: "darwin",
  run: async () => ({ ok: true, stdout: "", stderr: "" }),
});

let n = 0;
const call = (session: string, tool: string, input: unknown = { command: `make #${n++}` }) => ({
  hook_event_name: "PreToolUse",
  session_id: session,
  cwd: "/Users/me/shop",
  tool_name: tool,
  tool_input: input,
});
const pretool = (agent: string, event: object): Promise<HookResult> => runHook(home, ["pretool", "--agent", agent], event);
const observe = (agent: string, event: object): Promise<HookResult> => runHook(home, ["observe", "--agent", agent], event);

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
  writeFileSync(paths.config, JSON.stringify({ notifications: { quietHours: "" }, denyReasons: ["Explain your plan first"] }));
  await bridge.start();
});

afterAll(async () => {
  await bridge.stop();
  rmSync(home, { recursive: true, force: true });
});

beforeEach(async () => {
  await bridge.setLockdown(false);
  for (const c of ["shell", "write", "mcp"] as const) await bridge.setGate(c, false);
});

describe("the combined hook", () => {
  it("reports an ungated call and decides nothing; the session knows its agent and its tool", async () => {
    expect(await pretool("claude", call("c-1", "Bash"))).toEqual({ code: 0, stdout: "", stderr: "" });
    const s = bridge.registry.get("c-1");
    expect(s).toMatchObject({ agent: "claude", state: "working" });
    expect(s?.pending.map((t) => [t.name, t.expectGate])).toEqual([["Bash", false]]);
    await observe("claude", { hook_event_name: "PostToolUse", session_id: "c-1", tool_name: "Bash", tool_input: {} });
    expect(bridge.registry.get("c-1")?.pending).toEqual([]);
    expect(bridge.registry.get("c-1")?.ungated).toBeUndefined(); // no UNGATED alert from the combined hook
  });

  it("carries the window's folder from CLAUDE_PROJECT_DIR to the session, which takes its title from it", async () => {
    await runHook(home, ["pretool", "--agent", "claude"], call("c-0", "Read", { file_path: "/x" }), { CLAUDE_PROJECT_DIR: "/Users/me/billing" });
    expect(bridge.registry.get("c-0")).toMatchObject({ workspace: "billing", cwd: "/Users/me/shop", origin: { project: "/Users/me/billing" } });
  });

  it("Claude Code: holds a gated call, and Allow approves it so Claude does not ask again", async () => {
    await bridge.setGate("shell", true);
    const waiting = pretool("claude", call("c-2", "Bash"));
    const approval = await waitFor(() => bridge.approvals.forSession("c-2")[0]);
    expect(approval).toMatchObject({ agent: "claude", category: "shell", toolName: "Bash" });
    expect(bridge.registry.get("c-2")?.pending[0]).toMatchObject({ gated: true, expectGate: true });
    bridge.decide(approval.id, "allow", { by: "test" });
    const r = await waiting;
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow" } });
  });

  it("Copilot: a deny with a preset reason reaches the agent, with exit code 0", async () => {
    await bridge.setGate("shell", true);
    const waiting = pretool("copilot", call("p-1", "Bash"));
    const approval = await waitFor(() => bridge.approvals.forSession("p-1")[0]);
    bridge.decide(approval.id, "deny", { by: "test", reasonIndex: 0 });
    const r = await waiting;
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual({
      permissionDecision: "deny",
      permissionDecisionReason: "The user denied this on Stream Deck: Explain your plan first",
    });
    expect(bridge.registry.get("p-1")?.pending).toEqual([]); // a denied call never finishes
  });

  it("Kiro: Allow approves too, in Kiro's format; Deny is exit 2 with the reason", async () => {
    await bridge.setGate("write", true);
    const allowed = pretool("kiro", call("sess_k1", "fs_write", { path: "/Users/me/shop/a.txt" }));
    bridge.decide((await waitFor(() => bridge.approvals.forSession("sess_k1")[0])).id, "allow", { by: "test" });
    expect(JSON.parse((await allowed).stdout)).toEqual({ hookSpecificOutput: { permissionDecision: "allow" } });

    const denied = pretool("kiro", call("sess_k1", "str_replace", { path: "/Users/me/shop/b.txt" }));
    bridge.decide((await waitFor(() => bridge.approvals.forSession("sess_k1")[0])).id, "deny", { by: "test" });
    const r = await denied;
    expect(r.code).toBe(2);
    expect(r.stderr).toMatch(/^The user denied this on Stream Deck/);
  });

  it("decide in the app names the agent's app", async () => {
    await bridge.setGate("shell", true);
    const waiting = pretool("claude", call("c-3", "Bash"));
    bridge.decide((await waitFor(() => bridge.approvals.forSession("c-3")[0])).id, "ask", { by: "test" });
    expect(JSON.parse((await waiting).stdout)).toEqual({
      hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "ask", permissionDecisionReason: "The user chose to decide in Claude Code." },
    });
  });

  it("holds a tool its lists do not know while any gate is on, and lets it go with the last gate", async () => {
    await bridge.setGate("mcp", true);
    const waiting = pretool("claude", call("c-4", "SomethingNew", { x: 1 }));
    expect(await waitFor(() => bridge.approvals.forSession("c-4")[0])).toMatchObject({ category: "unknown", toolName: "SomethingNew" });
    await bridge.setGate("mcp", false);
    expect(JSON.parse((await waiting).stdout)).toMatchObject({
      hookSpecificOutput: { permissionDecision: "ask", permissionDecisionReason: "The Stream Deck gate for this was turned off. Decide in Claude Code." },
    });
  });

  it("lets a known harmless tool through with every gate on", async () => {
    for (const c of ["shell", "write", "mcp"] as const) await bridge.setGate(c, true);
    expect(await pretool("copilot", call("p-2", "Read", { file_path: "/Users/me/shop/README.md" }))).toEqual({ code: 0, stdout: "", stderr: "" });
    expect(bridge.approvals.forSession("p-2")).toEqual([]);
  });

  it("Lockdown denies in every agent's format without asking the deck", async () => {
    await bridge.setLockdown(true);
    const claude = await pretool("claude", call("c-5", "Edit", { file_path: "/x" }));
    expect(JSON.parse(claude.stdout)).toMatchObject({ hookSpecificOutput: { permissionDecision: "deny", permissionDecisionReason: LOCKDOWN_REASON } });
    const copilot = await pretool("copilot", call("p-3", "Bash"));
    expect(copilot.code).toBe(0);
    expect(JSON.parse(copilot.stdout)).toEqual({ permissionDecision: "deny", permissionDecisionReason: LOCKDOWN_REASON });
    const kiro = await pretool("kiro", call("sess_k2", "execute_bash"));
    expect(kiro).toEqual({ code: 2, stdout: "", stderr: `${LOCKDOWN_REASON}\n` });
    expect(bridge.approvals.pending()).toEqual([]);
  });
});

describe("kd-hook's tool lists", () => {
  /** Kiro tools kd-hook gates although Kiro's tags do not cover them (the old gate hooks let them run). */
  const KD_HOOK_ONLY = new Set(["smart_relocate", "semantic_rename"]);

  it("agree with the bridge on the Claude Code questions only its panel answers", async () => {
    const tools = JSON.parse((await runHook(home, ["_tools"], {})).stdout) as { claudeAsksItself: Record<string, boolean> };
    expect(Object.keys(tools.claudeAsksItself).sort()).toEqual([...CLAUDE_ASKS_ITSELF].sort());
  });

  it("agree with the bridge's list of gated Kiro tools", async () => {
    const r = await runHook(home, ["_tools"], {});
    const tools = JSON.parse(r.stdout) as { kiro: Record<string, string> };
    for (const [name, category] of Object.entries(GATE_COVERED)) {
      expect([name, tools.kiro[name]]).toEqual([name, category]);
    }
    for (const [name, category] of Object.entries(tools.kiro)) {
      if (category === "shell" || category === "write") expect([name, GATE_COVERED[name] ?? (KD_HOOK_ONLY.has(name) ? category : "missing")]).toEqual([name, category]);
    }
  });
});
