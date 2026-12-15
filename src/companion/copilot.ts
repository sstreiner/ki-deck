// Copilot's quota for the deck, read in a VS Code window with VS Code's own GitHub sign-in: the
// companion asks `GET https://api.github.com/copilot_internal/user` (the endpoint Copilot's own
// clients read their quota from, as `gh api` does on the gh path) and hands the bridge only the
// fields parseCopilotUser (src/bridge/agent-usage.ts) reads. The token never leaves VS Code.
// No `vscode` import here, so it is unit-tested directly.

/** The GitHub sign-in scopes Copilot's own VS Code extension asks for first, so its session matches. */
export const GITHUB_SCOPES = ["user:email"];

/** VS Code's IDs of Copilot's extensions: with neither installed, the companion asks nobody. */
export const COPILOT_EXTENSIONS = ["GitHub.copilot-chat", "GitHub.copilot"];

const COPILOT_USER_URL = "https://api.github.com/copilot_internal/user";
const TIMEOUT_MS = 10_000;

/** What parseCopilotUser reads of the answer; everything else stays in the companion. */
const TOP = ["login", "access_type_sku", "copilot_plan", "token_based_billing", "quota_reset_date", "limited_user_reset_date"] as const;
const PREMIUM = ["unlimited", "entitlement", "quota_remaining", "percent_remaining", "overage_count", "credits_used", "token_based_billing"] as const;

const record = (v: unknown): Record<string, unknown> | undefined => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined);
const scalar = (v: unknown) => typeof v === "string" || typeof v === "number" || typeof v === "boolean";

function pick(from: Record<string, unknown>, keys: readonly string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of keys) if (scalar(from[key])) out[key] = typeof from[key] === "string" ? (from[key] as string).slice(0, 80) : from[key];
  return out;
}

/** The parts of `/copilot_internal/user`'s answer the deck shows: plan, quota and reset dates. */
export function copilotQuota(body: unknown): Record<string, unknown> {
  const o = record(body) ?? {};
  const out = pick(o, TOP);
  const premium = record(record(o.quota_snapshots)?.premium_interactions);
  if (premium) out.quota_snapshots = { premium_interactions: pick(premium, PREMIUM) };
  const monthly = record(o.monthly_quotas);
  if (monthly && typeof monthly.chat === "number") out.monthly_quotas = { chat: monthly.chat };
  const left = record(o.limited_user_quotas);
  if (left && typeof left.chat === "number") out.limited_user_quotas = { chat: left.chat };
  return out;
}

export type Fetch = (url: string, init: { headers: Record<string, string>; signal: AbortSignal }) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

/**
 * Asks GitHub for the signed-in account's Copilot quota. Throws with what GitHub said when it
 * refuses (401: the sign-in is no longer valid; 404: the account has no Copilot).
 */
export async function readCopilotQuota(token: string, version: string, fetchImpl: Fetch = fetch as unknown as Fetch): Promise<Record<string, unknown>> {
  const res = await fetchImpl(COPILOT_USER_URL, {
    headers: { authorization: `token ${token}`, accept: "application/json", "user-agent": `ki-deck-companion/${version}` },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    body = undefined;
  }
  if (!res.ok) {
    const message = typeof record(body)?.message === "string" ? `: ${(record(body)!.message as string).slice(0, 120)}` : "";
    if (res.status === 404) throw new Error(`this GitHub account has no Copilot (GitHub answered 404${message})`);
    throw new Error(`GitHub answered ${res.status}${message}`);
  }
  if (!record(body)) throw new Error("GitHub's answer is not JSON");
  return copilotQuota(body);
}
