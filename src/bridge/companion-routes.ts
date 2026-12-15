// What the companion extension posts to the bridge: its command stream, context use, results of
// setting and usage requests, and Kiro's own approval prompts. Tier 2: it rests on Kiro's agent
// hub, which is private. In a VS Code window it only opens the stream and answers `copilot-usage`.

import { basename } from "node:path";
import type { ApprovalQueue, Decision } from "./approvals";
import { askInput, companionCategory, parsePostedAsk } from "./companion";
import { parseCompanionInfo, type CompanionConfigResult, type Companions } from "./companions";
import { KIRO_BUNDLE } from "./focus";
import { LOCKDOWN_REASON } from "./gates";
import type { Logger } from "./logger";
import type { Reply } from "./server";
import type { HookMeta, Session, SessionRegistry } from "./sessions";
import type { SessionSettings } from "./session-settings";
import { describe, summarize } from "./tools";

/**
 * A native Kiro prompt has no agent-side timeout: Kiro's own dialog waits for the user. This
 * is only a backstop so a forgotten prompt eventually leaves the deck; the companion aborts the
 * request as soon as Kiro reports the ask resolved, which is the normal way it ends.
 */
const COMPANION_ASK_TIMEOUT_MS = 30 * 60_000;
/** A chat seen only through Kiro's prompts is reported in /v1/health this long after its last one. */
const NO_HOOKS_REPORT_MS = 12 * 3_600_000;
/** At most this many such chats are remembered (the oldest is dropped). */
const NO_HOOKS_MAX = 50;
/** Origin of a session first seen through the companion: an IDE window, process unknown. */
const COMPANION_ORIGIN: HookMeta = { surface: "ide", bundle: KIRO_BUNDLE, term: "", termSession: "", tmuxPane: "", tty: "" };

export interface CompanionRoutesDeps {
  registry: SessionRegistry;
  approvals: ApprovalQueue;
  companions: Companions;
  sessionSettings: Pick<SessionSettings, "ownerLost" | "contextReported">;
  lockdown: () => boolean;
  /** A companion that reads Copilot's quota connected. */
  copilotWindow?: () => void;
  now: () => number;
  log: Logger;
  changed: () => void;
}

export class CompanionRoutes {
  /**
   * IDE chats that reach the deck only through Kiro's own prompts: their window runs no hooks
   * (Kiro IDE 1.6.8 keeps them off in a window opened before its folder was trusted). Session ID
   * to workspace and the time of the last prompt, for the log and `doctor`.
   */
  private readonly noHooks = new Map<string, { workspace: string; at: number }>();

  constructor(private readonly deps: CompanionRoutesDeps) {}

  /** A companion opened its command stream (one per Kiro or VS Code window). */
  connect(hello: unknown, write: (line: string) => void): (() => void) | undefined {
    const { companions, log } = this.deps;
    const info = parseCompanionInfo(hello);
    if (!info) return undefined;
    log.info(`companion ${info.version || "?"} connected (${info.app === "vscode" ? "VS Code, " : ""}pid ${info.pid}, ${info.folders.length} folder(s))`);
    const remove = companions.add(info, write);
    if (info.features?.includes("copilot-usage")) this.deps.copilotWindow?.();
    this.deps.changed();
    return () => {
      const lostSessions = companions.sessionsFor(info.pid);
      remove();
      for (const sessionId of lostSessions) this.deps.sessionSettings.ownerLost(sessionId);
      this.deps.changed();
      log.info(`companion pid ${info.pid} disconnected`);
    };
  }

  /** How full an IDE chat's context window is: 204 when taken, 404 for a session not on the deck. */
  context(body: unknown): Reply {
    const { registry, companions, sessionSettings } = this.deps;
    const b = body as { pid?: unknown; sessionId?: unknown; percent?: unknown };
    if (typeof b.sessionId !== "string" || typeof b.percent !== "number") return { status: 400, body: "expected sessionId and percent" };
    if (!registry.get(b.sessionId)) return { status: 404, body: "unknown session" };
    if (typeof b.pid === "number") {
      if (companions.claim(b.pid, b.sessionId)) {
        sessionSettings.ownerLost(b.sessionId);
        this.deps.changed();
      }
      sessionSettings.contextReported(b.sessionId);
    }
    if (registry.setContext(b.sessionId, b.percent)) this.deps.changed();
    return { status: 204 };
  }

  /** Completes a live IDE setting request sent through one companion window. */
  configResult(body: unknown): Reply {
    const value = body as { pid?: unknown; requestId?: unknown; ok?: unknown; configOptions?: unknown; error?: unknown };
    if (
      typeof value.pid !== "number" ||
      !Number.isInteger(value.pid) ||
      typeof value.requestId !== "string" ||
      !/^config-[0-9a-f-]{36}$/.test(value.requestId) ||
      typeof value.ok !== "boolean"
    ) {
      return { status: 400, body: "expected pid, requestId and ok" };
    }
    const result: CompanionConfigResult = {
      ok: value.ok,
      ...(Array.isArray(value.configOptions) ? { configOptions: value.configOptions } : {}),
      ...(typeof value.error === "string" ? { error: value.error.slice(0, 500) } : {}),
    };
    return this.deps.companions.settleConfig(value.pid, value.requestId, result)
      ? { status: 204 }
      : { status: 404, body: "unknown setting request" };
  }

  /** Completes a usage request sent to one companion window; parseUsage checks the result. */
  usageResult(body: unknown): Reply {
    const value = body as { pid?: unknown; requestId?: unknown; ok?: unknown; result?: unknown; error?: unknown };
    if (
      typeof value.pid !== "number" ||
      !Number.isInteger(value.pid) ||
      typeof value.requestId !== "string" ||
      !/^usage-[0-9a-f-]{36}$/.test(value.requestId) ||
      typeof value.ok !== "boolean"
    ) {
      return { status: 400, body: "expected pid, requestId and ok" };
    }
    const settled = this.deps.companions.settleUsage(value.pid, value.requestId, {
      ok: value.ok,
      ...(value.result !== undefined ? { result: value.result } : {}),
      ...(typeof value.error === "string" ? { error: value.error.slice(0, 500) } : {}),
    });
    return settled ? { status: 204 } : { status: 404, body: "unknown usage request" };
  }

  /**
   * A native Kiro prompt the companion extension observed in an IDE window. It joins the same
   * approval queue the gate uses, so Allow, Deny and Decide in Kiro act on it. The reply tells
   * the companion how to answer Kiro's hub (`allow` / `deny` + reason), or `ask` to leave the
   * call to Kiro's own dialog. The request is held open until a key decides, the backstop
   * timeout passes, or the companion disconnects because Kiro resolved the ask.
   */
  async ask(raw: unknown, signal: AbortSignal): Promise<Reply> {
    const { registry, approvals, log } = this.deps;
    const ask = parsePostedAsk(raw);
    if (!ask) return { status: 400, body: "unusable ask" };
    if (this.deps.lockdown()) {
      log.info(`companion ask ${ask.toolCallId} (${ask.sessionId}) denied by lockdown`);
      return companionReply({ kind: "deny", reason: LOCKDOWN_REASON, by: "lockdown" });
    }
    const now = this.deps.now();
    const toolName = ask.toolId ?? "tool";
    const input = askInput(ask);
    // Kiro's hub uses the same session IDs as the hooks. A session the hooks never reported
    // still gets a Session key and an Inbox entry while its prompt waits.
    const session = registry.touch(ask.sessionId, COMPANION_ORIGIN, ask.workspaceRoot ?? "", now);
    if (session.promptOnly) this.noteNoHooks(session, now);
    const { decision } = approvals.request(
      {
        sessionId: ask.sessionId,
        workspace: session.workspace || (ask.workspaceRoot ? basename(ask.workspaceRoot) : ""),
        category: companionCategory(ask),
        toolName,
        summary: summarize(toolName, input),
        detail: describe(toolName, input),
        createdAt: now,
        source: "companion",
      },
      {
        timeoutMs: COMPANION_ASK_TIMEOUT_MS,
        onTimeout: () => ({ kind: "ask", reason: "Nobody answered on Stream Deck. Decide in Kiro.", by: "timeout" }),
        signal,
      },
    );
    return companionReply(await decision);
  }

  /** A hook event arrived for this session: its window runs hooks after all. */
  hookArrived(sessionId: unknown): void {
    if (typeof sessionId === "string" && this.noHooks.delete(sessionId)) {
      this.deps.log.info(`session ${sessionId} sends hook events again`);
    }
  }

  /** Workspaces with a chat seen only through Kiro's prompts lately (see `noteNoHooks`). */
  noHooksWorkspaces(): string[] {
    const since = this.deps.now() - NO_HOOKS_REPORT_MS;
    const names = [...this.noHooks.values()].filter((e) => e.at >= since).map((e) => e.workspace || "unknown folder");
    return [...new Set(names)];
  }

  /**
   * A chat whose prompt reached the deck though its hooks never reported it. Its Session key
   * appears with each prompt and leaves with it, so say once why, and keep it for `doctor`.
   */
  private noteNoHooks(s: Session, now: number): void {
    const known = this.noHooks.has(s.id);
    this.noHooks.delete(s.id); // re-inserted last: the Map keeps the oldest first
    this.noHooks.set(s.id, { workspace: s.workspace, at: now });
    if (this.noHooks.size > NO_HOOKS_MAX) this.noHooks.delete(this.noHooks.keys().next().value!);
    if (known) return;
    this.deps.log.warn(
      `session ${s.id} (${s.workspace || "no workspace"}) reaches the deck only through Kiro's approval prompts: ` +
        "its Kiro window runs no hooks. Kiro keeps them off in a window opened before its folder was trusted; reload that window.",
    );
  }
}

/**
 * The companion's answer: the decision kind, and the rejection reason for a deny (which the
 * agent sees). On `ask` the companion answers nothing and Kiro's own dialog stays open.
 */
function companionReply(decision: Decision): Reply {
  return {
    status: 200,
    body: JSON.stringify({ kind: decision.kind, ...(decision.reason ? { reason: decision.reason } : {}) }),
  };
}
