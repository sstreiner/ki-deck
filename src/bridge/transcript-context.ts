// How full a Claude Code or Copilot chat's context window is, read from the log its hooks name.
// Tier 2: both formats are private (docs/MAINTAINING.md 6.5 lists them).
//
// - Claude Code: every hook event carries `transcript_path`; the last assistant line's
//   `message.usage` (input, cache writes and cache reads: what the model was sent) is the context
//   in use, of the window size the tool and Stop events name (`context_window.context_window_size`).
// - Copilot: Stop carries `transcript_path` (`~/.copilot/session-state/<id>/events.jsonl`, the
//   folder named after the session); the last `session.usage_record` has `inputTokens` of
//   `maxPromptTokens`.
//
// Only files inside the agents' own folders are read, and only their last part.

import { open } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { isWithin } from "./paths";

export type TranscriptAgent = "claude" | "copilot";

const record = (v: unknown): Record<string, unknown> | undefined => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined);
const count = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);

/** The lines of a log's last part, newest first; a line cut off at the start is left out. */
function linesNewestFirst(tail: string, whole: boolean): string[] {
  const lines = tail.split("\n");
  if (!whole) lines.shift();
  return lines.reverse();
}

/**
 * Claude Code: the share of `windowSize` the last model call used. Lines of subagents
 * (`isSidechain`) and of local commands (model `<synthetic>`, no tokens) do not count.
 */
export function claudeContext(tail: string, windowSize: number, whole = false): number | undefined {
  if (!(windowSize > 0)) return undefined;
  for (const line of linesNewestFirst(tail, whole)) {
    if (!line.includes('"assistant"') || !line.includes('"usage"')) continue;
    let o: Record<string, unknown> | undefined;
    try {
      o = record(JSON.parse(line));
    } catch {
      continue;
    }
    if (!o || o.type !== "assistant" || o.isSidechain === true) continue;
    const message = record(o.message);
    const usage = record(message?.usage);
    if (!usage || message?.model === "<synthetic>") continue;
    const used = count(usage.input_tokens) + count(usage.cache_creation_input_tokens) + count(usage.cache_read_input_tokens);
    if (used > 0) return (used / windowSize) * 100;
  }
  return undefined;
}

/** Copilot: the share of its prompt budget the last model call used. */
export function copilotContext(tail: string, whole = false): number | undefined {
  for (const line of linesNewestFirst(tail, whole)) {
    if (!line.includes('"session.usage_record"')) continue;
    let usage: Record<string, unknown> | undefined;
    try {
      usage = record(record(record(JSON.parse(line))?.data)?.usage);
    } catch {
      continue;
    }
    const used = count(usage?.inputTokens);
    const limit = count(usage?.maxPromptTokens);
    if (used > 0 && limit > 0) return (used / limit) * 100;
  }
  return undefined;
}

/** Up to `bytes` from the end of a file, and whether that is all of it. */
async function readTail(path: string, bytes: number): Promise<{ text: string; whole: boolean }> {
  const file = await open(path, "r");
  try {
    const { size } = await file.stat();
    const start = Math.max(0, size - bytes);
    const buffer = Buffer.alloc(size - start);
    await file.read(buffer, 0, buffer.length, start);
    return { text: buffer.toString("utf8"), whole: start === 0 };
  } finally {
    await file.close();
  }
}

/** A tool result can be a long line: look further back when the last part holds no usage. */
const TAIL_BYTES = [256 * 1024, 4 * 1024 * 1024];
/** Tool events come in bursts: one read per session in this time, the last state included. */
const SETTLE_MS = 1500;

export interface TranscriptContextOptions {
  /** Where the agents keep their logs. */
  claudeDir?: string;
  copilotDir?: string;
  /** A session's context share, in percent. */
  report: (sessionId: string, percent: number) => void;
  settleMs?: number;
}

interface Watched {
  agent: TranscriptAgent;
  path: string;
  windowSize?: number;
  timer?: NodeJS.Timeout;
}

export class TranscriptContext {
  private readonly sessions = new Map<string, Watched>();
  private readonly claudeDir: string;
  private readonly copilotDir: string;

  constructor(private readonly options: TranscriptContextOptions) {
    this.claudeDir = options.claudeDir ?? process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude");
    this.copilotDir = options.copilotDir ?? process.env.COPILOT_HOME ?? join(homedir(), ".copilot");
  }

  /** A hook event of a Claude Code or Copilot session: read its log after tool calls and at the turn's end. */
  observe(agent: TranscriptAgent, sessionId: string, event: string, payload: unknown): void {
    const p = record(payload) ?? {};
    let watched = this.sessions.get(sessionId);
    const path = this.logOf(agent, sessionId, p.transcript_path) ?? watched?.path;
    if (!path) return;
    if (!watched) this.sessions.set(sessionId, (watched = { agent, path }));
    watched.path = path;
    const size = count(record(p.context_window)?.context_window_size);
    if (size) watched.windowSize = size;
    if (event !== "PostToolUse" && event !== "PostToolUseFailure" && event !== "Stop" && event !== "SessionStart") return;
    watched.timer ??= setTimeout(() => {
      watched.timer = undefined;
      void this.read(sessionId, watched);
    }, this.options.settleMs ?? SETTLE_MS);
    watched.timer.unref?.();
  }

  forget(sessionId: string): void {
    clearTimeout(this.sessions.get(sessionId)?.timer);
    this.sessions.delete(sessionId);
  }

  stop(): void {
    for (const id of [...this.sessions.keys()]) this.forget(id);
  }

  /**
   * The log to read: the one the event names when it lies in the agent's own folder; for Copilot,
   * else the session's folder (its tool events name no log).
   */
  private logOf(agent: TranscriptAgent, sessionId: string, named: unknown): string | undefined {
    const root = agent === "claude" ? join(this.claudeDir, "projects") : join(this.copilotDir, "session-state");
    if (typeof named === "string" && named.endsWith(".jsonl")) {
      const path = resolve(named);
      if (isWithin(path, root) && path !== resolve(root)) return path;
    }
    if (agent === "copilot" && /^[0-9A-Za-z-]{1,80}$/.test(sessionId)) return join(root, sessionId, "events.jsonl");
    return undefined;
  }

  private async read(sessionId: string, watched: Watched): Promise<void> {
    if (watched.agent === "claude" && !watched.windowSize) return; // the share of what is not known
    for (const bytes of TAIL_BYTES) {
      let tail: { text: string; whole: boolean };
      try {
        tail = await readTail(watched.path, bytes);
      } catch {
        return; // not written yet, or gone
      }
      const percent = watched.agent === "claude" ? claudeContext(tail.text, watched.windowSize!, tail.whole) : copilotContext(tail.text, tail.whole);
      if (percent !== undefined) {
        if (this.sessions.get(sessionId) === watched) this.options.report(sessionId, percent);
        return;
      }
      if (tail.whole) return;
    }
  }
}
