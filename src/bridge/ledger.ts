// Append-only event log, one JSON object per line and one file per day:
// ~/.ki-deck/data/events-YYYY-MM-DD.jsonl (mode 0600). Tool inputs are stored as a
// hash; the redacted summary is added only with ledger.storeRaw. The first line of each day
// (and the first after a start) removes the days the report can no longer read (retention.ts).

import { appendFile, mkdir } from "node:fs/promises";
import type { Approval, Decision } from "./approvals";
import type { Logger } from "./logger";
import { LEDGER_DAYS, pruneLedger } from "./retention";
import type { Agent, HookMeta, Session, ToolCall } from "./sessions";
import { ledgerFile } from "./today";

export interface LedgerEntry {
  ts: string;
  event: string; // a hook event name, "Decision" for an approval outcome, "Ungated" for a call that skipped its gate
  session: string;
  /** Only for agents other than Kiro: a line without one is Kiro's, as every line written before Claude Code and Copilot support is. */
  agent?: Agent;
  surface?: HookMeta["surface"];
  workspace: string;
  tool?: string;
  category?: string;
  input?: string; // toolKey hash
  summary?: string; // only with storeRaw
  turnMs?: number;
  decision?: Decision["kind"];
  by?: string;
  waitMs?: number;
  credits?: number; // deck sessions: credits the turn used (on Stop)
}

export class Ledger {
  private warned = false;
  /** The day's file the old days were last removed for. */
  private prunedFor?: string;

  constructor(
    private readonly dir: string,
    private readonly log: Logger,
    /** Sees every entry as it is recorded, even if writing it fails. */
    private readonly onEntry: (entry: LedgerEntry, at: Date) => void = () => undefined,
  ) {}

  record(event: string, s: Session, storeRaw: boolean, now: Date, credits?: number): Promise<void> {
    const tool = event === "PreToolUse" ? s.lastTool : undefined;
    return this.append(now, {
      ts: now.toISOString(),
      event,
      session: s.id,
      ...agentField(s.agent),
      surface: s.surface,
      workspace: s.workspace,
      ...(tool ? { tool: tool.name, category: tool.category, input: tool.key.split(":")[1] } : {}),
      ...(tool && storeRaw ? { summary: tool.summary } : {}),
      ...(event === "Stop" && s.lastTurnMs !== undefined ? { turnMs: s.lastTurnMs } : {}),
      ...(credits !== undefined ? { credits } : {}),
    });
  }

  /** A call in a gated category that ran without asking the deck. */
  ungated(s: Session, call: ToolCall, storeRaw: boolean, now: Date): Promise<void> {
    return this.append(now, {
      ts: now.toISOString(),
      event: "Ungated",
      session: s.id,
      ...agentField(s.agent),
      surface: s.surface,
      workspace: s.workspace,
      tool: call.name,
      category: call.category,
      input: call.key.split(":")[1],
      ...(storeRaw ? { summary: call.summary } : {}),
    });
  }

  /** The audit trail: one line per approval outcome. */
  decision(approval: Approval, decision: Decision, storeRaw: boolean, now: Date): Promise<void> {
    return this.append(now, {
      ts: now.toISOString(),
      event: "Decision",
      session: approval.sessionId,
      ...agentField(approval.agent),
      workspace: approval.workspace,
      tool: approval.toolName,
      category: approval.category,
      ...(storeRaw ? { summary: approval.summary } : {}),
      decision: decision.kind,
      by: decision.by,
      waitMs: now.getTime() - approval.createdAt,
    });
  }

  private async append(now: Date, entry: LedgerEntry): Promise<void> {
    this.onEntry(entry, now);
    try {
      await mkdir(this.dir, { recursive: true, mode: 0o700 });
      const file = ledgerFile(this.dir, now);
      await appendFile(file, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
      if (file !== this.prunedFor) {
        this.prunedFor = file;
        const gone = await pruneLedger(this.dir, now);
        if (gone.length) this.log.info(`ledger: removed ${gone.length} day(s) older than ${LEDGER_DAYS} days`);
      }
    } catch (err) {
      if (!this.warned) this.log.warn(`ledger: cannot write to ${this.dir}: ${(err as Error).message}`);
      this.warned = true;
    }
  }
}

/** Kiro's lines stay as they were; other agents add their name. */
function agentField(agent: Agent | undefined): { agent?: Agent } {
  return agent && agent !== "kiro" ? { agent } : {};
}
