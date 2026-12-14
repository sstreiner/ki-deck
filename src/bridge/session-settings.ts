// Model, Effort and Autonomy for the session of the last pressed Session key: a deck session
// (through kiro-cli), or a Kiro IDE chat (read from Kiro's session.json, changed through the
// window's companion). Tier 2: it rests on Kiro's private interfaces.

import type { Companions, ConfigId } from "./companions";
import type { Config } from "./config";
import type { Choice, DeckHost, SessionSettingsView } from "./deck";
import { DeckRefusal, pinnedModels } from "./deck-control";
import type { IdeSettings } from "./ide-settings";
import type { Logger } from "./logger";
import type { Session, SessionRegistry } from "./sessions";

/** An unavailable/old companion is retried slowly; pressing the Session key retries at once. */
const IDE_PROBE_RETRY_MS = 30_000;

export interface SessionSettingsDeps {
  registry: SessionRegistry;
  deck: DeckHost;
  companions: Companions;
  ideSettings: IdeSettings;
  settings: () => Config;
  now: () => number;
  log: Logger;
  changed: () => void;
}

export class SessionSettings {
  /** The session of the last pressed Session key (not a CLI one: those have no settings here). */
  private selected?: string;
  private ideRefresh?: Promise<void>;
  private readonly ideProbes = new Set<string>();
  private readonly ideProbePending = new Set<string>();
  private readonly ideProbeRetryAt = new Map<string, number>();
  private readonly writes = new Map<string, Promise<SessionSettingsView>>();

  constructor(private readonly deps: SessionSettingsDeps) {}

  /** Settings shown by Model, Effort and Autonomy for the last pressed Session key. */
  target(): SessionSettingsView | undefined {
    if (!this.selected) return this.deps.deck.target();
    return this.view(this.selected);
  }

  /** Models for setting keys: configured order when present, otherwise Kiro's advertised order. */
  models(): Choice[] {
    return this.modelsFor(this.target());
  }

  set(setting: ConfigId, value: string, id?: string): Promise<SessionSettingsView> {
    const target = id ? this.view(id) : this.target();
    if (!target) return Promise.reject(new DeckRefusal("no selected session"));
    return this.enqueue(target.id, () => this.apply(target.id, setting, value));
  }

  cycle(setting: "model" | "effortLevel", id?: string): Promise<SessionSettingsView> {
    const target = id ? this.view(id) : this.target();
    if (!target) return Promise.reject(new DeckRefusal("no selected session"));
    return this.enqueue(target.id, async () => {
      const currentTarget = this.view(target.id);
      if (!currentTarget) throw new DeckRefusal("the selected session ended");
      const choices = setting === "model" ? this.modelsFor(currentTarget).map((choice) => choice.value) : currentTarget.effortLevels;
      const current = setting === "model" ? currentTarget.model?.value : currentTarget.effort;
      if (!current || choices.length === 0) throw new DeckRefusal(`this session has no ${setting} to change`);
      const next = choices[(choices.indexOf(current) + 1) % choices.length]!;
      return this.apply(currentTarget.id, setting, next);
    });
  }

  /** A Session key press: the session becomes the target, and an IDE chat's settings are read again. */
  select(s: Session): void {
    if (s.surface !== "cli") this.selected = s.id;
    if (s.surface === "ide") {
      this.ideProbeRetryAt.delete(s.id);
      void this.refresh().then(() => this.probe(s));
    }
  }

  /** The session left the deck. */
  forget(id: string): void {
    this.ideProbes.delete(id);
    this.ideProbePending.delete(id);
    this.ideProbeRetryAt.delete(id);
    if (this.selected === id) this.selected = undefined;
  }

  /** The window that owned this IDE chat went away or another one claimed it: what it offered no longer holds. */
  ownerLost(id: string): void {
    this.deps.ideSettings.clearConfigOptions(id);
    this.ideProbes.delete(id);
    this.ideProbeRetryAt.delete(id);
  }

  /** A companion reported this chat (its context use): if it is the target, try its settings at once. */
  contextReported(id: string): void {
    if (this.selected !== id) return;
    this.ideProbeRetryAt.delete(id);
    const s = this.deps.registry.get(id);
    if (s) void this.probe(s);
  }

  /** Reads Kiro's session metadata again (each tick, and on a Session key press). */
  refresh(): Promise<void> {
    const { ideSettings, registry, companions } = this.deps;
    if (this.ideRefresh) return this.ideRefresh;
    this.ideRefresh = ideSettings
      .refresh(registry.all(), (session) => companions.rootFor(session.id, session.cwd))
      .then((changed) => {
        if (changed) this.deps.changed();
        const selected = this.selected ? registry.get(this.selected) : undefined;
        if (selected) void this.probe(selected);
      })
      .finally(() => void (this.ideRefresh = undefined));
    return this.ideRefresh;
  }

  private async apply(id: string, setting: ConfigId, value: string): Promise<SessionSettingsView> {
    const { deck, registry, companions, ideSettings } = this.deps;
    const target = this.view(id);
    if (!target) throw new DeckRefusal("the selected session ended");
    if (deck.owns(target.id)) return deck.set(target.id, setting, value);
    const session = registry.get(target.id);
    if (!session || session.surface !== "ide") throw new DeckRefusal("this session's settings are read only");
    if (!target.writableSettings.includes(setting) || !companions.claims(session.id)) throw new DeckRefusal("this IDE setting is read only");
    const offered =
      setting === "model" ? target.models.map((choice) => choice.value) : setting === "effortLevel" ? target.effortLevels : target.autopilotValues;
    if (!offered.includes(value)) throw new DeckRefusal(`${value} is not a ${setting} Kiro offers (${offered.join(", ")})`);

    const result = await companions.requestConfig(session.id, setting, value);
    if (registry.get(session.id) !== session || !companions.claims(session.id)) throw new DeckRefusal("the selected session ended");
    if (!ideSettings.applyConfigOptions(session.id, result.configOptions)) ideSettings.setCurrent(session.id, setting, value);
    this.deps.changed();
    return ideSettings.view(session);
  }

  /** One write at a time per session, and none once the chat moved to another window. */
  private enqueue(id: string, write: () => Promise<SessionSettingsView>): Promise<SessionSettingsView> {
    const { companions, registry } = this.deps;
    const ownerGeneration = companions.generation(id);
    const previous = this.writes.get(id);
    const next = (previous ? previous.catch(() => undefined) : Promise.resolve()).then(() => {
      const session = registry.get(id);
      if (session?.surface === "ide" && companions.generation(id) !== ownerGeneration) {
        throw new DeckRefusal("the selected session changed windows");
      }
      return write();
    });
    const tracked = next.finally(() => {
      if (this.writes.get(id) === tracked) this.writes.delete(id);
    });
    this.writes.set(id, tracked);
    return tracked;
  }

  private modelsFor(target: SessionSettingsView | undefined): Choice[] {
    if (target?.metadataAvailable === false) return [];
    return pinnedModels(target?.models ?? [], this.deps.settings().deck.models);
  }

  private view(id: string): SessionSettingsView | undefined {
    const { deck, registry, companions, ideSettings } = this.deps;
    const deckView = deck.get(id);
    if (deckView) return deckView;
    const session = registry.get(id);
    if (!session) return undefined;
    if (session.surface === "ide") {
      const view = ideSettings.view(session);
      return companions.claims(session.id) ? view : { ...view, writableSettings: [] };
    }
    return {
      id: session.id,
      cwd: session.cwd,
      workspace: session.workspace,
      working: session.state === "working",
      metadataAvailable: false,
      writableSettings: [],
      models: [],
      effortLevels: [],
      autopilotValues: [],
    };
  }

  /** A no-op model set proves this IDE hub supports live config and returns its choices. */
  private async probe(session: Session): Promise<void> {
    const { registry, companions, ideSettings, log } = this.deps;
    if (session.surface !== "ide" || this.selected !== session.id || this.ideProbePending.has(session.id)) return;
    if ((this.ideProbeRetryAt.get(session.id) ?? 0) > this.deps.now()) return;
    if (this.ideProbes.has(session.id) && ideSettings.view(session).writableSettings.length > 0) return;
    const model = ideSettings.metadata(session.id)?.modelId;
    if (!model || this.selected !== session.id || !companions.claims(session.id)) return;
    this.ideProbes.delete(session.id);
    this.ideProbePending.add(session.id);
    try {
      const result = await companions.requestConfig(session.id, "model", model);
      if (registry.get(session.id) !== session || this.selected !== session.id || !companions.claims(session.id)) return;
      if (!ideSettings.applyConfigOptions(session.id, result.configOptions)) {
        this.ideProbeRetryAt.set(session.id, this.deps.now() + IDE_PROBE_RETRY_MS);
        return;
      }
      this.ideProbeRetryAt.delete(session.id);
      this.ideProbes.add(session.id);
      log.info(`IDE session ${session.id} settings are controllable through its companion`);
      this.deps.changed();
    } catch (error) {
      if (registry.get(session.id) === session && this.selected === session.id && companions.claims(session.id)) {
        this.ideProbeRetryAt.set(session.id, this.deps.now() + IDE_PROBE_RETRY_MS);
        log.debug(`IDE session ${session.id} settings remain read only: ${error instanceof Error ? error.message : String(error)}`);
      }
    } finally {
      this.ideProbePending.delete(session.id);
    }
  }
}
