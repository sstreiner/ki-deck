// Companion extensions connected to the bridge, one per Kiro window, and from 0.11.0 one per
// VS Code window. Each holds a stream open (`POST /v1/companion/connect`) that the bridge writes
// commands to, one JSON object per line. A command for a session goes to the Kiro window that
// owns it: the one that reported the session's context, else the one whose workspace folder
// contains the session's folder. A VS Code window only reads Copilot's quota for the deck, so it
// never receives a session's commands, even with the same folder open.

import { randomUUID } from "node:crypto";
import { ideRootFor } from "./focus";
import { isAbsolutePath } from "./paths";

export type ConfigId = "model" | "effortLevel" | "autopilot";

/** What a window does when the bridge sends it a command. */
export type CompanionCommand =
  | { kind: "focus"; sessionId: string }
  /**
   * Show the integrated terminal kiro-cli runs in: the one whose shell is among `pids` (the
   * agent's ancestors, any OS), else the one on `tty` (macOS and Linux; "" when unknown).
   */
  | { kind: "terminal"; tty: string; pids?: number[] }
  | { kind: "set_config"; requestId: string; sessionId: string; configId: ConfigId; value: string }
  /** Ask the window's agent for the account's usage (`_kiro/account/getUsage`) and post the result back. */
  | { kind: "usage"; requestId: string }
  /**
   * A VS Code window: read Copilot's quota (`copilot_internal/user`) with VS Code's own GitHub
   * sign-in and post the parts parseCopilotUser reads back, through the same usage result. `ask`:
   * the deck has seen Copilot (or a key shows it), so the window may ask the user for the sign-in.
   */
  | { kind: "copilot-usage"; requestId: string; ask?: boolean }
  /**
   * Show a Claude Code conversation in this window: the window opens Claude Code's own link for
   * it (`<scheme>://anthropic.claude-code/open?session=<id>`), made out to itself.
   */
  | { kind: "claude-session"; sessionId: string };

export interface CompanionConfigResult {
  ok: boolean;
  configOptions?: unknown;
  error?: string;
}

/** What a window posts back for a `usage` command: Kiro's getUsage result, or why there is none. */
export interface CompanionUsageResult {
  ok: boolean;
  result?: unknown;
  error?: string;
}

/**
 * Commands a companion understands beyond focus, terminal and set_config (it lists them in its
 * hello): `usage` from 0.9.0, `claude-session` from 0.10.0, `copilot-usage` (VS Code) from 0.11.0.
 */
export type CompanionFeature = "usage" | "claude-session" | "copilot-usage";

/** The editor a companion runs in. */
export type CompanionApp = "kiro" | "vscode";

export interface CompanionInfo {
  pid: number;
  version: string;
  folders: string[];
  /** Companions before 0.9.0 send none and skip commands they do not know. */
  features?: CompanionFeature[];
  /** "vscode" for a VS Code window (0.11.0); absent for Kiro, as from every companion before. */
  app?: CompanionApp;
}

interface Link {
  info: CompanionInfo;
  write: (line: string) => void;
  sessions: Set<string>;
}

interface PendingConfig {
  link: Link;
  sessionId: string;
  resolve: (result: CompanionConfigResult) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

type UsageKind = "usage" | "copilot-usage";
/** What a usage request sends beyond its kind and ID. */
type UsageExtra = { ask?: boolean };

interface PendingUsage {
  link: Link;
  kind: UsageKind;
  resolve: (result: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

const MAX_FOLDERS = 64;
const CONFIG_TIMEOUT_MS = 12_000;
/**
 * The companion gives Kiro's agent 10 s, and GitHub 10 s for Copilot's quota; a window that has
 * not answered after this is skipped.
 */
const USAGE_TIMEOUT_MS = 12_000;
const FEATURES: readonly CompanionFeature[] = ["usage", "claude-session", "copilot-usage"];

/** What a window is called in errors and the log. */
const appName = (link: Link) => (link.info.app === "vscode" ? "VS Code" : "Kiro");

/** A window answered the request, with a failure (not a timeout or a closed stream). */
class AnsweredError extends Error {}

/** Reads the hello a companion sends when it opens its stream. Undefined when unusable. */
export function parseCompanionInfo(value: unknown): CompanionInfo | undefined {
  const v = value as { pid?: unknown; version?: unknown; folders?: unknown; features?: unknown; app?: unknown } | null;
  if (typeof v !== "object" || v === null) return undefined;
  if (typeof v.pid !== "number" || !Number.isInteger(v.pid) || v.pid <= 1) return undefined;
  const folders = Array.isArray(v.folders) ? v.folders.filter((f): f is string => typeof f === "string" && isAbsolutePath(f)).slice(0, MAX_FOLDERS) : [];
  const features = Array.isArray(v.features) ? FEATURES.filter((f) => (v.features as unknown[]).includes(f)) : [];
  return { pid: v.pid, version: typeof v.version === "string" ? v.version.slice(0, 32) : "", folders, features, ...(v.app === "vscode" ? { app: "vscode" as const } : {}) };
}

export class Companions {
  private readonly links = new Set<Link>();
  private readonly pendingConfig = new Map<string, PendingConfig>();
  private readonly pendingUsage = new Map<string, PendingUsage>();
  private readonly ownerGenerations = new Map<string, number>();

  /** A companion opened its stream. Returns what to call when the stream closes. */
  add(info: CompanionInfo, write: (line: string) => void): () => void {
    const link: Link = { info, write, sessions: new Set() };
    this.links.add(link);
    return () => {
      this.links.delete(link);
      for (const sessionId of link.sessions) this.bumpGeneration(sessionId);
      for (const [id, pending] of this.pendingConfig) {
        if (pending.link !== link) continue;
        clearTimeout(pending.timer);
        this.pendingConfig.delete(id);
        pending.reject(new Error("Kiro companion disconnected"));
      }
      for (const [id, pending] of this.pendingUsage) {
        if (pending.link !== link) continue;
        clearTimeout(pending.timer);
        this.pendingUsage.delete(id);
        pending.reject(new Error(`${appName(link)} companion disconnected`));
      }
    };
  }

  /** True when a connected window can report the account's usage. */
  canReportUsage(): boolean {
    return this.withFeature("usage").length > 0;
  }

  /**
   * The account's usage from the first window that reports it, newest window first (every
   * window is signed in to the same account). `parse` decides what counts as an answer; when no
   * window gives one, this rejects with the last reason.
   */
  requestUsage<T>(parse: (result: unknown) => T): Promise<T> {
    return this.requestFrom("usage", parse, "no Kiro window with companion 0.9.0 or later is open");
  }

  /** True when a VS Code window can read Copilot's quota (companion 0.11.0 in VS Code). */
  canReportCopilotUsage(): boolean {
    return this.withFeature("copilot-usage").length > 0;
  }

  /**
   * Copilot's quota read with VS Code's GitHub sign-in, from the newest VS Code window. The next
   * one is asked only when it gives no answer: every window shares the same sign-in and the
   * user's one OK, so a second window would only ask the same question again.
   */
  requestCopilotUsage<T>(parse: (result: unknown) => T, ask = false): Promise<T> {
    return this.requestFrom("copilot-usage", parse, "no VS Code window with the ki-deck companion 0.11.0 or later is open", ask ? { ask } : {});
  }

  private withFeature(feature: CompanionFeature): Link[] {
    return [...this.links].reverse().filter((link) => link.info.features?.includes(feature));
  }

  private async requestFrom<T>(kind: UsageKind, parse: (result: unknown) => T, none: string, extra: UsageExtra = {}): Promise<T> {
    const links = this.withFeature(kind);
    if (!links.length) throw new Error(none);
    let last: unknown;
    for (const link of links) {
      if (!this.links.has(link)) continue; // closed while an earlier window was asked
      try {
        return parse(await this.askUsage(link, kind, extra));
      } catch (error) {
        if (kind === "copilot-usage" && error instanceof AnsweredError) throw error;
        last = error;
      }
    }
    throw last instanceof Error ? last : new Error(String(last));
  }

  /** Completes a usage request only when the result came from the window that received it. */
  settleUsage(pid: number, requestId: string, result: CompanionUsageResult): boolean {
    const pending = this.pendingUsage.get(requestId);
    if (!pending || pending.link.info.pid !== pid) return false;
    clearTimeout(pending.timer);
    this.pendingUsage.delete(requestId);
    if (result.ok) pending.resolve(result.result);
    else pending.reject(new AnsweredError(result.error || (pending.kind === "usage" ? "Kiro did not return usage" : "VS Code did not return Copilot's quota")));
    return true;
  }

  private askUsage(link: Link, kind: UsageKind, extra: UsageExtra): Promise<unknown> {
    const requestId = `usage-${randomUUID()}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingUsage.delete(requestId);
        reject(new Error(`the ${appName(link)} window did not answer the usage request`));
      }, USAGE_TIMEOUT_MS);
      timer.unref();
      this.pendingUsage.set(requestId, { link, kind, resolve, reject, timer });
      try {
        link.write(`${JSON.stringify({ kind, requestId, ...extra })}\n`);
      } catch (error) {
        clearTimeout(timer);
        this.pendingUsage.delete(requestId);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  /** The companion in process `pid` reported this session. True when its owner changed. */
  claim(pid: number, sessionId: string): boolean {
    const owner = this.kiroLinks().find((link) => link.info.pid === pid);
    if (!owner) return false;
    const previous = this.claimedOwner(sessionId);
    if (previous === owner) return false;
    for (const link of this.links) {
      if (link === owner) link.sessions.add(sessionId);
      else link.sessions.delete(sessionId);
    }
    this.bumpGeneration(sessionId);
    for (const [id, pending] of this.pendingConfig) {
      if (pending.sessionId === sessionId && pending.link !== owner) this.rejectPending(id, pending, "Kiro session moved to another window");
    }
    return true;
  }

  /** True when the window that owns the session has a companion that knows `feature`. */
  supports(sessionId: string, cwd: string, feature: CompanionFeature): boolean {
    return this.owner(sessionId, cwd)?.info.features?.includes(feature) === true;
  }

  /** Sends a command to the window that owns the session. False when no companion has it. */
  send(sessionId: string, cwd: string, command: CompanionCommand): boolean {
    const link = this.owner(sessionId, cwd);
    if (!link) return false;
    link.write(`${JSON.stringify(command)}\n`);
    return true;
  }

  /** Sends one session-scoped setting request and waits for that same window's result. */
  requestConfig(sessionId: string, configId: ConfigId, value: string): Promise<CompanionConfigResult> {
    const link = this.claimedOwner(sessionId);
    if (!link) return Promise.reject(new Error("no Kiro companion has claimed this session"));
    const requestId = `config-${randomUUID()}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingConfig.delete(requestId);
        reject(new Error("Kiro did not answer the setting request"));
      }, CONFIG_TIMEOUT_MS);
      timer.unref();
      this.pendingConfig.set(requestId, { link, sessionId, resolve, reject, timer });
      try {
        link.write(`${JSON.stringify({ kind: "set_config", requestId, sessionId, configId, value } satisfies CompanionCommand)}\n`);
      } catch (error) {
        clearTimeout(timer);
        this.pendingConfig.delete(requestId);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  /** Rejects setting requests for a session that left the registry. */
  forgetSession(sessionId: string): void {
    this.bumpGeneration(sessionId);
    for (const [id, pending] of this.pendingConfig) {
      if (pending.sessionId !== sessionId) continue;
      this.rejectPending(id, pending, "the selected session ended");
    }
    for (const link of this.links) link.sessions.delete(sessionId);
  }

  /** Completes a setting request only when the result came from the window that received it. */
  settleConfig(pid: number, requestId: string, result: CompanionConfigResult): boolean {
    const pending = this.pendingConfig.get(requestId);
    if (!pending || pending.link.info.pid !== pid || this.claimedOwner(pending.sessionId) !== pending.link) return false;
    clearTimeout(pending.timer);
    this.pendingConfig.delete(requestId);
    if (result.ok) pending.resolve(result);
    else pending.reject(new Error(result.error || "Kiro rejected the setting"));
    return true;
  }

  /** Monotonic token for invalidating work queued under a former owner. */
  generation(sessionId: string): number {
    return this.ownerGenerations.get(sessionId) ?? 0;
  }

  /** Whether a connected companion has explicitly reported this session from its window. */
  claims(sessionId: string): boolean {
    return this.claimedOwner(sessionId) !== undefined;
  }

  /** Best matching workspace root of the window that owns this session. */
  rootFor(sessionId: string, cwd: string): string | undefined {
    const link = this.owner(sessionId, cwd);
    if (!link) return undefined;
    return ideRootFor(cwd, link.info.folders) ?? (link.info.folders.length === 1 ? link.info.folders[0] : undefined);
  }

  sessionsFor(pid: number): string[] {
    const link = [...this.links].reverse().find((candidate) => candidate.info.pid === pid);
    return link ? [...link.sessions] : [];
  }

  list(): CompanionInfo[] {
    return [...this.links].map((link) => link.info);
  }

  /** The Kiro windows' companions: the ones a session's commands can reach. */
  listKiro(): CompanionInfo[] {
    return [...this.links].filter((link) => link.info.app !== "vscode").map((link) => link.info);
  }

  private bumpGeneration(sessionId: string): void {
    this.ownerGenerations.set(sessionId, this.generation(sessionId) + 1);
  }

  private rejectPending(id: string, pending: PendingConfig, message: string): void {
    clearTimeout(pending.timer);
    this.pendingConfig.delete(id);
    pending.reject(new Error(message));
  }

  /** Kiro windows, newest first (after a window reload, its newest stream wins). */
  private kiroLinks(): Link[] {
    return [...this.links].reverse().filter((link) => link.info.app !== "vscode");
  }

  private claimedOwner(sessionId: string): Link | undefined {
    return this.kiroLinks().find((link) => link.sessions.has(sessionId));
  }

  private owner(sessionId: string, cwd: string): Link | undefined {
    const claimed = this.claimedOwner(sessionId);
    if (claimed || !cwd) return claimed;
    let best: { link: Link; length: number } | undefined;
    for (const link of this.kiroLinks()) {
      const root = ideRootFor(cwd, link.info.folders);
      if (root && root.length > (best?.length ?? -1)) best = { link, length: root.length };
    }
    return best?.link;
  }
}
