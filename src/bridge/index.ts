// The bridge: receives hook events from kd-hook, keeps session state, and offers the queries and
// commands the Stream Deck actions need. No Stream Deck dependency.
//
// Its parts (ENHANCEMENTS.md section 3): gates.ts (gated calls, decisions, lockdown; tier 1),
// companion-routes.ts (what the Kiro companion posts), session-settings.ts (Model, Effort and
// Autonomy for the selected session) and deck-control.ts (deck sessions); the last three are
// tier 2. Bridge wires them up and forwards the keys' calls, so src/actions/ sees one object.

import { EventEmitter } from "node:events";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { ApprovalQueue, type Approval, type Decision } from "./approvals";
import { CompanionRoutes } from "./companion-routes";
import { Companions, type ConfigId } from "./companions";
import { ConfigStore, type Config } from "./config";
import { DeckHost, type Choice, type DeckInit, type DeckView, type SessionSettingsView } from "./deck";
import { DeckControl } from "./deck-control";
import { desktopOS, openFile, type DesktopOS } from "./desktop";
import { bridgeEndpoint, bridgeKeyFile } from "./endpoint";
import { KIRO_BUNDLE, LINK_DELAY_MS, planFocus } from "./focus";
import { appName, Gates, type DecideOptions } from "./gates";
import { TTY } from "./paths";
import { IdeSettings } from "./ide-settings";
import { Ledger } from "./ledger";
import type { Logger } from "./logger";
import { Notifier } from "./notify";
import { Pusher, type Fetch } from "./push";
import { renderReport, ReportBuilder } from "./report";
import { ACTIVITY_REPORT, keepNewest, REPORTS_KEPT } from "./retention";
import { listen, type BridgeServer, type HookRequest, type Reply } from "./server";
import { SessionSettings } from "./session-settings";
import {
  AGENTS,
  attentionOf,
  parseAgent,
  SessionRegistry,
  type Agent,
  type Attention,
  type HookEvent,
  type HookMeta,
  type Session,
  type Surface,
  type ToolCall,
} from "./sessions";
import { findExecutables, isAlive, runCommand, toolEnv, type Executables, type Runner } from "./system";
import { LoopStalls } from "./loop-stalls";
import { ledgerFile, localDate, Today } from "./today";
import type { GateCategory } from "./tools";
import { parseUsage, UsageClient, UsageMonitor, type UsageSnapshot, type UsageState, type UsageTiming } from "./usage";
import { ClaudeUsageClient, CopilotUsageClient } from "./agent-usage";
import { TranscriptContext } from "./transcript-context";
import { kiroLimits, limitsSummary, pickLimits, type AgentLimits, type LimitsState } from "./limits";
import { parseGlyph, setAgentGlyphs, type Glyph } from "../render/agent-icons";

export { DeckRefusal } from "./deck-control";
export { LOCKDOWN_REASON, type DecideOptions } from "./gates";

export interface BridgePaths {
  base: string;
  socket: string;
  /** The secret that proves the bridge's answers (src/bridge/endpoint.ts). */
  key: string;
  config: string;
  data: string;
  lockdown: string;
  gated: string;
}

export function bridgePaths(base = process.env.KI_DECK_HOME || join(homedir(), ".ki-deck")): BridgePaths {
  return {
    base,
    // A socket file, or a named pipe on Windows (src/bridge/endpoint.ts).
    socket: bridgeEndpoint(base),
    key: bridgeKeyFile(base),
    config: join(base, "config.json"),
    data: join(base, "data"),
    lockdown: join(base, "lockdown"),
    gated: join(base, "gated"),
  };
}

export interface BridgeOptions {
  logger: Logger;
  version: string;
  paths?: BridgePaths;
  now?: () => number;
  run?: Runner;
  bins?: Executables;
  isAlive?: (pid: number) => boolean;
  tickMs?: number;
  /** Replaces every usage source (deck session, Kiro window, kiro-cli), for tests. */
  fetchUsage?: () => Promise<UsageSnapshot>;
  /** Replaces `claude -p /usage` and `gh api /copilot_internal/user`, for tests. */
  fetchLimits?: Partial<Record<LimitAgent, () => Promise<AgentLimits>>>;
  /** Replaces `kiro-cli acp --agent-engine=v3` for deck sessions, for tests. */
  deckAgent?: { command: string; args: string[] };
  /** Replaces ~/.kiro/sessions, for tests of IDE session metadata. */
  kiroSessionsDir?: string;
  /** Replace ~/.claude and ~/.copilot, where the context ring of their chats is read, for tests. */
  claudeDir?: string;
  copilotDir?: string;
  /** How long the context ring waits for a burst of tool events to settle, for tests. */
  transcriptSettleMs?: number;
  /** Replaces the network call of push notifications, for tests. */
  fetch?: Fetch;
  /** Whose desktop commands to use (focus, notifications, opening files); tests pick one. */
  platform?: NodeJS.Platform;
}

/** The activity report covers this many days unless asked otherwise (1 to 366). */
const REPORT_DAYS = 30;

/** Time-based state (may need you, stale, lockdown set from the CLI) is checked this often. */
const TICK_MS = 1000;
/** Credits for a turn's last request are billed right after it; read them this much later. */
const TURN_END_USAGE_DELAY_MS = 3000;

/** What a hold on a Session key did. `busy` and `gone` changed nothing. */
export type ClearResult = "acknowledged" | "dismissed" | "busy" | "gone";

/** The agents besides Kiro whose plan limits the deck reads (agent-usage.ts). */
type LimitAgent = Exclude<Agent, "kiro">;
/** What a Usage key shows: one agent's limits, or "auto": the last pressed session's agent (shownLimits). */
export type LimitChoice = Agent | "auto";
/** Claude Code and Copilot start a program for each reading: at most one a minute. */
const LIMITS_MIN_GAP_MS = 60_000;
/**
 * Claude Code's `/usage` asks Anthropic's usage endpoint, which answers 429 to frequent reads
 * (seen 2026-12-15 with Claude Code 2.1.347 polling too; it then waits 300 s itself): at most one
 * reading every 5 minutes, presses included.
 */
const CLAUDE_LIMITS_GAP_MS = 5 * 60_000;

export class Bridge extends EventEmitter<{ changed: [] }> {
  readonly registry: SessionRegistry;
  readonly approvals: ApprovalQueue;
  /** Kiro's credits. */
  readonly usage: UsageMonitor;
  /** Claude Code's and Copilot's plan limits. */
  readonly limitMonitors: Record<LimitAgent, UsageMonitor<AgentLimits>>;
  /** Keys and dials that show limits: how many show "auto", how many each agent. */
  private readonly limitWatchers = new Map<LimitChoice, number>();
  /** The monitors watched for them. */
  private readonly watchedLimits = new Set<Agent>();
  /** Whose limits "auto" keys show: the last pressed session's agent, or the one a Usage key press moved to. */
  private limitsAgent?: Agent;
  readonly today: Today;
  readonly deck: DeckHost;
  readonly ideSettings: IdeSettings;
  /** Companion extensions with their command stream open, one per Kiro or VS Code window. */
  readonly companions = new Companions();
  /**
   * The plugin's connection to Stream Deck is up. The socket opens earlier, and a deep link sent
   * before this is dropped by Stream Deck, so `ki-deck profiles` waits for it.
   */
  streamDeckConnected = false;
  private usageClient?: UsageClient;
  /** Who answered the last successful usage fetch, for /v1/health. */
  private usageSource?: "deck" | "kiro" | "kiro-cli";
  /** Reads Copilot's quota through a VS Code window or gh; says which answered last. */
  private readonly copilotClient: CopilotUsageClient;
  readonly paths: BridgePaths;
  /** The desktop the bridge runs on (desktop.ts). */
  readonly os: DesktopOS;
  private readonly log: Logger;
  private readonly now: () => number;
  private readonly run: Runner;
  private readonly bins: Executables;
  private readonly config: ConfigStore;
  private readonly ledger: Ledger;
  private readonly notifier: Notifier;
  readonly pusher: Pusher;
  private readonly gates: Gates;
  private readonly sessionSettings: SessionSettings;
  private readonly companionRoutes: CompanionRoutes;
  /** The context ring of Claude Code's and Copilot's chats, from the logs their hooks name. */
  private readonly transcripts: TranscriptContext;
  private readonly deckControl: DeckControl;
  private server?: BridgeServer;
  private timer?: NodeJS.Timeout;
  private emitQueued = false;
  private attentionKey = "";
  private readonly mayNeedYouNotified = new Set<string>();
  /** Agents that called the hooks (kd-hook's markers) or had a session here that left; never shrinks. */
  private readonly seenAgents = new Set<Agent>();
  /** The config the agent glyphs were read for: a reload of config.json reads them again. */
  private agentIconsFor?: Config;
  /** Stalls of the event loop while the bridge runs (loop-stalls.ts). */
  private stalls?: LoopStalls;

  constructor(private readonly options: BridgeOptions) {
    super();
    this.log = options.logger;
    this.paths = options.paths ?? bridgePaths();
    this.os = desktopOS(options.platform);
    this.now = options.now ?? Date.now;
    this.run = options.run ?? runCommand;
    this.bins = options.bins ?? findExecutables(options.platform);
    this.config = new ConfigStore(this.paths.config, this.log);
    this.today = new Today(this.paths.data, this.now);
    this.ledger = new Ledger(this.paths.data, this.log, (entry, at) => this.today.add(entry, at));
    this.pusher = new Pusher({
      config: () => ({ push: this.settings.notifications.push, quietHours: this.settings.notifications.quietHours }),
      run: this.run,
      log: this.log,
      now: () => new Date(this.now()),
      os: this.os,
      ...(this.os === "win32" ? { kdHook: join(this.paths.base, "bin", "kd-hook.exe") } : {}),
      ...(options.fetch ? { fetch: options.fetch } : {}),
    });
    this.notifier = new Notifier(() => this.settings, this.bins, this.run, () => new Date(this.now()), this.pusher, this.os);
    this.ideSettings = new IdeSettings(options.kiroSessionsDir ?? join(homedir(), ".kiro", "sessions"));
    this.transcripts = new TranscriptContext({
      ...(options.claudeDir ? { claudeDir: options.claudeDir } : {}),
      ...(options.copilotDir ? { copilotDir: options.copilotDir } : {}),
      ...(options.transcriptSettleMs !== undefined ? { settleMs: options.transcriptSettleMs } : {}),
      report: (sessionId, percent) => {
        if (this.registry.setContext(sessionId, percent)) this.changed();
      },
    });
    this.registry = new SessionRegistry({
      mayNeedYouMs: () => this.settings.attention.mayNeedYouSeconds * 1000,
      staleMs: () => this.settings.staleAfterMinutes * 60_000,
      idleExpiryMs: () => this.settings.idleExpiryHours * 3_600_000,
      isAlive: options.isAlive ?? isAlive,
      onRemove: (s, reason) => {
        // Its agent stays seen, also when kd-hook wrote no marker (deck sessions run no hooks).
        this.seenAgents.add(s.agent);
        this.mayNeedYouNotified.delete(s.id);
        this.sessionSettings.forget(s.id);
        this.companions.forgetSession(s.id);
        this.transcripts.forget(s.id);
        this.gates.sessionGone(s.id);
        this.log.info(`session ${s.id} (${s.surface}, ${s.workspace || "no workspace"}) removed: ${reason}`);
        // A deck session that leaves the deck (held, idle too long) is closed in kiro-cli too.
        if (reason !== "session-end" && this.deck.owns(s.id)) {
          this.deck.close(s.id).catch((err: Error) => this.log.warn(`deck: closing ${s.id} failed: ${err.message}`));
        }
      },
      onAdd: (s, by) => this.log.info(`session ${s.id} (${s.agent}, ${s.surface}, ${s.workspace || "no workspace"}) added by ${by}`),
      onToolDone: (s, call, now) => this.onToolDone(s, call, now),
    });
    this.approvals = new ApprovalQueue((approval, decision) => this.gates.approvalChanged(approval, decision));
    const working = (agent: Agent) => () => this.registry.all().some((s) => s.agent === agent && s.state === "working");
    this.usage = new UsageMonitor(
      options.fetchUsage ?? (() => this.fetchAccountUsage()),
      () => this.usageTiming(),
      working("kiro"),
      this.now,
      () => this.changed(),
      this.log,
      "kiro",
    );
    const claude = new ClaudeUsageClient({ run: this.run, cwd: this.paths.base });
    const copilot = (this.copilotClient = new CopilotUsageClient({
      run: this.run,
      account: () => this.settings.usage.copilotAccount,
      // VS Code asks the user only once the deck has a reason: a Copilot chat seen, or a key set to Copilot.
      editor: () =>
        this.companions.canReportCopilotUsage()
          ? this.companions.requestCopilotUsage((result) => result, this.agentsSeen().includes("copilot") || this.limitWatchers.has("copilot"))
          : undefined,
    }));
    const limitMonitor = (agent: LimitAgent, fetch: () => Promise<AgentLimits>) =>
      new UsageMonitor<AgentLimits>(options.fetchLimits?.[agent] ?? fetch, () => this.limitTiming(agent), working(agent), this.now, () => this.changed(), this.log, agent);
    this.limitMonitors = { claude: limitMonitor("claude", () => claude.fetch()), copilot: limitMonitor("copilot", () => copilot.fetch()) };
    this.deck = new DeckHost({
      command: () => options.deckAgent?.command ?? this.bins.kiroCli,
      ...(options.deckAgent ? { args: options.deckAgent.args } : {}),
      env: toolEnv(),
      dir: join(this.paths.base, "deck"),
      now: this.now,
      log: this.log,
      events: {
        event: (event, meta, extra) => this.observe(event, meta, extra?.credits),
        permission: (ask, signal) => this.deckControl.ask(ask, signal),
        changed: () => this.changed(),
      },
    });
    const changed = () => this.changed();
    const settings = () => this.settings;
    const focus = (id: string) => this.focus(id);
    const lockdown = () => this.gates.lockdown;
    this.gates = new Gates({
      paths: this.paths,
      registry: this.registry,
      approvals: this.approvals,
      ledger: this.ledger,
      notifier: this.notifier,
      settings,
      now: this.now,
      log: this.log,
      changed,
      cancelDeckTurns: () => this.deck.cancelAll(),
      focus,
    });
    this.sessionSettings = new SessionSettings({
      registry: this.registry,
      deck: this.deck,
      companions: this.companions,
      ideSettings: this.ideSettings,
      settings,
      now: this.now,
      log: this.log,
      changed,
    });
    this.companionRoutes = new CompanionRoutes({
      registry: this.registry,
      approvals: this.approvals,
      companions: this.companions,
      sessionSettings: this.sessionSettings,
      lockdown,
      // A VS Code window that can read Copilot's quota opened (or was just allowed to): read it
      // now rather than at the next idle refresh, up to 10 minutes away.
      copilotWindow: () => this.limitMonitors.copilot.nudge(0),
      now: this.now,
      log: this.log,
      changed,
    });
    this.deckControl = new DeckControl({
      deck: this.deck,
      registry: this.registry,
      approvals: this.approvals,
      lockdown,
      settings,
      now: this.now,
      focus,
    });
  }

  /** Credits refresh intervals from config.json, with floors so a typo cannot hammer kiro-cli. */
  usageTiming(): UsageTiming {
    const { activeSeconds, refreshMinutes } = this.settings.usage;
    return { activeMs: Math.max(activeSeconds, 5) * 1000, idleMs: Math.max(refreshMinutes, 1) * 60_000 };
  }

  /**
   * Claude Code's and Copilot's: as Kiro's, but no more than once a minute, nudges included;
   * Claude Code's no more than once every 5 minutes, presses included.
   */
  limitTiming(agent: LimitAgent): UsageTiming {
    const { activeMs, idleMs } = this.usageTiming();
    const gap = agent === "claude" ? CLAUDE_LIMITS_GAP_MS : LIMITS_MIN_GAP_MS;
    return { activeMs: Math.max(activeMs, gap), idleMs: Math.max(idleMs, gap), minGapMs: gap, ...(agent === "claude" ? { floorMs: gap } : {}) };
  }

  private monitorOf(agent: Agent): UsageMonitor<unknown> {
    return agent === "kiro" ? this.usage : this.limitMonitors[agent];
  }

  /** config.json `usage.claude` and `usage.copilot` turn an agent's readings off; Kiro's stay. */
  private limitsEnabled(agent: Agent): boolean {
    return agent === "kiro" || this.settings.usage[agent];
  }

  /**
   * The agents an "auto" Usage key reads: those the deck has seen (and not turned off). Before
   * any agent was seen, every one not turned off, so a deck used with Copilot alone shows
   * Copilot's from the start; an agent that is not installed answers at once that it is missing.
   */
  limitAgents(): Agent[] {
    const enabled = AGENTS.filter((a) => this.limitsEnabled(a));
    const seen = this.agentsSeen().filter((a) => enabled.includes(a));
    return seen.length ? seen : enabled;
  }

  /**
   * Of those, the ones an "auto" key shows and a press cycles through: whose program has given a
   * reading. One that never could (gh not installed, not signed in) stays out until it does.
   */
  availableLimitAgents(): Agent[] {
    return this.limitAgents().filter((a) => this.limitsOf(a).limits !== undefined);
  }

  /** One agent's limits: the last reading and how the last fetch went. */
  limitsOf(agent: Agent): LimitsState {
    if (!this.limitsEnabled(agent)) return { agent, fetching: false, error: `turned off (usage.${agent} in config.json)` };
    const s: UsageState<unknown> = this.monitorOf(agent).state;
    const limits = s.snapshot === undefined ? undefined : agent === "kiro" ? kiroLimits(s.snapshot as UsageSnapshot) : (s.snapshot as AgentLimits);
    return {
      agent,
      ...(limits ? { limits } : {}),
      ...(s.fetchedAt !== undefined ? { fetchedAt: s.fetchedAt } : {}),
      ...(s.error !== undefined ? { error: s.error } : {}),
      ...(s.errorAt !== undefined ? { errorAt: s.errorAt } : {}),
      fetching: s.fetching,
    };
  }

  /**
   * What a Usage key set to `choice` shows. "auto": the agent of the last pressed session (or the
   * one a press on the key moved to), also without a reading, so the key says why; before either,
   * of the agents with a reading the one closest to one of its limits.
   */
  shownLimits(choice: LimitChoice = "auto"): LimitsState {
    if (choice !== "auto") return this.limitsOf(choice);
    const agents = this.limitAgents();
    if (this.limitsAgent && agents.includes(this.limitsAgent)) return this.limitsOf(this.limitsAgent);
    const available = this.availableLimitAgents();
    return pickLimits((available.length ? available : agents).map((a) => this.limitsOf(a))) ?? this.limitsOf("kiro");
  }

  /**
   * A press on a Usage key. On "auto": the next agent with a reading (in agent order), read again
   * when that reading is over a minute old (Claude Code's: 5 minutes) or the last try failed. With no other such agent, or
   * on a key set to one agent: read again; "failed" when the shown agent could not be read.
   */
  async pressLimits(choice: LimitChoice = "auto"): Promise<"next" | "refreshed" | "failed"> {
    const available = choice === "auto" ? this.availableLimitAgents() : [];
    const current = this.shownLimits(choice).agent;
    const at = AGENTS.indexOf(current);
    const next = [...AGENTS.slice(at + 1), ...AGENTS.slice(0, at)].find((a) => available.includes(a));
    if (next) {
      this.limitsAgent = next;
      this.changed();
      const s = this.limitsOf(next);
      const failed = s.error !== undefined && (s.errorAt ?? 0) >= (s.fetchedAt ?? 0);
      const gap = next === "kiro" ? LIMITS_MIN_GAP_MS : (this.limitTiming(next).minGapMs ?? LIMITS_MIN_GAP_MS);
      if (failed || s.fetchedAt === undefined || this.now() - s.fetchedAt >= gap) void this.monitorOf(next).refresh();
      return "next";
    }
    return (await this.refreshLimits(choice)) ? "refreshed" : "failed";
  }

  /** Reads again what a key set to `choice` shows. True when the agent it then shows answered. */
  async refreshLimits(choice: LimitChoice = "auto"): Promise<boolean> {
    const agents = (choice === "auto" ? this.limitAgents() : [choice]).filter((a) => this.limitsEnabled(a));
    const results = await Promise.all(agents.map((a) => this.monitorOf(a).refresh()));
    return results[agents.indexOf(this.shownLimits(choice).agent)] ?? false;
  }

  /** A key or dial that shows limits appeared; its agents' readings are kept fresh while it stays. */
  watchLimits(choice: LimitChoice = "auto"): void {
    this.limitWatchers.set(choice, (this.limitWatchers.get(choice) ?? 0) + 1);
    this.syncLimitWatch();
  }

  unwatchLimits(choice: LimitChoice = "auto"): void {
    const n = (this.limitWatchers.get(choice) ?? 0) - 1;
    if (n > 0) this.limitWatchers.set(choice, n);
    else this.limitWatchers.delete(choice);
    this.syncLimitWatch();
  }

  /** Watches exactly the monitors some key needs; agents seen later (or config changes) are picked up each tick. */
  private syncLimitWatch(): void {
    const wanted = new Set<Agent>();
    for (const choice of this.limitWatchers.keys()) {
      for (const agent of choice === "auto" ? this.limitAgents() : [choice]) if (this.limitsEnabled(agent)) wanted.add(agent);
    }
    for (const agent of AGENTS) {
      if (wanted.has(agent) === this.watchedLimits.has(agent)) continue;
      if (wanted.has(agent)) {
        this.watchedLimits.add(agent);
        this.monitorOf(agent).watch();
      } else {
        this.watchedLimits.delete(agent);
        this.monitorOf(agent).unwatch();
      }
    }
  }

  /**
   * The account's usage, from the first source that has it: a running deck session's kiro-cli,
   * then an open Kiro window (its own agent answers the same `_kiro/account/getUsage`, so nothing
   * is started), then a kiro-cli started for it. A window that cannot answer (not signed in, a
   * hub that is not up yet, no answer in 12 s) falls through to kiro-cli.
   */
  private async fetchAccountUsage(): Promise<UsageSnapshot> {
    // While deck sessions run, their kiro-cli answers too: no second 300 MB process.
    const viaDeck = this.deck.request("_kiro/account/getUsage", {}, 30_000);
    if (viaDeck) return this.usageFrom("deck", parseUsage(await viaDeck));
    let windowError: string | undefined;
    if (this.companions.canReportUsage()) {
      try {
        return this.usageFrom("kiro", await this.companions.requestUsage(parseUsage));
      } catch (err) {
        windowError = err instanceof Error ? err.message : String(err);
        if (this.bins.kiroCli) this.log.debug(`usage: the Kiro window did not report it (${windowError}); asking kiro-cli`);
      }
    }
    if (!this.bins.kiroCli) throw new Error(windowError ?? "open a Kiro window (companion 0.9.0 or later) or install kiro-cli");
    this.usageClient ??= new UsageClient({ command: this.bins.kiroCli, env: toolEnv() });
    return this.usageFrom("kiro-cli", await this.usageClient.fetch());
  }

  private usageFrom(source: "deck" | "kiro" | "kiro-cli", snapshot: UsageSnapshot): UsageSnapshot {
    this.usageSource = source;
    return snapshot;
  }

  get settings(): Config {
    return this.config.value;
  }

  async start(): Promise<void> {
    this.config.load();
    this.config.watch();
    this.gates.load();
    this.log.info(`executables: ${JSON.stringify(this.bins)}`);
    // Before the socket opens, so no event is counted both from the file and live.
    await this.today.load().catch((err: Error) => this.log.warn(`today: cannot read the ledger: ${err.message}`));
    // kd-hook's markers and the companion's traces go here (on Windows there is no socket file in it).
    await mkdir(join(this.paths.base, "run"), { recursive: true, mode: 0o700 });
    await this.loadSeenAgents();
    await this.loadAgentIcons();
    this.server = await listen(
      this.paths.socket,
      {
        hook: (r) => this.onHook(r),
        companionAsk: (ask, signal) => this.companionRoutes.ask(ask, signal),
        companionConnect: (hello, write) => this.companionRoutes.connect(hello, write),
        companionContext: (body) => this.companionRoutes.context(body),
        companionConfigResult: (body) => this.companionRoutes.configResult(body),
        companionUsageResult: (body) => this.companionRoutes.usageResult(body),
        report: async (body) => {
          try {
            const days = typeof body.days === "number" ? body.days : undefined;
            const file = await this.openReport({ ...(days !== undefined ? { days } : {}), open: body.open !== false });
            return { status: 200, body: JSON.stringify({ ok: true, message: file, path: file }) };
          } catch (err) {
            return { status: 500, body: JSON.stringify({ ok: false, message: err instanceof Error ? err.message : String(err) }) };
          }
        },
        pushTest: async () => {
          const result = await this.pusher.test();
          return { status: result.ok ? 200 : 409, body: JSON.stringify(result) };
        },
        health: () => this.health(),
        sessions: () => this.snapshot(),
        deck: (command, body) => this.deckControl.command(command, body),
      },
      this.log,
      this.paths.key,
    );
    this.stalls = new LoopStalls(this.log, this.now);
    this.timer = setInterval(() => this.tick(), this.options.tickMs ?? TICK_MS);
  }

  async stop(): Promise<void> {
    clearInterval(this.timer);
    this.stalls?.stop();
    for (const agent of AGENTS) this.monitorOf(agent).stop();
    this.transcripts.stop();
    this.usageClient?.close();
    this.deck.stop();
    this.config.unwatch();
    // The agent shows its own prompt for anything still waiting.
    for (const a of this.approvals.pending()) {
      this.approvals.settle(a.id, { kind: "ask", reason: `Stream Deck closed. Decide in ${appName(a.agent)}.`, by: "shutdown" });
    }
    this.pusher.stop();
    await this.server?.close();
  }

  // ---- Queries -------------------------------------------------------------------------

  /** The session shown on the n-th session key. */
  sessionAt(slot: number): Session | undefined {
    return this.registry.ordered(this.now(), (s) => this.approvalAttention(s))[slot];
  }

  attention(s: Session): Attention | undefined {
    return this.approvalAttention(s) ?? attentionOf(s, this.now(), this.settings.attention.mayNeedYouSeconds * 1000);
  }

  inbox(): Array<{ session: Session; attention: Attention }> {
    return this.registry.inbox(this.now(), (s) => this.approvalAttention(s));
  }

  /** The approval the Allow and Deny keys act on: the oldest one waiting. */
  targetApproval(): Approval | undefined {
    return this.approvals.pending()[0];
  }

  /**
   * The oldest of Claude's own questions waiting in Claude Code (its multiple choice), which only
   * Claude Code takes the answer to: the request banner shows it while no approval waits.
   */
  waitingQuestion(): { session: Session; call: ToolCall } | undefined {
    for (const { session, attention } of this.inbox()) {
      if (attention.kind !== "may-need-you") continue;
      const call = session.pending.find((t) => t.category === "question" && t.asking && !t.seen);
      if (call) return { session, call };
    }
    return undefined;
  }

  /**
   * The agents the deck has seen, in a fixed order. With more than one, keys that act on a
   * session show whose it is (the agent mark); with one, they look as they did with Kiro alone.
   */
  agentsSeen(): Agent[] {
    const live = new Set(this.registry.all().map((s) => s.agent));
    return AGENTS.filter((a) => this.seenAgents.has(a) || live.has(a));
  }

  /** Where the session of an approval runs. Companion prompts come from Kiro IDE windows. */
  approvalSurface(approval: Approval): Surface {
    return this.registry.get(approval.sessionId)?.surface ?? (approval.source === "deck" ? "deck" : "ide");
  }

  get lockdown(): boolean {
    return this.gates.lockdown;
  }

  /** Whether approvals in this category wait for the deck (the `gated` file kd-hook reads). */
  isGated(category: GateCategory): boolean {
    return this.gates.isGated(category);
  }

  // ---- Commands ------------------------------------------------------------------------

  /** Answers a pending approval. False when it was already answered or has gone. */
  decide(id: string, kind: Decision["kind"], options: DecideOptions): boolean {
    return this.gates.decide(id, kind, options);
  }

  /** Turns lockdown on or off. Turning it on also denies everything waiting. */
  setLockdown(on: boolean): Promise<void> {
    return this.gates.setLockdown(on);
  }

  /**
   * Turns a gate on or off by rewriting the `gated` file, as `ki-deck gate` does.
   * Calls of that category still waiting when it goes off are handed to Kiro's own prompt.
   */
  setGate(category: GateCategory, on: boolean): Promise<void> {
    return this.gates.setGate(category, on);
  }

  /**
   * Brings the session's window forward and marks a finished turn as seen. In Kiro, the
   * companion of that window then shows the chat itself, or the integrated terminal kiro-cli
   * runs in. A deck session has no window: it becomes the target of the deck keys, and its
   * transcript opens. The turn counts as seen even when no window could be raised (false): the
   * press was the look, and the Inbox's next press must reach the next session, not the same one.
   */
  async focus(id: string): Promise<boolean> {
    const s = this.registry.get(id);
    if (!s) return false;
    this.sessionSettings.select(s);
    this.limitsAgent = s.agent; // Usage keys on "auto" show this session's account
    const deck = s.surface === "deck" ? this.deck.get(id) : undefined;
    if (deck) this.deck.select(id);
    this.changed();
    // Claude Code in a Kiro window whose companion opens its conversation: the plan only raises it.
    const claudeInKiro =
      s.agent === "claude" && s.surface === "ide" && s.origin.bundle === KIRO_BUNDLE && this.companions.supports(s.id, this.windowFolderOf(s), "claude-session");
    const raised = await this.raiseWindow(s, deck?.transcript, !claudeInKiro);
    const shown = await this.showInWindow(s, claudeInKiro);
    this.acknowledge(id);
    return raised || shown;
  }

  /** Runs the focus plan (src/bridge/focus.ts): each way is tried until one fully succeeds. */
  private async raiseWindow(s: Session, transcript: string | undefined, link: boolean): Promise<boolean> {
    // Kiro windows' folders: a VS Code window's folder must not open a Kiro window.
    const ideRoots = [...this.registry.all().filter((x) => x.surface === "ide" && x.cwd).map((x) => x.cwd), ...this.companions.listKiro().flatMap((c) => c.folders)];
    for (const attempt of planFocus(s, ideRoots, this.bins, transcript, this.os, link)) {
      let ok = true;
      for (const step of attempt) {
        if (step.delayMs) await new Promise((resolve) => setTimeout(resolve, step.delayMs));
        const result = await this.run(step.cmd, step.args, step.env ? { env: step.env } : undefined);
        if (!result.ok) {
          this.log.debug(`focus step failed: ${step.cmd} ${result.stderr.trim()}`);
          ok = false;
          break;
        }
      }
      if (ok) return true;
    }
    return false;
  }

  /**
   * Asks the companion of the session's Kiro window to show the chat (Kiro's own, or Claude Code's
   * conversation in its panel), or the terminal kiro-cli runs in. Chats of other agents in other
   * editors have no companion.
   */
  private async showInWindow(s: Session, claudeInKiro: boolean): Promise<boolean> {
    if (claudeInKiro) {
      // After the raise, as the plan's link would be: the window opens the link itself, but an
      // editor may still hand it to its last active window.
      await new Promise((resolve) => setTimeout(resolve, LINK_DELAY_MS));
      return this.companions.send(s.id, this.windowFolderOf(s), { kind: "claude-session", sessionId: s.id });
    }
    if (s.surface === "ide") return s.agent === "kiro" && this.companions.send(s.id, s.cwd, { kind: "focus", sessionId: s.id });
    if (s.surface !== "cli" || s.origin.bundle !== KIRO_BUNDLE) return false;
    // The companion finds the terminal by its shell among the agent's ancestors (any OS), or by
    // the tty (companions before 0.9.0 only know that one).
    const tty = TTY.test(s.origin.tty) ? s.origin.tty : "";
    const pids = s.origin.ancestors ?? [];
    if (!tty && pids.length === 0) return false;
    return this.companions.send(s.id, s.cwd, { kind: "terminal", tty, ...(pids.length ? { pids } : {}) });
  }

  /** The folder that finds a Claude Code session's Kiro window: the one the window opened (cwd follows `cd`). */
  private windowFolderOf(s: Session): string {
    return s.origin.project || s.cwd;
  }

  acknowledge(id: string): void {
    if (this.registry.acknowledge(id, this.now())) this.changed();
  }

  /**
   * Writes the activity report of the last `days` days (src/bridge/report.ts) to
   * ~/.ki-deck/reports/kiro-report-<date>.html and opens it in the default browser.
   * Returns the file. Rejects when the file cannot be written or opened.
   */
  async openReport(options: { days?: number; open?: boolean } = {}): Promise<string> {
    const span = Math.max(1, Math.min(366, Math.floor(options.days ?? REPORT_DAYS)));
    const now = new Date(this.now());
    // One day's file at a time: memory stays flat, and hook events are handled between files.
    const builder = new ReportBuilder();
    for (let i = span - 1; i >= 0; i--) {
      const date = new Date(now.getFullYear(), now.getMonth(), now.getDate() - i);
      const text = await readFile(ledgerFile(this.paths.data, date), "utf8").catch(() => "");
      builder.add({ date: localDate(date), text });
    }
    const html = renderReport({
      stats: builder.result(),
      now,
      presentation: this.settings.presentationMode,
      version: this.options.version,
      // Every agent with a reading (a Usage key, dial or Neo infobar keeps them fresh).
      limits: AGENTS.map((a) => this.limitsOf(a).limits).filter((l): l is AgentLimits => l !== undefined),
    });
    const dir = join(this.paths.base, "reports");
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const file = join(dir, `kiro-report-${localDate(now)}.html`);
    await writeFile(file, html, { mode: 0o600 });
    await keepNewest(dir, ACTIVITY_REPORT, REPORTS_KEPT);
    if (options.open !== false) {
      const step = openFile(file, this.os, this.bins.kdHook);
      const opened = await this.run(step.cmd, step.args, step.env ? { env: step.env } : undefined);
      if (!opened.ok) throw new Error(`could not open ${file}: ${opened.stderr.trim()}`);
    }
    this.log.info(`report: ${span} days written to ${file}`);
    return file;
  }

  /**
   * Hold on a Session key. Marks a finished turn or an ungated alert as seen; with nothing left
   * to mark, removes the session from the deck (its next hook event brings it back). A working
   * session, or one with a call waiting on the deck, stays: it would come straight back, or its
   * approval would lose its key.
   */
  clear(id: string): ClearResult {
    const s = this.registry.get(id);
    if (!s) return "gone";
    if (this.registry.acknowledge(id, this.now())) {
      this.changed();
      return "acknowledged";
    }
    if (s.state === "working" || this.approvals.forSession(id).length > 0) return "busy";
    this.registry.dismiss(id);
    this.changed();
    return "dismissed";
  }

  acknowledgeAll(): void {
    let any = false;
    const now = this.now();
    for (const { session } of this.inbox()) any = this.registry.acknowledge(session.id, now) || any;
    if (any) this.changed();
  }

  /**
   * Stream Deck reports that Kiro quit. Only sessions whose agent process is gone are dropped,
   * so a report that arrives while Kiro still runs cannot clear live sessions.
   */
  applicationTerminated(application: string): void {
    // macOS reports the bundle ID or the app, Windows the executable ("Kiro.exe").
    if (application !== KIRO_BUNDLE && !/\bKiro(\.app)?$/.test(application) && !/(^|[\\/])Kiro\.exe$/i.test(application)) return;
    this.log.info(`Stream Deck reports that ${application} quit`);
    const fromKiro = (s: Session) => s.surface === "ide" || s.origin.bundle === KIRO_BUNDLE;
    if (this.registry.removeWhere((s) => fromKiro(s) && !this.registry.harnessAlive(s), "app-quit")) this.changed();
  }

  // ---- Hook handling -------------------------------------------------------------------

  private onHook(request: HookRequest): Reply | Promise<Reply> {
    this.companionRoutes.hookArrived(request.event.session_id);
    if (request.mode === "gate") return this.gates.onGate(request);
    if (request.mode === "pretool") {
      // kd-hook's combined hook: the report and, with a category, the gate request in one.
      const held = request.category !== "";
      this.observe(request.event, request.meta, undefined, held);
      return held ? this.gates.onGate(request) : { status: 204 };
    }
    if (request.mode === "permission") {
      // Claude Code shows its own prompt: held for the deck, except its own questions (only reported).
      this.observe(request.event, request.meta);
      return request.category !== "" ? this.gates.onPermission(request) : { status: 204 };
    }
    this.observe(request.event, request.meta);
    return { status: 204 };
  }

  /**
   * One lifecycle event, from a hook or from a deck session (`credits`: what its turn used).
   * `held`: the combined hook says whether a gate request comes with this PreToolUse; without it,
   * the bridge expects one from Kiro's separate gate hooks when the tool's gate is on.
   */
  private observe(hookEvent: HookEvent, meta: HookMeta, credits?: number, held?: boolean): void {
    const now = this.now();
    const event = typeof hookEvent.hook_event_name === "string" ? hookEvent.hook_event_name : "";
    const s = this.registry.ingest(hookEvent, meta, now);
    // Claude Code's own prompt answered in VS Code: the call ran, or the turn moved on.
    if (typeof hookEvent.session_id === "string") this.gates.answeredInApp(hookEvent.session_id, event, hookEvent);
    if (s) {
      // A covered tool with its gate on (or lockdown on) must send a gate request before it runs.
      // Deck sessions run no hooks; the deck answers their permission requests itself.
      if (event === "PreToolUse" && s.lastTool && s.surface !== "deck") {
        s.lastTool.expectGate = held ?? this.gates.expectsGate(s.lastTool.name);
      }
      void this.ledger.record(event, s, this.settings.ledger.storeRaw, new Date(now), credits);
      // Claude Code's and Copilot's chats report no context use: their logs have it.
      if ((s.agent === "claude" || s.agent === "copilot") && s.surface !== "deck") this.transcripts.observe(s.agent, s.id, event, hookEvent);
      // A finished turn used some of its agent's limits: read them right after (a monitor never
      // overlaps fetches, and Claude Code's and Copilot's wait for their minute).
      if (event === "Stop") this.monitorOf(s.agent).nudge(TURN_END_USAGE_DELAY_MS);
      if (event === "UserPromptSubmit") this.mayNeedYouNotified.delete(s.id);
      const minTurnMs = this.settings.notifications.minTurnSeconds * 1000;
      if (event === "Stop" && s.lastTurnMs !== undefined && s.lastTurnMs >= minTurnMs) {
        void this.notifier.turnFinished(s, s.lastTurnMs);
      }
    }
    this.changed();
  }

  // ---- Session settings (session-settings.ts) ------------------------------------------

  /** Settings shown by Model, Effort and Autonomy for the last pressed Session key. */
  settingsTarget(): SessionSettingsView | undefined {
    return this.sessionSettings.target();
  }

  /** Models for setting keys: configured order when present, otherwise Kiro's advertised order. */
  settingsModels(): Choice[] {
    return this.sessionSettings.models();
  }

  settingsSet(setting: ConfigId, value: string, id?: string): Promise<SessionSettingsView> {
    return this.sessionSettings.set(setting, value, id);
  }

  settingsCycle(setting: "model" | "effortLevel", id?: string): Promise<SessionSettingsView> {
    return this.sessionSettings.cycle(setting, id);
  }

  // ---- Deck sessions (deck-control.ts) -------------------------------------------------

  /** The deck session the Stop and Prompt keys, and `ki-deck deck`, act on. */
  deckTarget(): DeckView | undefined {
    return this.deckControl.target();
  }

  /** Models for the model keys: `deck.models` from config.json in that order, else Kiro's own list. */
  deckModels(): Choice[] {
    return this.deckControl.models();
  }

  /**
   * Budget guard: true once the credits used this cycle reach `budget.warnPercent`, so model
   * keys mark models that cost more than Auto. Needs a credits reading (a Usage key, a usage
   * dial or the Neo infobar keeps it fresh).
   */
  budgetLow(): boolean {
    const percent = this.usage.state.snapshot?.credits?.percent;
    const warn = this.settings.budget.warnPercent;
    return percent !== undefined && warn > 0 && percent >= warn;
  }

  /** Model name for keys and tiles: "Opus 5.5 · 2x". */
  deckModelLabel(choice: Choice | undefined): string {
    return this.deckControl.modelLabel(choice);
  }

  deckStart(cwd: string, init: DeckInit = {}, prompt?: string): Promise<DeckView> {
    return this.deckControl.start(cwd, init, prompt);
  }

  /** A new turn when the session is idle, steering for its running turn otherwise. */
  deckPrompt(text: string, id?: string): Promise<"started" | "steered"> {
    return this.deckControl.prompt(text, id);
  }

  /** Stops the turn of the target (or given) deck session. False when none runs. */
  deckStop(id?: string): boolean {
    return this.deckControl.stop(id);
  }

  deckSet(setting: string, value: string, id?: string): Promise<DeckView> {
    return this.deckControl.set(setting, value, id);
  }

  /** Next value of a setting; models follow the model keys' order. */
  deckCycle(setting: string, id?: string): Promise<DeckView> {
    return this.deckControl.cycle(setting, id);
  }

  // ---- Internals -----------------------------------------------------------------------

  /**
   * UNGATED: a call whose gate was on finished without its gate request. Kiro ran it without
   * asking the deck, so the gate hook is not loaded (or does not cover the tool), and allow
   * rules written for gate mode would let such calls run with no prompt at all.
   */
  private onToolDone(s: Session, call: ToolCall, now: number): void {
    if (!call.expectGate || call.gated) return;
    this.log.warn(`UNGATED: ${call.name} (${call.category}) ran in session ${s.id} (${s.workspace}) without a gate request`);
    void this.ledger.ungated(s, call, this.settings.ledger.storeRaw, new Date(now));
    if (this.registry.flagUngated(s, call, now)) void this.notifier.ungated(s, call);
    this.changed();
  }

  private approvalAttention(s: Session): Attention | undefined {
    const waiting = this.approvals.forSession(s.id)[0];
    if (!waiting) return undefined;
    return { kind: "approval", since: waiting.createdAt, detail: `${waiting.category}: ${waiting.summary}`, category: waiting.category };
  }

  private tick(): void {
    this.stalls?.check();
    void this.sessionSettings.refresh();
    let changed = this.registry.tick(this.now());
    // A session known only from a native prompt leaves the deck with its last prompt.
    const promptEnded = (s: Session) => s.promptOnly === true && this.approvals.forSession(s.id).length === 0;
    if (this.registry.removeWhere(promptEnded, "prompt-ended")) changed = true;
    if (this.gates.followFiles()) changed = true; // `ki-deck lockdown` and `ki-deck gate` only write files
    if (this.agentIconsFor !== undefined && this.agentIconsFor !== this.settings) void this.loadAgentIcons(); // config.json was reloaded
    this.syncLimitWatch(); // an agent seen for the first time, or `usage.claude` switched
    const inbox = this.inbox();
    const key = inbox.map((i) => `${i.session.id}:${i.attention.kind}`).join(",");
    if (key !== this.attentionKey) {
      this.attentionKey = key;
      changed = true;
    }
    if (this.settings.notifications.mayNeedYou) {
      for (const { session, attention } of inbox) {
        if (attention.kind !== "may-need-you" || this.mayNeedYouNotified.has(session.id)) continue;
        this.mayNeedYouNotified.add(session.id);
        void this.notifier.mayNeedYou(session);
      }
    }
    if (changed) this.changed();
  }

  /**
   * kd-hook leaves `run/seen-<surface>` for Kiro and `run/seen-<agent>-<surface>` for the others
   * (hooks/kd-hook/main.go, `markSeen`), so an agent seen before a restart still counts.
   */
  private async loadSeenAgents(): Promise<void> {
    const names = await readdir(join(this.paths.base, "run")).catch(() => [] as string[]);
    for (const name of names) {
      const m = /^seen-(?:([a-z]+)-)?(?:ide|cli)$/.exec(name);
      if (!m) continue;
      const agent = m[1] === undefined ? "kiro" : parseAgent(m[1]);
      if (agent) this.seenAgents.add(agent);
    }
  }

  /**
   * Reads the SVG files config.json `agentIcons` names (absolute, or from `~/`) and hands their
   * shapes to the renderer; an agent without a usable file keeps ki-deck's own glyph, and the log
   * says why. Read again whenever config.json changes.
   */
  private async loadAgentIcons(): Promise<void> {
    const config = this.settings;
    this.agentIconsFor = config;
    const glyphs: Partial<Record<Agent, Glyph>> = {};
    for (const agent of AGENTS) {
      const file = config.agentIcons[agent].trim();
      if (!file) continue;
      const path = file === "~" || file.startsWith("~/") ? join(homedir(), file.slice(1)) : file;
      try {
        const result = parseGlyph(await readFile(path, "utf8"));
        if ("glyph" in result) glyphs[agent] = result.glyph;
        else this.log.warn(`agentIcons.${agent}: ${path} ${result.error}; keeping ki-deck's own glyph`);
      } catch (err) {
        this.log.warn(`agentIcons.${agent}: cannot read ${path} (${err instanceof Error ? err.message : String(err)}); keeping ki-deck's own glyph`);
      }
    }
    // config.json may have changed again while the files were read; the next tick catches up.
    if (this.agentIconsFor === config) setAgentGlyphs(glyphs);
    this.changed();
  }

  /** Coalesces bursts of hook events into one re-render. */
  private changed(): void {
    if (this.emitQueued) return;
    this.emitQueued = true;
    setImmediate(() => {
      this.emitQueued = false;
      this.emit("changed");
    });
  }

  private health(): unknown {
    return {
      ok: true,
      version: this.options.version,
      pid: process.pid,
      streamDeck: this.streamDeckConnected,
      sessions: this.registry.all().length,
      approvals: this.approvals.pending().length,
      lockdown: this.lockdown,
      gated: this.gates.gated(),
      usage: this.usage.state.snapshot?.credits?.percent,
      usageAt: this.usage.state.fetchedAt === undefined ? undefined : new Date(this.usage.state.fetchedAt).toISOString(),
      usageSource: this.usageSource, // "deck", "kiro" (a Kiro window) or "kiro-cli"
      usageConnected: this.usageClient?.connected ?? false, // kiro-cli kept running between refreshes
      // Every agent's limit closest to full, when it was read, and the last error.
      limits: limitsSummary(AGENTS.map((a) => this.limitsOf(a))),
      copilotSource: this.copilotClient.source, // "vscode" (a VS Code window's companion) or "gh"
      deckSessions: this.deck.size,
      deckConnected: this.deck.connected,
      // `host`, not `pid`: the CLI reads the bridge's own "pid" from this document.
      companions: this.companions.list().map((c) => ({ host: c.pid, version: c.version, ...(c.app ? { app: c.app } : {}) })),
      push: this.pusher.status(),
      // More than one: the keys show agent marks.
      agents: this.agentsSeen(),
      // Workspaces whose chats reach the deck only through Kiro's prompts (their window runs no hooks).
      noHooks: this.companionRoutes.noHooksWorkspaces(),
      // The newest stalls of the event loop: no hook got an answer meanwhile.
      stalls: this.stalls?.recent ?? [],
    };
  }

  /** Debug view for `curl --unix-socket ... /v1/sessions`. Tool summaries are left out. */
  private snapshot(): unknown {
    const iso = (t: number | undefined) => (t === undefined ? undefined : new Date(t).toISOString());
    return this.registry.all().map((s) => ({
      id: s.id,
      agent: s.agent,
      workspace: s.workspace,
      cwd: s.cwd,
      surface: s.surface,
      state: s.state,
      attention: this.attention(s)?.kind,
      ungated: s.ungated && { tool: s.ungated.tool, category: s.ungated.category, count: s.ungated.count, at: iso(s.ungated.at) },
      approvals: this.approvals.forSession(s.id).map((a) => ({ category: a.category, tool: a.toolName, since: iso(a.createdAt) })),
      origin: s.origin,
      pending: s.pending.map((t) => ({ name: t.name, category: t.category, since: iso(t.since) })),
      lastTool: s.lastTool && { name: s.lastTool.name, category: s.lastTool.category },
      counts: s.counts,
      contextPercent: s.contextPercent ?? this.deck.get(s.id)?.contextPercent,
      firstSeen: iso(s.firstSeen),
      lastEvent: iso(s.lastEvent),
    }));
  }
}
