// Deck sessions as the keys and `ki-deck deck` see them: start, prompt, stop, settings, and the
// permission requests a deck session asks. Tier 2: it rests on kiro-cli's ACP (src/bridge/deck.ts).

import { statSync } from "node:fs";
import { basename, isAbsolute } from "node:path";
import type { ApprovalQueue } from "./approvals";
import { askInput, companionCategory } from "./companion";
import type { Config } from "./config";
import { shortModelName, type Choice, type DeckAnswer, type DeckAsk, type DeckHost, type DeckInit, type DeckView } from "./deck";
import { LOCKDOWN_REASON } from "./gates";
import type { Reply } from "./server";
import type { SessionRegistry } from "./sessions";
import { describe, summarize } from "./tools";

/** Longest prompt a deck session accepts from the CLI or a key. */
const MAX_PROMPT_CHARS = 100_000;
/** No Kiro dialog waits behind a deck session; this backstop ends a forgotten ask (as "cancelled"). */
const DECK_ASK_TIMEOUT_MS = 30 * 60_000;

/** A deck request the bridge declines (lockdown, a bad folder, no such session): not a failure. */
export class DeckRefusal extends Error {
  override name = "DeckRefusal";
}

/** The models for model keys: `deck.models` from config.json in that order, else the offered list. */
export function pinnedModels(offered: Choice[], configured: readonly unknown[]): Choice[] {
  const pinned = configured.filter((m): m is string => typeof m === "string" && m !== "");
  if (pinned.length === 0) return offered;
  if (offered.length === 0) return pinned.map((value) => ({ value, name: value }));
  return pinned.flatMap((value) => offered.filter((c) => c.value === value));
}

export interface DeckControlDeps {
  deck: DeckHost;
  registry: SessionRegistry;
  approvals: ApprovalQueue;
  lockdown: () => boolean;
  settings: () => Config;
  now: () => number;
  /** Opens the transcript and makes the session the target (`ki-deck deck open`). */
  focus: (sessionId: string) => Promise<boolean>;
}

export class DeckControl {
  constructor(private readonly deps: DeckControlDeps) {}

  /** The deck session the Stop and Prompt keys, and `ki-deck deck`, act on. */
  target(): DeckView | undefined {
    return this.deps.deck.target();
  }

  /** Models for the model keys: `deck.models` from config.json in that order, else Kiro's own list. */
  models(): Choice[] {
    return pinnedModels(this.deps.deck.models, this.deps.settings().deck.models);
  }

  /** Model name for keys and tiles: "Opus 5.5 · 2x". */
  modelLabel(choice: Choice | undefined): string {
    if (!choice) return "";
    const rate = choice.rate !== undefined ? ` · ${Number(choice.rate.toFixed(2))}x` : "";
    return `${shortModelName(choice.name)}${rate}`;
  }

  async start(cwd: string, init: DeckInit = {}, prompt?: string): Promise<DeckView> {
    const { deck } = this.deps;
    if (this.deps.lockdown()) throw new DeckRefusal("lockdown is on: no deck session starts until it is lifted");
    if (!isAbsolute(cwd) || !isDirectory(cwd)) throw new DeckRefusal(`not a folder: ${cwd || "(none)"}`);
    if (prompt !== undefined) checkPrompt(prompt);
    const view = await deck.start(cwd, { ...init, autopilot: init.autopilot ?? this.deps.settings().deck.autopilot });
    if (prompt) await deck.prompt(view.id, prompt);
    return deck.get(view.id) ?? view;
  }

  /** A new turn when the session is idle, steering for its running turn otherwise. */
  async prompt(text: string, id?: string): Promise<"started" | "steered"> {
    if (this.deps.lockdown()) throw new DeckRefusal("lockdown is on: deck sessions take no prompts until it is lifted");
    checkPrompt(text);
    return this.deps.deck.prompt(this.idOf(id), text);
  }

  /** Stops the turn of the target (or given) deck session. False when none runs. */
  stop(id?: string): boolean {
    const target = this.deps.deck.find(id);
    return target !== undefined && this.deps.deck.cancel(target.id);
  }

  set(setting: string, value: string, id?: string): Promise<DeckView> {
    return this.deps.deck.set(this.idOf(id), setting, value);
  }

  /** Next value of a setting; models follow the model keys' order. */
  cycle(setting: string, id?: string): Promise<DeckView> {
    const values = setting === "model" ? this.models().map((c) => c.value) : undefined;
    return this.deps.deck.cycle(this.idOf(id), setting, values);
  }

  /**
   * A deck session asks permission (Supervised, or a call Kiro's rules ask about). It joins the
   * same queue; Allow and Deny answer it. With no Kiro dialog behind it, anything else (timeout,
   * the turn ending) answers "cancelled", which runs nothing.
   */
  async ask(ask: DeckAsk, signal: AbortSignal): Promise<DeckAnswer> {
    if (this.deps.lockdown()) return { kind: "deny", reason: LOCKDOWN_REASON };
    const toolName = ask.toolId ?? (ask.review ? "review" : "tool");
    const input = askInput(ask);
    const session = this.deps.registry.get(ask.sessionId);
    const { decision } = this.deps.approvals.request(
      {
        sessionId: ask.sessionId,
        workspace: session?.workspace ?? (ask.cwd ? basename(ask.cwd) : ""),
        category: ask.review ? "review" : companionCategory(ask),
        toolName,
        summary: ask.review ? "keep the changes" : summarize(toolName, input),
        detail: ask.review ? "Keep (Allow) or undo (Deny) the file changes of this turn" : describe(toolName, input),
        createdAt: this.deps.now(),
        source: "deck",
      },
      {
        timeoutMs: DECK_ASK_TIMEOUT_MS,
        onTimeout: () => ({ kind: "ask", reason: "Nobody answered on Stream Deck.", by: "timeout" }),
        signal,
      },
    );
    const outcome = await decision;
    if (outcome.kind === "allow") return { kind: "allow" };
    if (outcome.kind === "deny") return { kind: "deny", ...(outcome.reason ? { reason: outcome.reason } : {}) };
    return { kind: "cancel" };
  }

  /** `ki-deck deck ...` over the socket. Replies `{ ok, message, ... }` as JSON. */
  async command(command: string, body: Record<string, unknown>): Promise<Reply> {
    const { deck } = this.deps;
    const text = (v: unknown) => (typeof v === "string" ? v : "");
    const session = text(body.session) || undefined;
    const done = (message: string, extra: object = {}): Reply => ({ status: 200, body: JSON.stringify({ ok: true, message, ...extra }) });
    const describeView = (v: DeckView) =>
      [
        `${v.id}  ${v.workspace}  ${v.working ? "working" : "idle"}`,
        `  model ${this.modelLabel(v.model) || "?"}${v.effort ? `, effort ${v.effort}` : ""}, ${v.autopilot === false ? "Supervised" : "Autopilot"}`,
        `  credits ${v.totalCredits.toFixed(2)}${v.contextPercent !== undefined ? `, context ${Math.round(v.contextPercent)}%` : ""}`,
        `  transcript ${v.transcript}`,
      ].join("\n");
    try {
      switch (command) {
        case "list": {
          const views = deck.list();
          const target = deck.target()?.id;
          const lines = views.map((v) => `${v.id === target ? "* " : "  "}${describeView(v).replace(/\n/g, "\n  ")}`);
          return done(views.length ? lines.join("\n") : "No deck sessions.", { sessions: views, target });
        }
        case "models": {
          const models = this.models();
          const current = deck.find(session)?.model?.value;
          const lines = models.map((m) => `${m.value === current ? "* " : "  "}${m.value.padEnd(22)} ${this.modelLabel(m)}`);
          return done(models.length ? lines.join("\n") : "Kiro lists its models once a deck session has started.", { models });
        }
        case "start": {
          const autopilot = typeof body.autopilot === "boolean" ? body.autopilot : undefined;
          const init: DeckInit = {
            ...(text(body.model) ? { model: text(body.model) } : {}),
            ...(text(body.effort) ? { effort: text(body.effort) } : {}),
            ...(autopilot !== undefined ? { autopilot } : {}),
          };
          const view = await this.start(text(body.cwd), init, text(body.prompt) || undefined);
          return done(`Started ${describeView(view)}`, { session: view });
        }
        case "say": {
          const result = await this.prompt(text(body.text), session);
          return done(result === "started" ? "Sent." : "Sent as steering for the running turn.", { result });
        }
        case "stop":
          return done(this.stop(session) ? "Stopping the turn." : "Nothing is running.");
        case "set": {
          const view = await this.set(text(body.setting), text(body.value), session);
          return done(describeView(view), { session: view });
        }
        case "close": {
          const id = this.idOf(session);
          await deck.close(id);
          return done(`Closed ${id}.`);
        }
        case "open": {
          const id = this.idOf(session);
          return (await this.deps.focus(id))
            ? done(`Opened the transcript of ${id}.`)
            : { status: 500, body: JSON.stringify({ ok: false, message: "could not open the transcript" }) };
        }
        default:
          return { status: 404, body: JSON.stringify({ ok: false, message: `unknown deck command: ${command}` }) };
      }
    } catch (err) {
      const status = err instanceof DeckRefusal ? 409 : 500;
      return { status, body: JSON.stringify({ ok: false, message: err instanceof Error ? err.message : String(err) }) };
    }
  }

  private idOf(id?: string): string {
    const target = this.deps.deck.find(id);
    if (!target) throw new DeckRefusal(id ? `no deck session ${id}` : "no deck session; start one with: ki-deck deck start");
    return target.id;
  }
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function checkPrompt(text: string): void {
  if (!text.trim()) throw new DeckRefusal("the prompt is empty");
  if (text.length > MAX_PROMPT_CHARS) throw new DeckRefusal(`the prompt is longer than ${MAX_PROMPT_CHARS} characters`);
}
