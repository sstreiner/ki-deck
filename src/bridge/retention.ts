// What the bridge keeps of the files it writes, so ~/.ki-deck does not grow for years: the days
// of the activity log that the report can still read, and the newest few setup logs and
// activity reports. The others prune their own: the installer its logs and backups
// (scripts/install/core.mjs), `ki-deck debug-report` its reports, the companion its traces
// (src/companion/trace.ts); kd-hook's trace is bounded (hooks/kd-hook/trace.go).

import { readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { localDate } from "./today";

/** Days of the activity log kept, today included: as many as `ki-deck report --days 366` reads. */
export const LEDGER_DAYS = 366;
/** Logs of the packaged plugin's setup (logs/setup-<time>.log), as many as the installer keeps of its own. */
export const SETUP_LOGS_KEPT = 5;
/** Activity reports (reports/kiro-report-<date>.html, one per day). */
export const REPORTS_KEPT = 10;

export const SETUP_LOG = /^setup-\d{8}-\d{6}\.log$/;
export const ACTIVITY_REPORT = /^kiro-report-\d{4}-\d{2}-\d{2}\.html$/;
const LEDGER_DAY = /^events-(\d{4}-\d{2}-\d{2})\.jsonl$/;

/**
 * Removes the files in `dir` that match `pattern`, but the newest `keep`. Their names carry their
 * time, so they sort by it. Returns the names removed; a file that cannot go stays.
 */
export async function keepNewest(dir: string, pattern: RegExp, keep: number): Promise<string[]> {
  const names = (await readdir(dir).catch(() => [] as string[])).filter((n) => pattern.test(n)).sort();
  return remove(dir, names.slice(0, Math.max(0, names.length - keep)));
}

/** Removes the activity log's days before the `days` that end with `today` (local dates, as the files are named). */
export async function pruneLedger(dir: string, today: Date, days = LEDGER_DAYS): Promise<string[]> {
  const first = localDate(new Date(today.getFullYear(), today.getMonth(), today.getDate() - (days - 1)));
  const names = await readdir(dir).catch(() => [] as string[]);
  return remove(
    dir,
    names.filter((n) => {
      const date = LEDGER_DAY.exec(n)?.[1];
      return date !== undefined && date < first;
    }),
  );
}

async function remove(dir: string, names: string[]): Promise<string[]> {
  const removed: string[] = [];
  for (const name of names) {
    await rm(join(dir, name), { force: true }).then(
      () => removed.push(name),
      () => undefined,
    );
  }
  return removed;
}
