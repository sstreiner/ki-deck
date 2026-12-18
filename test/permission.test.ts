// Claude Code's own prompts on the deck: its PermissionRequest hook (`kd-hook permission --agent
// claude`) against a running bridge. From the VS Code panel the deck shows the prompt next to
// VS Code's and either side answers it, with no gate, as Kiro's own prompts through the
// companion; from the terminal it is only reported.

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Bridge, bridgePaths, LOCKDOWN_REASON } from "../src/bridge";
import { silentLogger } from "../src/bridge/logger";
import { ledgerFile } from "../src/bridge/today";
import { runHook, type HookResult } from "./support/kd-hook";

const home = mkdtempSync(join(tmpdir(), "sdk-permission-"));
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

/** What Claude Code gives every hook command, kd-hook included (its env-vars reference). */
const HOOK_ENV = { CLAUDECODE: "1", CLAUDE_CODE_CHILD_SESSION: "1" };
const VSCODE = { ...HOOK_ENV, CLAUDE_CODE_ENTRYPOINT: "claude-vscode" };
const TERMINAL = HOOK_ENV;
let n = 0;
const bash = (session: string, command = `make #${n++}`) => ({ session_id: session, cwd: "/Users/me/shop", tool_name: "Bash", tool_input: { command } });
type Options = Parameters<typeof runHook>[4];
const pretool = (event: object, env: Record<string, string> = VSCODE, options?: Options): Promise<HookResult> =>
  runHook(home, ["pretool", "--agent", "claude"], { hook_event_name: "PreToolUse", ...event }, env, options);
const permission = (event: object, env: Record<string, string> = VSCODE, options?: Options): Promise<HookResult> =>
  runHook(home, ["permission", "--agent", "claude"], { hook_event_name: "PermissionRequest", ...event }, env, options);
const observe = (event: object, env: Record<string, string> = VSCODE, options?: Options): Promise<HookResult> =>
  runHook(home, ["observe", "--agent", "claude"], event, env, options);
const verdict = (r: HookResult) =>
  JSON.parse(r.stdout).hookSpecificOutput as { hookEventName: string; decision: { behavior: string; message?: string; updatedInput?: unknown } };
const waitingFor = (session: string) => waitFor(() => bridge.approvals.forSession(session)[0]);
const ledger = () =>
  readFileSync(ledgerFile(paths.data, new Date()), "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l) as Record<string, unknown>);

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
  // A short gate timeout: Claude Code's own prompts must not use it.
  writeFileSync(paths.config, JSON.stringify({ gate: { timeoutSeconds: 1 }, notifications: { quietHours: "" }, denyReasons: ["Explain your plan first"] }));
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

describe("Claude Code's own prompt from its VS Code panel", () => {
  it("shows on the deck without a gate, and Allow there answers it", async () => {
    const call = bash("p-1");
    await pretool(call); // no gate: reported, not held
    const answer = permission(call);
    const approval = await waitingFor("p-1");
    expect(approval).toMatchObject({ source: "permission", agent: "claude", category: "shell", toolName: "Bash", summary: expect.stringContaining("make") });
    expect(bridge.attention(bridge.registry.get("p-1")!)?.kind).toBe("approval");
    bridge.decide(approval.id, "allow", { by: "device-0" });
    const r = await answer;
    expect(r.code).toBe(0);
    expect(verdict(r)).toEqual({ hookEventName: "PermissionRequest", decision: { behavior: "allow" } });
    expect(bridge.registry.get("p-1")?.pending[0]).toMatchObject({ allowed: true });
  });

  it("denies with the deck's reason, which Claude reads", async () => {
    const call = bash("p-2");
    await pretool(call);
    const answer = permission(call);
    bridge.decide((await waitingFor("p-2")).id, "deny", { reasonIndex: 0, by: "device-0" });
    expect(verdict(await answer).decision).toEqual({ behavior: "deny", message: "The user denied this on Stream Deck: Explain your plan first" });
    expect(bridge.registry.get("p-2")?.pending).toEqual([]); // a denied call never runs
  });

  it("leaves the deck when it was answered in VS Code: the call ran, or the turn went on", async () => {
    const ran = bash("p-3");
    await pretool(ran);
    const first = permission(ran);
    await waitingFor("p-3");
    await observe({ hook_event_name: "PostToolUse", ...ran, tool_response: {} });
    expect(await first).toEqual({ code: 0, stdout: "", stderr: "" }); // VS Code's answer stands
    expect(bridge.approvals.forSession("p-3")).toEqual([]);

    const other = bash("p-3");
    await pretool(other);
    const second = permission(other);
    await waitingFor("p-3");
    await observe({ hook_event_name: "PostToolUse", ...bash("p-3", "ls"), tool_response: {} }); // another call ran: still waiting
    expect(bridge.approvals.forSession("p-3")).toHaveLength(1);
    await observe({ hook_event_name: "Stop", session_id: "p-3" });
    expect((await second).stdout).toBe("");
    expect(bridge.approvals.forSession("p-3")).toEqual([]);
    expect(ledger().filter((e) => e.session === "p-3" && e.event === "Decision").map((e) => e.by)).toEqual(["in-app", "in-app"]);
  });

  // 2026-12-18: a No in the VS Code panel left a `git add` prompt on the deck while Claude went on.
  it("leaves the deck when it was answered No in VS Code and Claude moves on to the next call", async () => {
    const refused = bash("p-10", "git add skills test");
    await pretool(refused);
    const first = permission(refused);
    await waitingFor("p-10");
    // No PostToolUse follows a No, and the panel does not end the hook: the next call is the sign.
    const write = { session_id: "p-10", cwd: "/Users/me/shop", tool_name: "Write", tool_input: { file_path: "/Users/me/shop/x.txt", content: "x" } };
    await pretool(write);
    expect((await first).stdout).toBe("");
    expect(bridge.approvals.forSession("p-10")).toEqual([]);
    expect(bridge.registry.get("p-10")?.pending.map((t) => t.name)).toEqual(["Write"]);

    // The same command again, as Claude may retry it: the earlier prompt is done, the new one waits.
    const again = bash("p-10", "git add skills");
    await pretool(again);
    const second = permission(again);
    await waitingFor("p-10");
    await pretool(again);
    expect((await second).stdout).toBe("");
    const third = permission(again);
    const approval = await waitingFor("p-10");
    expect(bridge.approvals.forSession("p-10")).toHaveLength(1);
    bridge.decide(approval.id, "allow", { by: "device-0" });
    expect(verdict(await third).decision.behavior).toBe("allow");
  });

  it("stays while a subagent of the session works, or reads run beside it", async () => {
    const call = bash("p-11");
    await pretool(call);
    const answer = permission(call);
    await waitingFor("p-11");
    await pretool({ ...bash("p-11", "make test"), agent_id: "agent-1" }); // a subagent's own call
    expect(bridge.approvals.forSession("p-11")).toHaveLength(1);
    bridge.decide(bridge.approvals.forSession("p-11")[0]!.id, "allow", { by: "device-0" });
    expect(verdict(await answer).decision.behavior).toBe("allow");

    // Claude Code runs reads side by side: a held one stays while its siblings start and end.
    const read = { session_id: "p-11", cwd: "/Users/me/shop", tool_name: "WebFetch", tool_input: { url: "https://example.com" } };
    const sibling = { session_id: "p-11", cwd: "/Users/me/shop", tool_name: "Grep", tool_input: { pattern: "todo" } };
    await pretool(read);
    const fetching = permission(read);
    await waitingFor("p-11");
    await pretool(sibling);
    await observe({ hook_event_name: "PostToolUse", ...sibling, tool_response: {} });
    expect(bridge.approvals.forSession("p-11").map((a) => a.toolName)).toEqual(["WebFetch"]);
    bridge.decide(bridge.approvals.forSession("p-11")[0]!.id, "allow", { by: "device-0" });
    expect(verdict(await fetching).decision.behavior).toBe("allow");
  });

  it("is not asked again for a call the deck handed to it", async () => {
    await bridge.setGate("shell", true);
    const call = bash("p-4");
    const gated = pretool(call);
    bridge.decide((await waitingFor("p-4")).id, "ask", { by: "device-0" }); // Decide in Claude Code
    expect(JSON.parse((await gated).stdout).hookSpecificOutput.permissionDecision).toBe("ask");
    expect(await permission(call)).toEqual({ code: 0, stdout: "", stderr: "" });
    expect(bridge.approvals.forSession("p-4")).toEqual([]);
  });

  // 2026-12-16: a prompt left the deck after the gate's 585 s while the Mac slept, and VS Code still asked.
  it("stays on the deck as long as VS Code asks, not for the gate's timeout", async () => {
    const call = bash("p-6");
    await pretool(call);
    const answer = permission(call);
    await waitingFor("p-6");
    await new Promise((r) => setTimeout(r, 1500)); // past gate.timeoutSeconds (1 s here)
    expect(bridge.approvals.forSession("p-6")).toHaveLength(1);
    bridge.decide(bridge.approvals.forSession("p-6")[0]!.id, "allow", { by: "device-0" });
    expect(verdict(await answer).decision.behavior).toBe("allow");
  });

  // 2026-12-16: Claude's multiple-choice question showed as a "tool" request, and Deny refused it.
  it("leaves Claude's multiple choice to Claude Code, and shows what it asks", async () => {
    const call = {
      session_id: "p-7",
      cwd: "/Users/me/shop",
      tool_name: "AskUserQuestion",
      tool_input: { questions: [{ question: "Which framework?", header: "Framework", options: [{ label: "React" }, { label: "Vue" }], multiSelect: false }] },
    };
    await pretool(call);
    // It needs you from its PreToolUse on, before Claude Code runs PermissionRequest.
    expect(bridge.attention(bridge.registry.get("p-7")!)?.kind).toBe("may-need-you");
    expect(bridge.waitingQuestion()).toMatchObject({ session: { id: "p-7" }, call: { category: "question", summary: "Framework", question: "Which framework? React / Vue" } });
    expect(await permission(call)).toEqual({ code: 0, stdout: "", stderr: "" });
    expect(bridge.approvals.forSession("p-7")).toEqual([]);
    await observe({ hook_event_name: "PostToolUse", ...call, tool_response: {} });
    expect(bridge.waitingQuestion()).toBeUndefined();
  });

  it("puts Claude's plan on Allow and Deny: Allow hands the plan back, Deny sends Claude back to planning", async () => {
    const input = { plan: "## Refactor auth\n1. Extract the token check\n2. Add tests", planFilePath: "/Users/me/.claude/plans/auth.md" };
    const plan = { session_id: "p-9", cwd: "/Users/me/shop", tool_name: "ExitPlanMode", tool_input: input };
    await pretool(plan);
    const approving = permission(plan);
    const approval = await waitingFor("p-9");
    expect(approval).toMatchObject({ category: "plan", summary: "Refactor auth", detail: "Refactor auth ⏎ 1. Extract the token check ⏎ 2. Add tests" });
    bridge.decide(approval.id, "allow", { by: "device-0" });
    expect(verdict(await approving).decision).toEqual({ behavior: "allow", updatedInput: input });
    await observe({ hook_event_name: "PostToolUse", ...plan, tool_response: {} });

    await pretool(plan);
    const sentBack = permission(plan);
    bridge.decide((await waitingFor("p-9")).id, "deny", { reasonIndex: 0, by: "device-0" });
    expect(verdict(await sentBack).decision).toEqual({
      behavior: "deny",
      message: "The user did not approve the plan on Stream Deck: Explain your plan first. Stay in plan mode and revise the plan.",
    });
  });

  it("leaves the deck with its session", async () => {
    const call = bash("p-8");
    await pretool(call);
    const answer = permission(call);
    await waitingFor("p-8");
    bridge.registry.removeWhere((s) => s.id === "p-8", "process-exited");
    expect((await answer).stdout).toBe("");
    expect(bridge.approvals.forSession("p-8")).toEqual([]);
  });

  it("leaves the deck, and the session stops working, when Esc or an API error ends the turn", async () => {
    for (const end of ["Interrupt", "StopFailure"]) {
      const call = bash("p-12");
      await pretool(call);
      const answer = permission(call);
      await waitingFor("p-12");
      await observe({ hook_event_name: end, session_id: "p-12" });
      expect((await answer).stdout, end).toBe("");
      expect(bridge.approvals.forSession("p-12"), end).toEqual([]);
      expect(bridge.registry.get("p-12"), end).toMatchObject({ state: "done", pending: [] });
    }
  });

  it("stays when a gate is turned off, and lockdown denies it", async () => {
    await bridge.setGate("shell", true);
    await bridge.setGate("shell", false);
    const call = bash("p-5");
    await pretool(call);
    const answer = permission(call);
    await waitingFor("p-5");
    await bridge.setGate("write", true);
    await bridge.setGate("write", false); // the last gate going off releases gated calls only
    expect(bridge.approvals.forSession("p-5")).toHaveLength(1);
    await bridge.setLockdown(true);
    expect(verdict(await answer).decision).toEqual({ behavior: "deny", message: LOCKDOWN_REASON });
    // Lockdown leaves reads alone, here as everywhere: a WebFetch prompt is still held.
    const read = { session_id: "p-5", cwd: "/Users/me/shop", tool_name: "WebFetch", tool_input: { url: "https://example.com" } };
    await pretool(read);
    const fetching = permission(read);
    const approval = await waitingFor("p-5");
    expect(approval.toolName).toBe("WebFetch");
    bridge.decide(approval.id, "allow", { by: "device-0" });
    expect(verdict(await fetching).decision.behavior).toBe("allow");
  });
});

// 2026-12-18: an eval script run by Claude Code in VS Code started `claude -p` runs, which showed
// as "repo" sessions that need you, held their prompts, and opened a new VS Code window on a press.
describe("Claude Code started by another Claude Code session", () => {
  // The eval run's process tree: kd-hook's parent (any PID the fixture does not list) is that
  // `claude -p`, below the script, below the panel's `claude`.
  const nested = {
    procs: {
      "*": { ppid: 7001, exe: "claude" },
      "7001": { ppid: 7000, exe: "/opt/homebrew/bin/python3" },
      "7000": { ppid: 1, exe: "/Users/me/.vscode/extensions/anthropic.claude-code-2.1.346-darwin-arm64/resources/native-binary/claude" },
    },
  };

  it("is neither on the deck nor held, but gates and lockdown still decide its calls", async () => {
    const call = bash("u-1", "systemctl restart flexlm_saltd");
    await observe({ hook_event_name: "SessionStart", session_id: "u-1" }, VSCODE, nested);
    await pretool(call, VSCODE, nested);
    expect(await permission(call, VSCODE, nested)).toEqual({ code: 0, stdout: "", stderr: "" });
    expect(bridge.registry.get("u-1")).toBeUndefined();
    expect(bridge.approvals.pending()).toEqual([]);

    await bridge.setGate("shell", true);
    const gated = pretool(call, VSCODE, nested);
    bridge.decide((await waitingFor("u-1")).id, "deny", { by: "device-0" });
    expect(JSON.parse((await gated).stdout).hookSpecificOutput.permissionDecision).toBe("deny");
    await bridge.setGate("shell", false);
    await bridge.setLockdown(true);
    expect(JSON.parse((await pretool(call, VSCODE, nested)).stdout).hookSpecificOutput.permissionDecision).toBe("deny");
  });

  // 0.16.1 took CLAUDE_CODE_CHILD_SESSION for the sign, which Claude Code sets for every hook.
  it("does not take a session for nested by the variables Claude Code gives every hook", async () => {
    await observe({ hook_event_name: "SessionStart", session_id: "u-2" }, VSCODE);
    expect(bridge.registry.get("u-2")).toMatchObject({ agent: "claude", surface: "ide" });
  });
});

// 2026-12-16: the terminal (Claude Code 2.1.349) showed its prompt at once while a 20 s hook ran.
describe("Claude Code's own prompt from the terminal", () => {
  it("shows on the deck as from VS Code, and Allow or Deny there answers it", async () => {
    const call = bash("t-1");
    await pretool(call, TERMINAL);
    const answer = permission(call, TERMINAL);
    const approval = await waitingFor("t-1");
    expect(approval).toMatchObject({ source: "permission", agent: "claude", category: "shell" });
    expect(bridge.approvalSurface(approval)).toBe("cli");
    bridge.decide(approval.id, "allow", { by: "device-0" });
    expect(verdict(await answer).decision.behavior).toBe("allow");

    const denied = bash("t-1");
    await pretool(denied, TERMINAL);
    const refusal = permission(denied, TERMINAL);
    bridge.decide((await waitingFor("t-1")).id, "deny", { by: "device-0" });
    expect(verdict(await refusal).decision.behavior).toBe("deny");
  });

  it("leaves the deck when it was answered in the terminal, and leaves Claude's own questions to it", async () => {
    const call = bash("t-2");
    await pretool(call, TERMINAL);
    const answer = permission(call, TERMINAL);
    await waitingFor("t-2");
    await observe({ hook_event_name: "PostToolUse", ...call, tool_response: {} }, TERMINAL);
    expect((await answer).stdout).toBe("");
    expect(bridge.approvals.forSession("t-2")).toEqual([]);

    const question = { session_id: "t-2", cwd: "/Users/me/shop", tool_name: "AskUserQuestion", tool_input: { questions: [] } };
    await pretool(question, TERMINAL);
    expect(await permission(question, TERMINAL)).toEqual({ code: 0, stdout: "", stderr: "" });
    expect(bridge.attention(bridge.registry.get("t-2")!)?.kind).toBe("may-need-you"); // without the 10 s wait
  });
});
