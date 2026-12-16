// Stalls of the bridge's event loop. While it is blocked, no hook gets its answer: kd-hook gives
// a report 1 s and then traces "no answer within 1s", as a colleague's first Copilot chat after a
// VS Code start did (2026-12-15). Each stall of STALL_MS or more goes to the plugin log, and the
// newest few stay in /v1/health with their time, so `ki-deck debug-report` lines them up with
// kd-hook's trace.
//
// Measured as the lateness of a 100 ms timer: a stall of B ms makes it B minus up to 100 ms late,
// so a logged stall lasted at least that long. (Node's monitorEventLoopDelay reported 21 ms for a
// 400 ms block on Node 26, so it is not used.) About ten timer callbacks a second, each a clock read.

import type { Logger } from "./logger";

/** A delay this long is a stall: a hook waited a quarter of kd-hook's patience. */
export const STALL_MS = 250;
/**
 * A delay this long is the Mac (or PC) sleeping, not a block: the timer does not run while the
 * system sleeps, and Node's clock counts the sleep. Seen as 15 to 17 minute "stalls" between a
 * Mac's maintenance wakes (2026-12-16). Logged once as a sleep, not kept as a stall.
 */
export const SLEPT_MS = 30_000;
const INTERVAL_MS = 100;
const KEPT = 10;

export interface Stall {
  /** About when it ended (the check after it). */
  at: string;
  /** At least this long. */
  ms: number;
}

export class LoopStalls {
  /** The newest stalls, oldest first. */
  readonly recent: Stall[] = [];
  private readonly sample: () => number;
  private timer?: NodeJS.Timeout;

  /** `sample`: the longest stall in ms since the last call, for tests; else the timer's lateness. */
  constructor(
    private readonly log: Logger,
    private readonly now: () => number = Date.now,
    sample?: () => number,
  ) {
    if (sample) {
      this.sample = sample;
      return;
    }
    let last = performance.now();
    let worst = 0;
    this.timer = setInterval(() => {
      const at = performance.now();
      worst = Math.max(worst, at - last - INTERVAL_MS);
      last = at;
    }, INTERVAL_MS);
    this.timer.unref();
    this.sample = () => {
      const ms = worst;
      worst = 0;
      return ms;
    };
  }

  /** Called from the bridge's tick (once a second): notes a stall since the last call. */
  check(): void {
    const ms = Math.round(this.sample());
    if (ms < STALL_MS) return;
    if (ms >= SLEPT_MS) {
      this.log.info(`the system slept (or the plugin was suspended) for about ${Math.round(ms / 60_000)} min`);
      return;
    }
    this.recent.push({ at: new Date(this.now()).toISOString(), ms });
    if (this.recent.length > KEPT) this.recent.shift();
    this.log.warn(`event loop blocked for at least ${ms} ms: hooks and keys waited meanwhile`);
  }

  stop(): void {
    clearInterval(this.timer);
  }
}
