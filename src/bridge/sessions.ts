// Session registry: turns the stream of Kiro hook events into per-session state.
// Pure apart from the injected clock values and `isAlive`, so it is unit-tested directly.

import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { pathBasename, windowFolder } from "./paths";
import { categorize, describe, summarize, type ToolCategory } from "./tools";

/** Where a session runs. `deck`: a session the plugin itself started over ACP (src/bridge/deck.ts). */
export type Surface = "ide" | "cli" | "deck";

/**
 * Which agent runs the session. kd-hook names it in the `X-KD-Agent` header (its `--agent` option);
 * without one it is Kiro, which is what every hook file before Claude Code and Copilot support sent.
 * Session IDs stay the agents' own: Kiro's are `sess_<uuid>`, Claude Code's and Copilot's are UUIDs.
 */
export type Agent = "kiro" | "claude" | "copilot";
export const AGENTS: readonly Agent[] = ["kiro", "claude", "copilot"];

/** The agent named in a header or a ledger line, or undefined for anything else. */
export function parseAgent(value: unknown): Agent | undefined {
  return typeof value === "string" && (AGENTS as readonly string[]).includes(value) ? (value as Agent) : undefined;
}
export type SessionState = "idle" | "working" | "done" | "stale";
export type AttentionKind = "approval" | "ungated" | "may-need-you" | "done";

/** Lower is more urgent. A call that skipped its gate comes right after calls that wait. */
export const ATTENTION_PRIORITY: Record<AttentionKind, number> = { approval: 0, ungated: 1, "may-need-you": 2, done: 3 };

/** Lets the bridge put approvals (which the registry does not know) ahead of everything else. */
export type AttentionOverride = (s: Session) => Attention | undefined;

/** Where a session runs, from the `X-KD-*` headers kd-hook sends. */
export interface Origin {
  bundle: string; // __CFBundleIdentifier of the app the harness inherited
  term: string; // TERM_PROGRAM
  termSession: string; // ITERM_SESSION_ID or TERM_SESSION_ID
  tmuxPane: string;
  tty: string;
  pid?: number; // the agent harness process
  /** The harness and its ancestors, nearest first: finds the IDE terminal kiro-cli runs in. */
  ancestors?: number[];
  /** The folder the agent's window opened (Claude Code, Copilot); unlike cwd it does not follow `cd`. */
  project?: string;
}

export interface HookMeta extends Origin {
  surface: Surface;
  /** Absent: Kiro (older kd-hooks, the companion, deck sessions). */
  agent?: Agent;
}

/** Kiro hook payload (stdin JSON). Everything is untrusted input. */
export interface HookEvent {
  hook_event_name?: unknown;
  session_id?: unknown;
  /** Claude Code: the subagent or teammate a hook fired in; absent in the main conversation. */
  agent_id?: unknown;
  cwd?: unknown;
  tool_name?: unknown;
  tool_input?: unknown;
  spec_name?: unknown;
  task_name?: unknown;
  prompt?: unknown;
}

export interface ToolCall {
  key: string;
  name: string;
  category: ToolCategory;
  summary: string;
  since: number;
  /** Its gate was on (or lockdown) when it started, so a gate request had to come. Set by the bridge. */
  expectGate?: boolean;
  /** A gate request for this call reached the bridge. */
  gated?: boolean;
  /** The deck allowed it, so the agent runs it without a prompt of its own: it never "may need you". */
  allowed?: boolean;
  /** The user looked at the session while this call showed "Needs you?" (a press): it stops asking for attention. */
  seen?: boolean;
  /** The agent's own prompt for it is showing (Claude Code's PermissionRequest): it needs you now, not after a while. */
  asking?: boolean;
  /** The deck handed it to the agent's own prompt (Decide in, a timeout, a gate turned off): the deck does not ask again. */
  handed?: boolean;
  /** Claude's own question in full (its text and options, redacted), for the request banner. */
  question?: string;
}

/** Tool calls in gated categories that ran without their gate hook asking the deck. */
export interface UngatedAlert {
  tool: string;
  category: ToolCategory;
  summary: string;
  at: number; // the last one
  count: number;
}

export interface Session {
  id: string;
  /** Set by the session's first event and kept: one session never changes agents. */
  agent: Agent;
  cwd: string;
  workspace: string;
  surface: Surface;
  origin: Origin;
  state: SessionState;
  firstSeen: number;
  lastEvent: number;
  /** When its last turn started (first seen until then). Orders the session keys. */
  activeAt: number;
  turnStartedAt?: number;
  doneAt?: number;
  lastTurnMs?: number;
  pending: ToolCall[]; // tool calls started but not finished (sub-agents can run several)
  lastTool?: ToolCall;
  compacting: boolean;
  task?: { spec: string; task: string; running: boolean };
  counts: { prompts: number; tools: number; turns: number };
  acknowledged: boolean; // a finished turn the user has seen
  ungated?: UngatedAlert; // until the user focuses the session or holds its key
  /** Known only from a native Kiro prompt the companion saw; no hook event yet. */
  promptOnly?: boolean;
  /** Share of the model's context window in use (0..100), from the companion for IDE chats. */
  contextPercent?: number;
}

export interface Attention {
  kind: AttentionKind;
  since: number;
  /** For approvals: "<category>: <summary>" of the waiting call. */
  detail?: string;
  category?: string;
}

export type RemovalReason = "session-end" | "process-exited" | "idle-expired" | "app-quit" | "dismissed" | "prompt-ended";

export interface RegistryOptions {
  mayNeedYouMs: () => number;
  staleMs: () => number;
  idleExpiryMs: () => number;
  isAlive: (pid: number) => boolean;
  onRemove?: (s: Session, reason: RemovalReason) => void;
  /** A session appeared: through a hook event (its name), or a native prompt ("prompt"). */
  onAdd?: (s: Session, by: string) => void;
  /** A tool call finished (PostToolUse). Denied calls never finish. */
  onToolDone?: (s: Session, call: ToolCall, now: number) => void;
  /** The user's home folder, which is no window's folder (windowFolder). Default: this user's. */
  home?: string;
}

/** Tool categories Kiro may stop to ask about. A long-pending call here "may need you". */
const PROMPTING: ReadonlySet<ToolCategory> = new Set(["shell", "write", "mcp"]);

/**
 * Tools Kiro also runs on its own after a turn's Stop, in the same session, with no prompt and no
 * Stop of their own: memory reflection (a chat's "Memory reflection" setting; Kiro turns it on per
 * account) calls `memory` some seconds to a minute after the turn ended. Such a call must not
 * reopen the turn, or the session would show Working, then Stale, until the idle timeout. Within a
 * turn they count like any other tool.
 */
const AFTER_TURN_TOOLS: ReadonlySet<string> = new Set(["memory"]);

const isToolEvent = (name: string): boolean => name === "PreToolUse" || name === "PostToolUse" || name === "PostToolUseFailure";

export function toolKey(name: string, input: unknown): string {
  const digest = createHash("sha256").update(JSON.stringify(input ?? null)).digest("hex");
  return `${name}:${digest.slice(0, 16)}`;
}

/**
 * A call that has run long enough that the agent may be showing its own prompt for it, or whose
 * prompt the agent said it shows (Claude Code's PermissionRequest from its terminal). Not one
 * the deck allowed (no prompt follows), and not one the user already looked at: a long build
 * would otherwise hold the Inbox's first place until it ends.
 */
function mayNeedYou(t: ToolCall, now: number, mayNeedYouMs: number): boolean {
  if (t.allowed || t.seen) return false;
  return t.asking === true || (PROMPTING.has(t.category) && now - t.since >= mayNeedYouMs);
}

export function attentionOf(s: Session, now: number, mayNeedYouMs: number): Attention | undefined {
  if (s.ungated) {
    const u = s.ungated;
    return { kind: "ungated", since: u.at, detail: `${u.category}: ${u.summary}`, category: u.category };
  }
  if (s.state === "working" || s.state === "stale") {
    const waiting = s.pending.find((t) => mayNeedYou(t, now, mayNeedYouMs));
    if (waiting) return { kind: "may-need-you", since: waiting.since };
  }
  if (s.state === "done" && !s.acknowledged && s.doneAt !== undefined) return { kind: "done", since: s.doneAt };
  return undefined;
}

const str = (v: unknown): string => (typeof v === "string" ? v : "");

export class SessionRegistry {
  private readonly sessions = new Map<string, Session>();

  constructor(private readonly options: RegistryOptions) {}

  get(id: string): Session | undefined {
    return this.sessions.get(id);
  }

  all(): Session[] {
    return [...this.sessions.values()];
  }

  /**
   * Applies one hook event. Returns the session it touched, or undefined for unusable events.
   * `from: "gate"` is a gate request whose observe event never arrived: it always gets a session,
   * background work included, because the approval it waits for needs one.
   */
  ingest(event: HookEvent, meta: HookMeta, now: number, from: "observe" | "gate" = "observe"): Session | undefined {
    const id = str(event.session_id);
    const name = str(event.hook_event_name);
    if (!id || !name) return undefined;
    if (name === "SessionEnd") {
      const ended = this.sessions.get(id);
      if (ended) this.remove(ended, "session-end");
      return undefined;
    }

    const known = this.sessions.get(id);
    // Background work alone does not bring back a session the user removed (or one the bridge
    // never saw): its next prompt or turn tool does, or a gate request for it.
    if (!known && from === "observe" && isToolEvent(name) && AFTER_TURN_TOOLS.has(str(event.tool_name))) return undefined;
    const s = known ?? this.create(id, meta, now);
    this.updateOrigin(s, meta, str(event.cwd));
    s.lastEvent = now;
    s.promptOnly = undefined;
    if (!known) this.options.onAdd?.(s, name);

    switch (name) {
      case "UserPromptSubmit":
        s.state = "working";
        s.turnStartedAt = now;
        s.activeAt = now;
        s.doneAt = undefined;
        s.pending = [];
        s.acknowledged = false;
        s.counts.prompts++;
        break;
      case "PreToolUse": {
        const toolName = str(event.tool_name) || "tool";
        const category = categorize(toolName);
        const call: ToolCall = {
          key: toolKey(toolName, event.tool_input),
          name: toolName,
          category,
          summary: summarize(toolName, event.tool_input),
          since: now,
          // Claude's multiple choice always waits for the user: it needs you from the start.
          ...(category === "question" ? { question: describe(toolName, event.tool_input), asking: true } : {}),
        };
        s.lastTool = call;
        s.counts.tools++;
        if (this.afterTurn(s, toolName)) break; // the turn stays finished; nothing to wait for
        this.resume(s, now);
        s.pending.push(call);
        break;
      }
      case "PostToolUse":
      case "PostToolUseFailure": { // Claude Code and Copilot report a failed call separately
        const toolName = str(event.tool_name);
        const done = this.removePending(s, toolName, event.tool_input);
        if (!this.afterTurn(s, toolName)) this.resume(s, now);
        if (done) this.options.onToolDone?.(s, done, now);
        break;
      }
      case "Stop":
      // Claude Code ends a turn without Stop when an API error ends it (StopFailure) or Esc does (Interrupt).
      case "StopFailure":
      case "Interrupt":
        s.state = "done";
        s.doneAt = now;
        s.lastTurnMs = s.turnStartedAt !== undefined ? now - s.turnStartedAt : undefined;
        s.turnStartedAt = undefined;
        s.pending = [];
        s.acknowledged = false;
        s.counts.turns++;
        break;
      case "PermissionRequest": {
        // Claude Code shows its own prompt for this call now (no tool_use_id: matched by input).
        const call = this.findPending(s, str(event.tool_name), event.tool_input);
        if (call) call.asking = true;
        break;
      }
      case "PreCompact":
        s.compacting = true;
        break;
      case "PostCompact":
        s.compacting = false;
        break;
      case "PreTaskExec":
        s.task = { spec: str(event.spec_name), task: str(event.task_name), running: true };
        break;
      case "PostTaskExec":
        if (s.task) s.task.running = false;
        break;
      default: // SessionStart and anything new: presence only
        break;
    }
    return s;
  }

  /**
   * A native Kiro prompt the companion saw for this session. Creates the session when its hooks
   * never reported it (opened before the hooks were installed), so the prompt shows on a Session
   * key and in the Inbox. Such a session is `promptOnly` until a hook event arrives.
   */
  touch(id: string, meta: HookMeta, cwd: string, now: number): Session {
    let s = this.sessions.get(id);
    if (!s) {
      s = this.create(id, meta, now);
      this.updateOrigin(s, meta, cwd);
      s.promptOnly = true;
      this.options.onAdd?.(s, "prompt");
    }
    s.lastEvent = now;
    return s;
  }

  /**
   * How full the session's context window is, in percent (clamped, one decimal). Ignored for
   * sessions the registry does not know: context alone never puts a session on a key.
   * True when the value changed.
   */
  setContext(id: string, percent: number): boolean {
    const s = this.sessions.get(id);
    if (!s || !Number.isFinite(percent)) return false;
    const value = Math.round(Math.max(0, Math.min(100, percent)) * 10) / 10;
    if (s.contextPercent === value) return false;
    s.contextPercent = value;
    return true;
  }

  /** The user cleared the session's key. Any later hook event brings it back, except background work (AFTER_TURN_TOOLS). */
  dismiss(id: string): boolean {
    const s = this.sessions.get(id);
    if (!s) return false;
    this.remove(s, "dismissed");
    return true;
  }

  /** A gated call that was denied never runs, so no PostToolUse will clear it. */
  toolDenied(id: string, toolName: string, input: unknown): void {
    const s = this.sessions.get(id);
    if (s) this.removePending(s, toolName, input);
  }

  /** A gate request arrived for this call. False when the call is not pending (its PreToolUse was lost). */
  markGated(id: string, toolName: string, input: unknown): boolean {
    const s = this.sessions.get(id);
    if (!s) return false;
    const key = toolKey(toolName, input);
    const call = s.pending.find((t) => t.key === key && !t.gated) ?? s.pending.find((t) => t.name === toolName && !t.gated);
    if (call) call.gated = true;
    return call !== undefined;
  }

  /** Records a call that ran without its gate. True when the session had no such alert yet. */
  flagUngated(s: Session, call: ToolCall, now: number): boolean {
    const first = s.ungated === undefined;
    s.ungated = { tool: call.name, category: call.category, summary: call.summary, at: now, count: (s.ungated?.count ?? 0) + 1 };
    return first;
  }

  /** The deck allowed this call: the agent runs it without asking. */
  toolAllowed(id: string, toolName: string, input: unknown): void {
    const s = this.sessions.get(id);
    if (!s) return;
    const key = toolKey(toolName, input);
    const call = s.pending.find((t) => t.key === key && !t.allowed) ?? s.pending.find((t) => t.name === toolName && !t.allowed);
    if (call) call.allowed = true;
  }

  /** The deck handed this call to the agent's own prompt: when that prompt shows, the deck stays out of it. */
  toolHanded(id: string, toolName: string, input: unknown): void {
    const s = this.sessions.get(id);
    const call = s && this.findPending(s, toolName, input);
    if (call) call.handed = true;
  }

  /** A call whose prompt was answered No in the agent's app: it never runs, so no PostToolUse clears it. */
  toolDropped(id: string, key: string): void {
    const s = this.sessions.get(id);
    const i = s ? s.pending.findIndex((t) => t.key === key) : -1;
    if (s && i >= 0) s.pending.splice(i, 1);
  }

  /** Whether the deck already handed this call to the agent's own prompt. */
  wasHanded(id: string, toolName: string, input: unknown): boolean {
    const s = this.sessions.get(id);
    return (s && this.findPending(s, toolName, input))?.handed === true;
  }

  /**
   * The user has seen the session (a press on its key or the Inbox): clears a finished turn, an
   * ungated alert, and "Needs you?" for the calls showing it at `now` (they keep running).
   */
  acknowledge(id: string, now: number): boolean {
    const s = this.sessions.get(id);
    if (!s) return false;
    let changed = false;
    if (s.ungated) {
      s.ungated = undefined;
      changed = true;
    }
    const mayNeedYouMs = this.options.mayNeedYouMs();
    for (const t of s.pending) {
      if (!mayNeedYou(t, now, mayNeedYouMs)) continue;
      t.seen = true;
      changed = true;
    }
    if (s.state === "done" && !s.acknowledged) {
      s.acknowledged = true;
      changed = true;
    }
    return changed;
  }

  removeWhere(predicate: (s: Session) => boolean, reason: RemovalReason): boolean {
    let removed = false;
    for (const s of this.all()) {
      if (predicate(s)) {
        this.remove(s, reason);
        removed = true;
      }
    }
    return removed;
  }

  /** True while the session's agent process runs, or when its process is unknown. */
  harnessAlive(s: Session): boolean {
    return s.origin.pid === undefined || this.options.isAlive(s.origin.pid);
  }

  /** Time-based transitions: stale turns, ended processes, long-idle sessions. True if anything changed. */
  tick(now: number): boolean {
    let changed = false;
    for (const s of this.all()) {
      const quietFor = now - s.lastEvent;
      if (!this.harnessAlive(s)) {
        this.remove(s, "process-exited");
        changed = true;
      } else if (s.state === "working" && quietFor > this.options.staleMs()) {
        s.state = "stale";
        changed = true;
      } else if (s.state !== "working" && quietFor > this.options.idleExpiryMs()) {
        this.remove(s, "idle-expired");
        changed = true;
      }
    }
    return changed;
  }

  private remove(s: Session, reason: RemovalReason): void {
    this.sessions.delete(s.id);
    this.options.onRemove?.(s, reason);
  }

  /**
   * Display order for session keys: sessions that need you, then working ones, then the rest
   * (idle, seen, stale). Within each group the most recently started turn comes first, so closed
   * chats drift to the back. Keys move when a turn starts or ends or attention changes, never
   * on a tool call.
   */
  ordered(now: number, override?: AttentionOverride): Session[] {
    const attention = this.attentionFn(now, override);
    const rank = (s: Session) => (attention(s) ? 0 : s.state === "working" ? 1 : 2);
    return this.all()
      .map((s) => ({ s, rank: rank(s) }))
      .sort((a, b) => a.rank - b.rank || b.s.activeAt - a.s.activeAt || a.s.firstSeen - b.s.firstSeen)
      .map(({ s }) => s);
  }

  /** Sessions waiting on the user: approvals first, then by how long they have waited. */
  inbox(now: number, override?: AttentionOverride): Array<{ session: Session; attention: Attention }> {
    const attention = this.attentionFn(now, override);
    return this.all()
      .map((session) => ({ session, attention: attention(session) }))
      .filter((x): x is { session: Session; attention: Attention } => x.attention !== undefined)
      .sort(
        (a, b) =>
          ATTENTION_PRIORITY[a.attention.kind] - ATTENTION_PRIORITY[b.attention.kind] || a.attention.since - b.attention.since,
      );
  }

  private attentionFn(now: number, override?: AttentionOverride): (s: Session) => Attention | undefined {
    const mayNeedYouMs = this.options.mayNeedYouMs();
    return (s) => override?.(s) ?? attentionOf(s, now, mayNeedYouMs);
  }

  private create(id: string, meta: HookMeta, now: number): Session {
    const s: Session = {
      id,
      agent: meta.agent ?? "kiro",
      cwd: "",
      workspace: "",
      surface: meta.surface,
      origin: { bundle: "", term: "", termSession: "", tmuxPane: "", tty: "" },
      state: "idle",
      firstSeen: now,
      lastEvent: now,
      activeAt: now,
      pending: [],
      compacting: false,
      counts: { prompts: 0, tools: 0, turns: 0 },
      acknowledged: false,
    };
    this.sessions.set(id, s);
    return s;
  }

  private updateOrigin(s: Session, meta: HookMeta, cwd: string): void {
    if (cwd) {
      s.cwd = cwd;
      s.workspace = pathBasename(cwd) || cwd;
    }
    s.surface = meta.surface;
    const o = s.origin;
    o.project = meta.project || o.project;
    // Claude Code and Copilot name the window's folder; a window without one runs them in the
    // home folder or a chat folder, which would only be a confusing title.
    const home = this.options.home ?? homedir();
    const folder = windowFolder(o.project, home);
    if (folder) s.workspace = pathBasename(folder) || folder;
    else if (s.agent !== "kiro" && s.cwd && !windowFolder(s.cwd, home)) s.workspace = "no folder";
    o.bundle = meta.bundle || o.bundle;
    o.term = meta.term || o.term;
    o.termSession = meta.termSession || o.termSession;
    o.tmuxPane = meta.tmuxPane || o.tmuxPane;
    o.tty = meta.tty || o.tty;
    o.pid = meta.pid ?? o.pid;
    if (meta.ancestors?.length) o.ancestors = meta.ancestors;
  }

  private removePending(s: Session, toolName: string, input: unknown): ToolCall | undefined {
    const key = toolKey(toolName, input);
    let i = s.pending.findIndex((t) => t.key === key);
    if (i < 0) i = s.pending.findIndex((t) => t.name === toolName);
    return i >= 0 ? s.pending.splice(i, 1)[0] : undefined;
  }

  /** The pending call with this tool and input, else the oldest with this tool. */
  private findPending(s: Session, toolName: string, input: unknown): ToolCall | undefined {
    const key = toolKey(toolName, input);
    return s.pending.find((t) => t.key === key) ?? s.pending.find((t) => t.name === toolName);
  }

  /** Kiro's own background work after the turn ended (AFTER_TURN_TOOLS), not a turn tool. */
  private afterTurn(s: Session, toolName: string): boolean {
    return AFTER_TURN_TOOLS.has(toolName) && (s.state === "done" || s.state === "idle");
  }

  /** Tool events mean the turn is running, even if we missed its start. */
  private resume(s: Session, now: number): void {
    if (s.state !== "working") {
      s.state = "working";
      s.turnStartedAt ??= now;
      s.activeAt = s.turnStartedAt; // a stale turn resuming keeps its place
      s.acknowledged = false;
    }
  }
}
