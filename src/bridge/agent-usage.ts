// Plan limits of Claude Code and GitHub Copilot (limits.ts has the shape; Kiro's credits are in
// usage.ts). Each agent's own program is asked in its documented way, so it works the same on
// every OS and ki-deck never reads a token:
//
// - Claude Code: `claude -p /usage` with stream-json output, whose `usage_report` has the plan's
//   rate limits. A local command: no model call, no cost, no turn. The `claude` on the PATH, else
//   the copy an editor's Claude Code extension ships (VS Code, Kiro, Cursor, ...). It runs with
//   KI_DECK_PROBE set, so kd-hook keeps its session off the deck.
// - GitHub Copilot: `/copilot_internal/user`, the endpoint Copilot's own clients read their quota
//   from. Private (docs/MAINTAINING.md lists it); `usage.copilot` turns it off. Read first by the
//   companion in a VS Code window with VS Code's own GitHub sign-in (the token stays in VS Code,
//   only the numbers come back), else by `gh api`: gh's active account, or `usage.copilotAccount`,
//   whose token gh hands to itself through the environment (that one is read through gh only).

import { readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { AgentLimits, LimitWindow } from "./limits";
import { findExecutable, toolEnv, type Runner } from "./system";

const record = (v: unknown): Record<string, unknown> => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const capitalize = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const lastLine = (text: string) => text.trim().split("\n").filter(Boolean).at(-1)?.trim().slice(0, 200) ?? "";

/**
 * toolEnv's PATH (the usual install folders), the one variable the probes add: the Runner starts
 * from the plugin's own environment anyway, and a copy of all of it would carry its secrets
 * (GH_TOKEN, say) into every options object.
 */
function runEnv(): Record<string, string> {
  const env = toolEnv();
  const key = Object.keys(env).find((k) => k.toUpperCase() === "PATH") ?? "PATH";
  const path = env[key];
  return path ? { [key]: path } : {};
}

// ---- Claude Code ------------------------------------------------------------------------------

/** An ISO date and time in UTC, or undefined when `v` is none. */
function instant(v: unknown): string | undefined {
  if (typeof v !== "string") return undefined;
  // Claude Code writes microseconds ("…00.271801+00:00"); three digits are all Date needs.
  const t = Date.parse(v.replace(/(\.\d{3})\d+/, "$1"));
  return Number.isNaN(t) ? undefined : new Date(t).toISOString();
}

/** "session" -> "5h", "weekly_all" -> "7d", a weekly limit for one model -> its name ("Opus"). */
function claudeLabel(row: Record<string, unknown>): string {
  if (row.kind === "session") return "5h";
  if (row.kind === "weekly_all") return "7d";
  const scope = typeof row.scope === "string" ? row.scope : typeof record(row.scope).name === "string" ? (record(row.scope).name as string) : "";
  if (row.kind === "weekly_scoped") return scope ? capitalize(scope.slice(0, 12)) : "7d model";
  return String(row.kind ?? row.group ?? "limit").slice(0, 12);
}

/**
 * Reads the stream-json lines of `claude -p /usage`: the assistant message carries
 * `usage_report.rate_limits.limits`, one row per limit (`kind`, `percent`, `resets_at`).
 * Throws with Claude Code's own words when there is no report (not signed in, an API key).
 */
export function parseClaudeUsage(stdout: string): AgentLimits {
  let limits: unknown;
  let failure: string | undefined;
  for (const line of stdout.split("\n")) {
    if (!line.trim().startsWith("{")) continue;
    let o: Record<string, unknown>;
    try {
      o = record(JSON.parse(line));
    } catch {
      continue;
    }
    const rate = record(record(o.usage_report).rate_limits);
    if (Array.isArray(rate.limits)) limits = rate.limits;
    else if ("limits" in rate && rate.limits === null && limits === undefined) limits = null;
    if (o.type === "result" && o.is_error === true) failure = typeof o.result === "string" && o.result.trim() ? o.result.trim() : "Claude Code reported an error";
  }
  if (limits === null && !failure) {
    // Claude Code could not load them (Anthropic's usage endpoint answered 429, say) and printed
    // its last known text instead, which may be from a window that has already reset.
    throw new Error("Claude Code could not load the plan limits just now (Anthropic refuses frequent reads); trying again in 5 minutes");
  }
  if (!Array.isArray(limits)) {
    throw new Error(failure ? failure.split("\n")[0]!.slice(0, 200) : "Claude Code reported no plan limits (signed in with an API key?)");
  }
  const windows: LimitWindow[] = [];
  for (const value of limits) {
    const row = record(value);
    const percent = num(row.percent);
    if (percent === undefined) continue;
    const resetsAt = instant(row.resets_at);
    windows.push({ label: claudeLabel(row), percent, ...(resetsAt ? { resetsAt } : {}) });
  }
  return { agent: "claude", windows };
}

/** Editors whose extensions folder (`~/<dir>/extensions`) may hold Claude Code's extension. */
const EDITOR_DIRS = [".vscode", ".vscode-insiders", ".kiro", ".cursor", ".windsurf"];

/**
 * The `claude` binaries that editors' Claude Code extensions ship, newest version first
 * (`anthropic.claude-code-<version>[-<platform>]/resources/native-binary/claude[.exe]`).
 */
export function claudeInEditors(home = homedir(), platform: NodeJS.Platform = process.platform): string[] {
  const exe = platform === "win32" ? "claude.exe" : "claude";
  const found: Array<{ path: string; version: number[] }> = [];
  for (const editor of EDITOR_DIRS) {
    const dir = join(home, editor, "extensions");
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      const m = /^anthropic\.claude-code-(\d+)\.(\d+)\.(\d+)/.exec(name);
      if (m) found.push({ path: join(dir, name, "resources", "native-binary", exe), version: [Number(m[1]), Number(m[2]), Number(m[3])] });
    }
  }
  const newestFirst = (x: { version: number[] }, y: { version: number[] }) => {
    const i = x.version.findIndex((v, n) => v !== y.version[n]);
    return i < 0 ? 0 : y.version[i]! - x.version[i]!;
  };
  return found.sort(newestFirst).map((f) => f.path);
}

/** Claude Code: the one on the PATH (or in the usual install folders), else an editor's copy. */
export function findClaude(platform: NodeJS.Platform = process.platform): string | undefined {
  return findExecutable("claude", claudeInEditors(homedir(), platform), platform);
}

export interface ClaudeUsageOptions {
  run: Runner;
  /** Finds the claude binary; asked on every fetch, as an extension update moves it. */
  find?: () => string | undefined;
  /** Where it runs: a folder without project settings (~/.ki-deck). */
  cwd: string;
}

/** `claude -p /usage`, about 2 s. */
export class ClaudeUsageClient {
  constructor(private readonly options: ClaudeUsageOptions) {}

  async fetch(): Promise<AgentLimits> {
    const claude = (this.options.find ?? findClaude)();
    if (!claude) throw new Error("Claude Code not found: install it, or its extension in VS Code or Kiro");
    const args = ["-p", "/usage", "--output-format", "stream-json", "--verbose", "--no-session-persistence"];
    const result = await this.options.run(claude, args, { env: { ...runEnv(), KI_DECK_PROBE: "1" }, cwd: this.options.cwd, timeoutMs: 30_000 });
    try {
      return parseClaudeUsage(result.stdout);
    } catch (err) {
      if (!result.ok && lastLine(result.stderr)) throw new Error(`claude: ${lastLine(result.stderr)}`);
      throw err;
    }
  }
}

// ---- GitHub Copilot ---------------------------------------------------------------------------

/** "business" -> "Business", "individual_pro" -> "Individual Pro". */
function copilotPlan(v: unknown): string | undefined {
  return typeof v === "string" && v ? v.split(/[_\s]+/).filter(Boolean).map(capitalize).join(" ") : undefined;
}

const isoDate = (v: unknown): string | undefined => (typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : undefined);

/**
 * Reads `GET /copilot_internal/user`: `quota_snapshots.premium_interactions` for paid plans (in
 * AI credits where `token_based_billing` is set: `credits_used` of `entitlement`, both in
 * hundredths; else premium requests: entitlement less quota remaining), `monthly_quotas` and
 * `limited_user_quotas` (what is left) for Copilot Free's chat messages. An unlimited quota has
 * no window. Throws for an account without Copilot.
 */
export function parseCopilotUser(value: unknown): AgentLimits {
  const o = record(value);
  if (o.access_type_sku === "no_access" || (o.copilot_plan === undefined && o.quota_snapshots === undefined)) {
    throw new Error(`${typeof o.login === "string" ? o.login : "this GitHub account"} has no Copilot plan`);
  }
  const plan = copilotPlan(o.copilot_plan);
  const windows: LimitWindow[] = [];
  const premium = record(record(o.quota_snapshots).premium_interactions);
  const free = { limit: num(record(o.monthly_quotas).chat), left: num(record(o.limited_user_quotas).chat) };
  if (Object.keys(premium).length && premium.unlimited !== true) {
    const resetsAt = isoDate(o.quota_reset_date);
    const over = num(premium.overage_count) ?? 0;
    const entitlement = num(premium.entitlement);
    const tokens = premium.token_based_billing === true || o.token_based_billing === true;
    if (tokens && entitlement && entitlement > 0) {
      // Since 2026-06-01 Copilot bills in AI credits (by tokens). The endpoint counts hundredths
      // of the credits GitHub's billing page shows (22000 there is 220), and only `credits_used`
      // follows use: `quota_remaining` stayed put over a night of use (2026-12-15).
      const fromRemaining = num(premium.quota_remaining) !== undefined ? Math.max(0, entitlement - num(premium.quota_remaining)!) : 0;
      const used = ((num(premium.credits_used) ?? fromRemaining) + over) / 100;
      const limit = entitlement / 100;
      windows.push({ label: "AI credits", percent: (used / limit) * 100, used, limit, ...(resetsAt ? { resetsAt } : {}) });
    } else if (entitlement && entitlement > 0 && num(premium.quota_remaining) !== undefined) {
      // Premium requests, counted one by one.
      const used = Math.max(0, entitlement - num(premium.quota_remaining)!) + over;
      windows.push({ label: "premium requests", percent: (used / entitlement) * 100, used, limit: entitlement, ...(resetsAt ? { resetsAt } : {}) });
    } else if (num(premium.percent_remaining) !== undefined) {
      windows.push({ label: tokens ? "AI credits" : "premium requests", percent: 100 - num(premium.percent_remaining)!, ...(resetsAt ? { resetsAt } : {}) });
    }
  } else if (free.limit && free.limit > 0 && free.left !== undefined) {
    const used = Math.max(0, free.limit - free.left);
    const resetsAt = isoDate(o.limited_user_reset_date);
    windows.push({ label: "chat", percent: (used / free.limit) * 100, used, limit: free.limit, ...(resetsAt ? { resetsAt } : {}) });
  }
  return { agent: "copilot", ...(plan ? { plan } : {}), windows };
}

/** gh: on the PATH, in the usual install folders, or where its Windows installer puts it. */
export function findGh(platform: NodeJS.Platform = process.platform): string | undefined {
  const extra = platform === "win32" ? [join(process.env.ProgramFiles || "C:\\Program Files", "GitHub CLI", "gh.exe")] : [];
  return findExecutable("gh", extra, platform);
}

/** A GitHub login as gh takes it: letters, digits, `-` and (managed users) `_`, no leading dash. */
const GITHUB_LOGIN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,38}$/;

export interface CopilotUsageOptions {
  run: Runner;
  find?: () => string | undefined;
  /** `usage.copilotAccount`: "" for gh's active account. */
  account: () => string;
  /**
   * The quota as a VS Code window's companion read it (`/copilot_internal/user`'s answer, cut to
   * what parseCopilotUser reads), or undefined when no such window is open.
   */
  editor?: () => Promise<unknown> | undefined;
}

/** Copilot's quota through VS Code, else `gh api /copilot_internal/user`; each under a second. */
export class CopilotUsageClient {
  /** Who answered the last successful fetch, for /v1/health. */
  source?: "vscode" | "gh";

  constructor(private readonly options: CopilotUsageOptions) {}

  async fetch(): Promise<AgentLimits> {
    const account = this.options.account().trim();
    let editorError: string | undefined;
    // VS Code's sign-in is its own account, so a configured gh login is read through gh alone.
    const fromEditor = account ? undefined : this.options.editor?.();
    if (fromEditor) {
      try {
        const limits = parseCopilotUser(await fromEditor);
        this.source = "vscode";
        return limits;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        editorError = (message.includes("VS Code") ? message : `VS Code: ${message}`).slice(0, 200);
      }
    }
    const gh = (this.options.find ?? findGh)();
    if (!gh) {
      if (editorError) throw new Error(editorError);
      throw new Error("open VS Code with the ki-deck companion, or install the GitHub CLI (gh) and run gh auth login");
    }
    try {
      const limits = await this.fromGh(gh, account);
      this.source = "gh";
      return limits;
    } catch (err) {
      // Both failed: VS Code's reason first, as that is the way most Copilot users have.
      if (editorError) throw new Error(`${editorError}; ${err instanceof Error ? err.message : String(err)}`);
      throw err;
    }
  }

  private async fromGh(gh: string, account: string): Promise<AgentLimits> {
    const env: Record<string, string> = { ...runEnv(), GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1", NO_COLOR: "1" };
    if (account) {
      if (!GITHUB_LOGIN.test(account)) throw new Error(`usage.copilotAccount "${account.slice(0, 40)}" is not a GitHub login`);
      // gh's own token for that login, handed back to gh; never logged or kept.
      const token = await this.options.run(gh, ["auth", "token", "--hostname", "github.com", "--user", account], { env });
      if (!token.ok || !token.stdout.trim()) throw new Error(`gh has no login for ${account}: ${lastLine(token.stderr) || "run gh auth login"}`);
      env.GH_TOKEN = token.stdout.trim();
    }
    const result = await this.options.run(gh, ["api", "--hostname", "github.com", "/copilot_internal/user"], { env, timeoutMs: 15_000 });
    if (!result.ok) throw new Error(`gh api: ${lastLine(result.stderr) || "failed"}`);
    let body: unknown;
    try {
      body = JSON.parse(result.stdout);
    } catch {
      throw new Error("gh api: the answer is not JSON");
    }
    return parseCopilotUser(body);
  }
}
