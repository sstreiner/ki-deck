// Gates and lockdown: holds gated tool calls until a key decides, answers the decision keys, and
// keeps the two files kd-hook reads (`lockdown`, `gated`). Tier 1: it needs nothing but hooks.

import { existsSync, readFileSync } from "node:fs";
import { chmod, rename, rm, writeFile } from "node:fs/promises";
import type { Approval, ApprovalQueue, Decision } from "./approvals";
import type { Config } from "./config";
import type { Ledger } from "./ledger";
import type { Logger } from "./logger";
import type { Notifier } from "./notify";
import type { HookRequest, Reply } from "./server";
import { toolKey, type Agent, type HookEvent, type SessionRegistry } from "./sessions";
import { categorize, describe, GATE_CATEGORIES, gateCategory, isGateCategory, readsOnly, summarize, type GateCategory } from "./tools";

export const LOCKDOWN_REASON =
  "Blocked by Stream Deck lockdown. Stop, tell the user, and do not retry until they lift it.";
export const DENY_REASON = "The user denied this on Stream Deck. Do not retry the same call; ask the user or try another approach.";
/** The app whose own prompt "decide in the app" hands a call to. */
export function appName(agent: Agent | undefined): string {
  return agent === "claude" ? "Claude Code" : agent === "copilot" ? "Copilot" : "Kiro";
}
const decideInAppReason = (agent: Agent | undefined) => `The user chose to decide in ${appName(agent)}.`;
const gateOffReason = (agent: Agent | undefined) => `The Stream Deck gate for this was turned off. Decide in ${appName(agent)}.`;
/** kd-hook waits 590 s for an answer; answer a little earlier so the reply always arrives. */
const MAX_GATE_WAIT_MS = 585_000;
/**
 * Claude Code's own prompt stays open in VS Code until someone answers it, also while the Mac
 * sleeps, so the deck holds it as long as its hook may run (8 h, scripts/install/core.mjs).
 * `gate.timeoutSeconds` is for gated calls, which wait on the deck alone.
 */
export const PERMISSION_WAIT_MS = 8 * 3_600_000 - 15_000;
/**
 * Claude Code tools whose prompt is a question rather than a permission (its multiple choice): the
 * answer goes back as the tool's input, the option picked, which the deck cannot give. Never held;
 * the banner shows the question (bridge.waitingQuestion). kd-hook keeps the same list
 * (claudeAsksItself in hooks/kd-hook/agents.go). Claude's plan (ExitPlanMode) is held: Allow
 * approves it, Deny sends Claude back to planning.
 */
export const CLAUDE_ASKS_ITSELF: ReadonlySet<string> = new Set(["AskUserQuestion"]);
/** What Claude reads when the deck does not approve its plan; a deny-with-reason key adds its reason. */
export const PLAN_DENY_REASON = "The user did not approve the plan on Stream Deck. Stay in plan mode: revise the plan and present it again.";

export interface DecideOptions {
  /** Index into config denyReasons, for deny keys with a preset reason. */
  reasonIndex?: number;
  by: string;
}

export interface GatesDeps {
  paths: { lockdown: string; gated: string };
  registry: SessionRegistry;
  approvals: ApprovalQueue;
  ledger: Ledger;
  notifier: Notifier;
  settings: () => Config;
  now: () => number;
  log: Logger;
  changed: () => void;
  /** Stops every running deck turn (lockdown). */
  cancelDeckTurns: () => number;
  /** Brings a session forward (decide in the app). */
  focus: (sessionId: string) => Promise<boolean>;
}

export class Gates {
  private lockdownCached = false;
  private gatedCached = new Set<GateCategory>();

  constructor(private readonly deps: GatesDeps) {}

  /** Reads both files once, before the socket opens. */
  load(): void {
    this.lockdownCached = existsSync(this.deps.paths.lockdown);
    this.gatedCached = this.readGated();
  }

  get lockdown(): boolean {
    return this.lockdownCached;
  }

  /** Whether approvals in this category wait for the deck (the `gated` file kd-hook reads). */
  isGated(category: GateCategory): boolean {
    return this.gatedCached.has(category);
  }

  gated(): GateCategory[] {
    return [...this.gatedCached];
  }

  /** A covered tool with its gate on (or lockdown on) must send a gate request before it runs. */
  expectsGate(toolName: string): boolean {
    const gate = gateCategory(toolName);
    return gate !== undefined && (this.lockdownCached || this.gatedCached.has(gate));
  }

  /** Answers a pending approval. False when it was already answered or has gone. */
  decide(id: string, kind: Decision["kind"], options: DecideOptions): boolean {
    const { approvals } = this.deps;
    const approval = approvals.get(id);
    if (!approval) return false;
    if (kind === "deny") {
      const preset = options.reasonIndex !== undefined ? this.deps.settings().denyReasons[options.reasonIndex] : undefined;
      // Claude's plan: not "denied" but sent back, with the reason as feedback on it.
      const plan = approval.category === "plan";
      const reason = preset
        ? plan
          ? `The user did not approve the plan on Stream Deck: ${preset}. Stay in plan mode and revise the plan.`
          : `The user denied this on Stream Deck: ${preset}`
        : plan
          ? PLAN_DENY_REASON
          : DENY_REASON;
      return approvals.settle(id, { kind, reason, by: options.by });
    }
    if (kind === "ask") {
      if (approval.source === "deck") return false; // a deck session has no Kiro prompt to hand it to
      const settled = approvals.settle(id, { kind, reason: decideInAppReason(approval.agent), by: options.by });
      if (settled) void this.deps.focus(approval.sessionId);
      return settled;
    }
    return approvals.settle(id, { kind, by: options.by });
  }

  /** Turns lockdown on or off. Turning it on also denies everything waiting. */
  async setLockdown(on: boolean): Promise<void> {
    const { paths, log } = this.deps;
    if (on) {
      await writeFile(paths.lockdown, "");
      await chmod(paths.lockdown, 0o600);
      const denied = this.deps.approvals.settleAll({ kind: "deny", reason: LOCKDOWN_REASON, by: "lockdown" });
      const stopped = this.deps.cancelDeckTurns();
      log.info(`lockdown on${denied ? `, denied ${denied} waiting call(s)` : ""}${stopped ? `, stopped ${stopped} deck turn(s)` : ""}`);
    } else {
      await rm(paths.lockdown, { force: true });
      log.info("lockdown off");
    }
    this.lockdownCached = on;
    this.deps.changed();
  }

  /**
   * Turns a gate on or off by rewriting the `gated` file, as `ki-deck gate` does.
   * Calls of that category still waiting when it goes off are handed to Kiro's own prompt.
   */
  async setGate(category: GateCategory, on: boolean): Promise<void> {
    const next = new Set(this.gatedCached);
    if (on) next.add(category);
    else next.delete(category);
    const tmp = `${this.deps.paths.gated}.${process.pid}.tmp`;
    await writeFile(tmp, GATE_CATEGORIES.filter((c) => next.has(c)).map((c) => `${c}\n`).join(""), { mode: 0o600 });
    await replaceFile(tmp, this.deps.paths.gated);
    this.applyGated(next);
  }

  /**
   * Follows `ki-deck lockdown` and `ki-deck gate`, which only write the files. True when lockdown
   * changed (gate changes report themselves).
   */
  followFiles(): boolean {
    let changed = false;
    const lockdown = existsSync(this.deps.paths.lockdown);
    if (lockdown !== this.lockdownCached) {
      this.lockdownCached = lockdown;
      if (lockdown) {
        this.deps.approvals.settleAll({ kind: "deny", reason: LOCKDOWN_REASON, by: "lockdown" });
        this.deps.cancelDeckTurns();
      }
      changed = true;
    }
    this.applyGated(this.readGated());
    return changed;
  }

  /** Holds a gated tool call until a key, a timeout or a disconnect decides it. */
  async onGate(request: HookRequest): Promise<Reply> {
    const { registry, approvals } = this.deps;
    const now = this.deps.now();
    const sessionId = typeof request.event.session_id === "string" ? request.event.session_id : "";
    // kd-hook's observer normally reported this PreToolUse a moment ago; if it was lost, use this one.
    const s = (sessionId && registry.get(sessionId)) || registry.ingest(request.event, request.meta, now, "gate");
    if (!s) return askReply(`Stream Deck could not identify the session. Decide in ${appName(request.meta.agent)}.`);
    const toolName = typeof request.event.tool_name === "string" ? request.event.tool_name : "tool";
    registry.markGated(s.id, toolName, request.event.tool_input);
    if (this.lockdownCached) {
      // A denied call never runs, so no PostToolUse ends it.
      registry.toolDenied(s.id, toolName, request.event.tool_input);
      return { status: 403, body: LOCKDOWN_REASON };
    }
    // `memory` list or get: the memory gate hook runs for every memory call, but reads pass to
    // Kiro's own rules, as they did before that hook existed.
    if (readsOnly(toolName, request.event.tool_input)) return { status: 200 };

    const gate = this.deps.settings().gate;
    const { decision } = approvals.request(
      {
        sessionId: s.id,
        workspace: s.workspace,
        category: request.category || "tool",
        toolName,
        summary: summarize(toolName, request.event.tool_input),
        detail: describe(toolName, request.event.tool_input),
        createdAt: now,
        agent: s.agent,
      },
      {
        timeoutMs: Math.min(Math.max(gate.timeoutSeconds, 1) * 1000, MAX_GATE_WAIT_MS),
        onTimeout: () =>
          gate.onTimeout === "deny"
            ? { kind: "deny", reason: "Nobody answered on Stream Deck in time, so this was denied.", by: "timeout" }
            : { kind: "ask", reason: `Nobody answered on Stream Deck in time. Decide in ${appName(s.agent)}.`, by: "timeout" },
        signal: request.signal,
      },
    );
    const outcome = await decision;
    if (outcome.kind === "allow") {
      // Allowed on the deck, the agent runs it without a prompt: a long run is not "Needs you?".
      registry.toolAllowed(s.id, toolName, request.event.tool_input);
      return { status: 200 };
    }
    if (outcome.kind === "deny") {
      registry.toolDenied(s.id, toolName, request.event.tool_input);
      this.deps.changed();
      return { status: 403, body: outcome.reason ?? DENY_REASON };
    }
    // The agent shows its own prompt now; Claude Code's PermissionRequest for it must not bring it back.
    registry.toolHanded(s.id, toolName, request.event.tool_input);
    return askReply(outcome.reason ?? decideInAppReason(s.agent));
  }

  /**
   * Claude Code's own prompt for a call (kd-hook `permission`), which its VS Code panel or its
   * terminal shows next to the deck's: held until a key, the timeout, or an answer in Claude Code
   * decides. That answer shows as the call running or the turn moving on (answeredInApp), or ends
   * the hook (the request is aborted). Like Kiro's own prompts, it needs no gate. A call the deck
   * handed to that prompt (its gate) is not asked again.
   */
  async onPermission(request: HookRequest): Promise<Reply> {
    const { registry, approvals } = this.deps;
    const now = this.deps.now();
    const sessionId = typeof request.event.session_id === "string" ? request.event.session_id : "";
    const s = sessionId ? registry.get(sessionId) : undefined; // the bridge took the event in a moment ago
    if (!s) return askReply(`Stream Deck could not identify the session. Decide in ${appName(request.meta.agent)}.`);
    // Lockdown blocks what it blocks everywhere: not reads and the like (kd-hook sends them as "pass").
    if (this.lockdownCached && request.category !== "pass") return { status: 403, body: LOCKDOWN_REASON };
    const toolName = typeof request.event.tool_name === "string" ? request.event.tool_name : "tool";
    const input = request.event.tool_input;
    if (CLAUDE_ASKS_ITSELF.has(toolName)) return askReply(decideInAppReason(s.agent));
    if (registry.wasHanded(s.id, toolName, input)) return askReply(decideInAppReason(s.agent));

    const { decision } = approvals.request(
      {
        sessionId: s.id,
        workspace: s.workspace,
        category: categorize(toolName) === "plan" ? "plan" : isGateCategory(request.category) ? request.category : "tool",
        toolName,
        summary: summarize(toolName, input),
        detail: describe(toolName, input),
        createdAt: now,
        agent: s.agent,
        source: "permission",
        toolKey: toolKey(toolName, input),
        thread: threadOf(request.event),
      },
      {
        timeoutMs: PERMISSION_WAIT_MS,
        // Only when the hook is about to end: the prompt in VS Code stays open, whatever `gate.onTimeout` says.
        onTimeout: () => ({ kind: "ask", reason: `Nobody answered on Stream Deck in time. Decide in ${appName(s.agent)}.`, by: "timeout" }),
        signal: request.signal,
      },
    );
    const outcome = await decision;
    if (outcome.kind === "allow") {
      registry.toolAllowed(s.id, toolName, input);
      return { status: 200 };
    }
    if (outcome.kind === "deny") {
      registry.toolDenied(s.id, toolName, input);
      this.deps.changed();
      return { status: 403, body: outcome.reason ?? DENY_REASON };
    }
    return askReply(outcome.reason ?? decideInAppReason(s.agent));
  }

  /**
   * Claude Code's own prompt was answered in its app: the call ran or failed (its PostToolUse or
   * PostToolUseFailure), the turn went on without it (Stop, a new prompt, the session's end), or
   * Claude moved on to another call. Its request leaves the deck.
   *
   * The last: a No in the VS Code panel leaves no trace in the hooks (no PostToolUse, and the panel
   * does not end the hook; seen 2026-12-18, a `git add` prompt stayed on the deck for minutes while
   * Claude went on). But Claude Code runs shell, file and plan tools one at a time, so another
   * call in the same conversation (the same subagent, `agent_id`) means this prompt was answered.
   * Not for other tools (reads, web, MCP), which Claude Code may run side by side.
   */
  answeredInApp(sessionId: string, event: string, hookEvent: HookEvent): void {
    const waiting = this.deps.approvals.forSession(sessionId).filter((a) => a.source === "permission");
    if (waiting.length === 0) return;
    const key = toolKey(typeof hookEvent.tool_name === "string" ? hookEvent.tool_name : "", hookEvent.tool_input);
    const thread = threadOf(hookEvent);
    const runsAlone = (a: Approval) => (a.category === "shell" || a.category === "write" || a.category === "plan") && (a.thread ?? "") === thread;
    let ran: Approval[] = []; // the call ran: the registry took its PostToolUse already
    let dropped: Approval[] = []; // answered No: it never runs, so its pending entry goes too
    if (event === "PostToolUse" || event === "PostToolUseFailure") {
      // Only its own: another call's end with no PreToolUse since is a call that ran alongside.
      ran = waiting.filter((a) => a.toolKey === key);
    } else if (event === "PreToolUse") {
      // The held call's own PreToolUse came before its prompt; a new one, even the same command again, is the next call.
      dropped = waiting.filter(runsAlone);
    } else if (event === "Stop" || event === "StopFailure" || event === "Interrupt" || event === "UserPromptSubmit" || event === "SessionEnd") {
      ran = waiting; // the turn's end (also by an API error or Esc) clears every pending call
    } else {
      return;
    }
    for (const a of dropped) if (a.toolKey) this.deps.registry.toolDropped(sessionId, a.toolKey);
    for (const a of [...ran, ...dropped]) this.deps.approvals.settle(a.id, { kind: "ask", reason: `Answered in ${appName(a.agent)}.`, by: "in-app" });
  }

  /** The session left the deck (its process ended, it ended, it idled out): its own prompts go with it. */
  sessionGone(sessionId: string): void {
    for (const a of this.deps.approvals.forSession(sessionId).filter((x) => x.source === "permission")) {
      this.deps.approvals.settle(a.id, { kind: "ask", reason: `The session ended. Decide in ${appName(a.agent)}.`, by: "session-gone" });
    }
  }

  /** Every approval that starts waiting or gets settled, from any source. */
  approvalChanged(approval: Approval, decision?: Decision): void {
    const s = this.deps.registry.get(approval.sessionId);
    if (decision) {
      this.deps.notifier.approvalSettled(approval);
      this.deps.log.info(`approval ${approval.category} for ${approval.workspace}: ${decision.kind} (${decision.by})`);
      void this.deps.ledger.decision(approval, decision, this.deps.settings().ledger.storeRaw, new Date(this.deps.now()));
    } else if (s) {
      void this.deps.notifier.approvalWaiting(s, approval);
    }
    this.deps.changed();
  }

  private readGated(): Set<GateCategory> {
    try {
      return new Set(readFileSync(this.deps.paths.gated, "utf8").split("\n").map((l) => l.trim()).filter(isGateCategory));
    } catch {
      return new Set(); // no file: nothing is gated
    }
  }

  private applyGated(next: Set<GateCategory>): void {
    const off = [...this.gatedCached].filter((c) => !next.has(c));
    const on = [...next].filter((c) => !this.gatedCached.has(c));
    if (off.length === 0 && on.length === 0) return;
    this.gatedCached = next;
    // Tools kd-hook's lists do not know wait while any gate is on: the last one going off lets them go.
    const released = next.size === 0 ? [...off, "unknown"] : off;
    for (const category of released) {
      // Gates never front deck sessions or Claude Code's own prompts, so their requests stay.
      for (const a of this.deps.approvals.pending().filter((x) => x.category === category && x.source !== "deck" && x.source !== "permission")) {
        this.deps.approvals.settle(a.id, { kind: "ask", reason: gateOffReason(a.agent), by: "gate-off" });
      }
    }
    this.deps.log.info(`gates: ${[...next].join(", ") || "none"}`);
    this.deps.changed();
  }
}

/** Which conversation in a Claude Code session a hook fired in: a subagent's `agent_id`, "" for the main one. */
function threadOf(event: HookEvent): string {
  return typeof event.agent_id === "string" ? event.agent_id.slice(0, 120) : "";
}

/** kd-hook prints a 200 body to stdout, so this hands the decision to Kiro's own prompt. */
export function askReply(reason: string): Reply {
  return {
    status: 200,
    body: JSON.stringify({ hookSpecificOutput: { permissionDecision: "ask", permissionDecisionReason: reason } }),
  };
}

/**
 * Renames `from` over `to`. On Windows the target cannot be replaced while another process has
 * it open (kd-hook reading the gated file for a moment): try again shortly.
 */
async function replaceFile(from: string, to: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await rename(from, to);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (attempt >= 20 || (code !== "EPERM" && code !== "EACCES" && code !== "EBUSY")) throw err;
      await new Promise((r) => setTimeout(r, 25));
    }
  }
}
