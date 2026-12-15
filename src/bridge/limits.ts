// Every agent's plan limits in one shape, for the Usage key, its dial, the Neo infobar and the
// report. Pure: where the numbers come from is in usage.ts (Kiro) and agent-usage.ts (Claude
// Code, Copilot).

import type { Agent } from "./sessions";
import type { UsageSnapshot } from "./usage";

/** One limit of a plan: Kiro's credits, Claude's 5-hour and weekly windows, Copilot's AI credits. */
export interface LimitWindow {
  /** "credits", "5h", "7d", "Opus" (a weekly limit for one model), "AI credits", "premium requests", "chat". */
  label: string;
  /** Share used, 0 to 100 and more. */
  percent: number;
  used?: number;
  limit?: number;
  /** When it starts over: a local date (YYYY-MM-DD) or an ISO date and time. */
  resetsAt?: string;
}

export interface AgentLimits {
  agent: Agent;
  plan?: string;
  windows: LimitWindow[];
  /** Kiro: charges beyond the plan this cycle. */
  overage?: { amount: number; currency: string };
}

/** One agent's limits as the keys show them: the last reading, and how the last fetch went. */
export interface LimitsState {
  agent: Agent;
  limits?: AgentLimits;
  fetchedAt?: number;
  error?: string;
  errorAt?: number;
  fetching: boolean;
}

/** The window closest to its limit (the first of equals): what a key's ring shows. */
export function headline(limits: { windows: LimitWindow[] } | undefined): LimitWindow | undefined {
  let best: LimitWindow | undefined;
  for (const w of limits?.windows ?? []) if (!best || w.percent > best.percent) best = w;
  return best;
}

/** What an agent's plan counts, as a Usage key's label: "Credits" (Kiro), "Limits" (Claude Code), "AI credits" (Copilot). */
export function limitsTitle(agent: Agent, windows: LimitWindow[]): string {
  if (agent === "kiro") return "Credits";
  if (agent === "claude") return "Limits";
  const label = headline({ windows })?.label;
  return label === "chat" ? "Chat" : label === "premium requests" ? "Premium" : "AI credits";
}

/**
 * The agent closest to any of its limits, for keys that show "auto". Agents without a reading
 * come last; ties go Kiro, Claude Code, Copilot (the order of `states`).
 */
export function pickLimits(states: LimitsState[]): LimitsState | undefined {
  let best: { state: LimitsState; percent: number } | undefined;
  for (const state of states) {
    const percent = headline(state.limits)?.percent ?? -1;
    if (!best || percent > best.percent) best = { state, percent };
  }
  return best?.state;
}

/** Kiro's credits as limits. A plan an admin manages has none. */
export function kiroLimits(s: UsageSnapshot): AgentLimits {
  const c = s.credits;
  const windows: LimitWindow[] =
    c?.percent !== undefined
      ? [{ label: "credits", percent: c.percent, used: c.used, ...(c.limit !== undefined ? { limit: c.limit } : {}), ...(s.resetDate ? { resetsAt: s.resetDate } : {}) }]
      : [];
  return { agent: "kiro", plan: s.plan, windows, ...(c && c.overageCharges > 0 ? { overage: { amount: c.overageCharges, currency: c.currency } } : {}) };
}

/** For /v1/health: each agent's fullest limit, when it was read, and the last error when newer. */
export function limitsSummary(states: LimitsState[]): Record<string, unknown> {
  const iso = (t: number | undefined) => (t === undefined ? undefined : new Date(t).toISOString());
  return Object.fromEntries(
    states.map((s) => [s.agent, { percent: headline(s.limits)?.percent, at: iso(s.fetchedAt), ...(s.error && (s.errorAt ?? 0) >= (s.fetchedAt ?? 0) ? { error: s.error } : {}) }]),
  );
}
