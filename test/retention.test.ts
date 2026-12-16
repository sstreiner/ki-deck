// What the bridge keeps of its own files (src/bridge/retention.ts): the activity log's last 366
// days, and the newest setup logs and activity reports.

import { mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Ledger } from "../src/bridge/ledger";
import { silentLogger } from "../src/bridge/logger";
import { ACTIVITY_REPORT, keepNewest, pruneLedger } from "../src/bridge/retention";
import type { Session } from "../src/bridge/sessions";

const folder = (files: string[]) => {
  const dir = mkdtempSync(join(tmpdir(), "sdk-retention-"));
  for (const f of files) writeFileSync(join(dir, f), "x\n");
  return dir;
};

describe("retention", () => {
  it("keeps the newest files of one kind and leaves every other file alone", async () => {
    const dir = folder(["kiro-report-2026-12-01.html", "kiro-report-2026-12-03.html", "kiro-report-2026-12-02.html", "kiro-report-2026-12-04.html", "ki-deck-debug-20261201-100000.txt", "notes.txt"]);
    expect(await keepNewest(dir, ACTIVITY_REPORT, 2)).toEqual(["kiro-report-2026-12-01.html", "kiro-report-2026-12-02.html"]);
    expect(readdirSync(dir).sort()).toEqual(["ki-deck-debug-20261201-100000.txt", "kiro-report-2026-12-03.html", "kiro-report-2026-12-04.html", "notes.txt"]);
    expect(await keepNewest(join(dir, "missing"), ACTIVITY_REPORT, 2)).toEqual([]);
  });

  it("keeps the activity log's 366 days that end today, as many as the report reads", async () => {
    // 15 Dec 2026: the report's 366 days start on 15 Dec 2025.
    const dir = folder(["events-2025-12-13.jsonl", "events-2025-12-14.jsonl", "events-2025-12-15.jsonl", "events-2026-06-01.jsonl", "events-2026-12-15.jsonl", "events-notes.jsonl"]);
    expect(await pruneLedger(dir, new Date(2026, 11, 15, 9, 0))).toEqual(["events-2025-12-13.jsonl", "events-2025-12-14.jsonl"]);
    expect(readdirSync(dir).sort()).toEqual(["events-2025-12-15.jsonl", "events-2026-06-01.jsonl", "events-2026-12-15.jsonl", "events-notes.jsonl"]);
  });

  it("removes the old days with the first line of a day, not with every line", async () => {
    const dir = folder([]);
    const data = join(dir, "data");
    mkdirSync(data);
    const s = { id: "s1", agent: "kiro", surface: "ide", workspace: "shop" } as Session;
    const ledger = new Ledger(data, silentLogger);
    await ledger.record("UserPromptSubmit", s, false, new Date(2026, 11, 15, 9, 0));
    writeFileSync(join(data, "events-2024-01-01.jsonl"), "old\n"); // appears during the day
    await ledger.record("Stop", s, false, new Date(2026, 11, 15, 9, 5));
    expect(readdirSync(data).sort()).toEqual(["events-2024-01-01.jsonl", "events-2026-12-15.jsonl"]);
    await ledger.record("UserPromptSubmit", s, false, new Date(2026, 11, 16, 8, 0)); // the next day
    expect(readdirSync(data).sort()).toEqual(["events-2026-12-15.jsonl", "events-2026-12-16.jsonl"]);
  });
});
