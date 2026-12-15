import {
  action,
  type DialDownEvent,
  type DialRotateEvent,
  type DidReceiveSettingsEvent,
  type KeyDownEvent,
  type KeyUpEvent,
  SingletonAction,
  type TouchTapEvent,
  type WillAppearEvent,
  type WillDisappearEvent,
} from "@elgato/streamdeck";
import type { Bridge, LimitChoice } from "../bridge";
import { renderToday, renderUsage, renderUsageDial, svgDataUrl, type UsageView } from "../render/tiles";
import { Flash } from "./flash";
import { PressTracker } from "./press";

type UsageSettings = {
  /** "credits" (default): the plan limits of an agent. "today": local activity from the ledger. */
  view?: "credits" | "today";
  /** Whose limits: "auto" (default) shows the agent closest to one of its limits. */
  agent?: LimitChoice;
};

type Kind = "credits" | "today" | "dial";

const viewOf = (settings: UsageSettings) => (settings.view === "today" ? "today" : "credits");
const choiceOf = (settings: UsageSettings): LimitChoice =>
  settings.agent === "kiro" || settings.agent === "claude" || settings.agent === "copilot" ? settings.agent : "auto";

/**
 * Shows an agent's plan limits (Kiro's credits, Claude Code's 5-hour and weekly limits, Copilot's
 * AI credits), or today's activity. "auto" (the default) shows the agent of the last pressed
 * session, else the one closest to a limit; with more than one agent seen, the key carries its
 * badge and a press moves on to the next agent. With one agent (or a key set to one) a press
 * reads it again. Hold opens the activity report; on Today a press does. Each agent's own program
 * reports the numbers (src/bridge/limits.ts), every `usage.refreshMinutes` while a key shows
 * them. As a dial (Stream Deck +) it shows them on the touch strip; push or tap does what a press
 * does, touch and hold opens the report.
 */
@action({ UUID: "net.streiner.ki-deck.usage" })
export class UsageKey extends SingletonAction<UsageSettings> {
  private readonly presses = new PressTracker();
  private readonly images = new Map<string, string>();
  private readonly shown = new Map<string, { kind: Kind; choice: LimitChoice }>();
  private readonly flash = new Flash((id) => {
    this.images.delete(id);
    void this.renderAll();
  });

  constructor(private readonly bridge: Bridge) {
    super();
    // Today's counts change with every hook event, limits with every fetch: both emit "changed".
    bridge.on("changed", () => void this.renderAll());
    setInterval(() => void this.renderAll(), 30_000).unref(); // "old" markers, the date after midnight
  }

  override async onWillAppear(ev: WillAppearEvent<UsageSettings>): Promise<void> {
    const settings = ev.payload.settings;
    this.setShown(ev.action.id, { kind: ev.action.isDial() ? "dial" : viewOf(settings), choice: choiceOf(settings) });
    this.images.delete(ev.action.id);
    await this.renderAll();
  }

  override onWillDisappear(ev: WillDisappearEvent<UsageSettings>): void {
    this.setShown(ev.action.id, undefined);
    this.images.delete(ev.action.id);
  }

  override async onDidReceiveSettings(ev: DidReceiveSettingsEvent<UsageSettings>): Promise<void> {
    const settings = ev.payload.settings;
    this.setShown(ev.action.id, { kind: ev.action.isDial() ? "dial" : viewOf(settings), choice: choiceOf(settings) });
    this.images.delete(ev.action.id);
    await this.renderAll();
  }

  override async onKeyDown(ev: KeyDownEvent<UsageSettings>): Promise<void> {
    if (!ev.action.isKey()) return;
    if (viewOf(ev.payload.settings) === "today") {
      // Today counts live, so a press has nothing to refresh: it opens the full report instead.
      await this.report(ev.action);
      return;
    }
    this.presses.down(ev.action.id); // a short press acts on key-up, a hold opens the report
  }

  override async onKeyUp(ev: KeyUpEvent<UsageSettings>): Promise<void> {
    if (!ev.action.isKey() || viewOf(ev.payload.settings) === "today") return;
    const press = this.presses.up(ev.action.id);
    if (press === "long") {
      await this.report(ev.action); // and stays on the same agent
      return;
    }
    if (!press) return;
    const result = await this.bridge.pressLimits(choiceOf(ev.payload.settings));
    // The next agent's limits are their own feedback: the key redraws with its badge.
    if (result === "refreshed") await this.flash.show(ev.action, "refreshed", "usage");
    else if (result === "failed") await this.flash.show(ev.action, "nope", "usage unavailable");
  }

  /** Push: as a key press (the next agent, or read again). */
  override async onDialDown(ev: DialDownEvent<UsageSettings>): Promise<void> {
    if ((await this.bridge.pressLimits(choiceOf(ev.payload.settings))) === "failed") await ev.action.showAlert();
  }

  /** Tap: as a push; touch and hold opens the report. */
  override async onTouchTap(ev: TouchTapEvent<UsageSettings>): Promise<void> {
    if (ev.payload.hold) {
      await this.bridge.openReport().catch(() => ev.action.showAlert());
      return;
    }
    if ((await this.bridge.pressLimits(choiceOf(ev.payload.settings))) === "failed") await ev.action.showAlert();
  }

  /**
   * Writes the activity report and opens it in the default browser. The key says so at once:
   * the browser can take seconds to show it, and the press needs an answer before that.
   */
  private async report(key: Parameters<Flash["show"]>[0]): Promise<void> {
    const shown = this.flash.show(key, "opened", "report in the browser");
    try {
      await this.bridge.openReport();
      await shown;
    } catch {
      await shown;
      await this.flash.show(key, "nope", "report failed");
    }
  }

  override onDialRotate(_ev: DialRotateEvent<UsageSettings>): void {
    // Nothing to turn; the dial only shows limits.
  }

  /** Keeps the agents' readings fresh exactly while at least one key or dial shows them. */
  private setShown(id: string, next: { kind: Kind; choice: LimitChoice } | undefined): void {
    const before = this.shown.get(id);
    if (before?.kind === next?.kind && before?.choice === next?.choice) return;
    const watches = (s: typeof next) => s !== undefined && s.kind !== "today";
    if (watches(before)) this.bridge.unwatchLimits(before!.choice);
    if (watches(next)) this.bridge.watchLimits(next!.choice);
    if (next) this.shown.set(id, next);
    else this.shown.delete(id);
  }

  private async renderAll(): Promise<void> {
    const now = new Date();
    const drawn = new Map<string, string>(); // one image per kind and agent choice
    const imageOf = (kind: Kind, choice: LimitChoice): string => {
      const id = `${kind}:${kind === "today" ? "" : choice}`;
      let image = drawn.get(id);
      if (image === undefined) {
        image = svgDataUrl(kind === "today" ? renderToday(this.bridge.today.value) : kind === "dial" ? renderUsageDial(this.usageView(choice), now) : renderUsage(this.usageView(choice), now));
        drawn.set(id, image);
      }
      return image;
    };
    for (const a of this.actions) {
      const shown = this.shown.get(a.id);
      if (!shown || this.flash.active(a.id)) continue;
      const image = imageOf(shown.kind, shown.choice);
      if (this.images.get(a.id) === image) continue;
      this.images.set(a.id, image);
      if (a.isDial()) await a.setFeedback({ canvas: image });
      else if (a.isKey()) await a.setImage(image);
    }
  }

  private usageView(choice: LimitChoice): UsageView {
    const s = this.bridge.shownLimits(choice);
    const refreshMs = (s.agent === "kiro" ? this.bridge.usageTiming() : this.bridge.limitTiming(s.agent)).idleMs;
    return {
      agent: s.agent,
      badge: this.bridge.agentsSeen().length > 1,
      ...(s.limits?.plan ? { plan: s.limits.plan } : {}),
      windows: s.limits?.windows ?? [],
      ...(s.limits?.overage ? { overage: s.limits.overage } : {}),
      ...(s.error && (s.errorAt ?? 0) >= (s.fetchedAt ?? 0) ? { error: s.error } : {}),
      fetching: s.fetching,
      stale: s.fetchedAt !== undefined && Date.now() - s.fetchedAt > 2 * refreshMs,
    };
  }
}
