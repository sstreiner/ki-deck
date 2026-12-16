// The companion's trace (src/companion/trace.ts): no Kiro content, bounded, and the traces of
// closed windows go when a window starts.

import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { PermissionAsk } from "../src/companion/ask";
import { askEntry, removeClosedWindowTraces, TraceFile } from "../src/companion/trace";

const ask: PermissionAsk = {
  sessionId: "s1",
  toolCallId: "toolu_1",
  consentRound: 2,
  title: "rm -rf secret-folder",
  toolId: "run_command",
  capability: "shell",
  resource: "rm -rf secret-folder",
  command: "rm -rf secret-folder",
  workspaceRoot: "/Users/me/secret-project",
  paths: ["/Users/me/secret-project/a.ts"],
  text: "the secret plan",
  options: [
    { optionId: "1", kind: "allow_once", name: "Allow" },
    { optionId: "2", kind: "reject_once", name: "Deny" },
  ],
};

describe("the companion's trace", () => {
  it("keeps of an ask which call, tool and options it was, never what it would do", () => {
    const entry = askEntry(ask);
    expect(entry).toEqual({ toolCallId: "toolu_1", sessionId: "s1", consentRound: 2, toolId: "run_command", capability: "shell", options: ["allow_once", "reject_once"] });
    expect(JSON.stringify(entry)).not.toContain("secret");
  });

  it("writes lines in order and moves the file to .1 before it passes its size", async () => {
    const dir = join(mkdtempSync(join(tmpdir(), "kd-trace-")), "run");
    mkdirSync(dir);
    const file = new TraceFile(join(dir, "companion-4242.jsonl"), 300);
    await Promise.all(Array.from({ length: 10 }, (_x, i) => file.append({ event: "sessions", n: i })));
    const current = readFileSync(file.path, "utf8").trim().split("\n");
    const older = readFileSync(`${file.path}.1`, "utf8").trim().split("\n");
    // The newest lines, in order, across the two files; older generations are gone.
    const ns: number[] = [...older, ...current].map((l) => JSON.parse(l).n);
    expect(ns.at(-1)).toBe(9);
    expect(ns.every((n, i) => i === 0 || n === ns[i - 1]! + 1)).toBe(true);
    expect(statSync(file.path).size).toBeLessThanOrEqual(300);
    expect(statSync(`${file.path}.1`).size).toBeLessThanOrEqual(300);
    expect(readdirSync(dir).sort()).toEqual(["companion-4242.jsonl", "companion-4242.jsonl.1"]);
  });

  it("does not create the ki-deck folder again once it was removed", async () => {
    const base = join(mkdtempSync(join(tmpdir(), "kd-trace-")), ".ki-deck");
    await new TraceFile(join(base, "run", "companion-1.jsonl")).append({ event: "started" });
    expect(existsSync(base)).toBe(false);
  });

  it("removes the traces of closed windows, and keeps its own and those of open ones", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kd-trace-"));
    for (const name of ["companion-100.jsonl", "companion-100.jsonl.1", "companion-200.jsonl", "companion-300.jsonl", "companion-300.jsonl.1", "kd-hook.log", "seen-ide"]) {
      writeFileSync(join(dir, name), "x");
    }
    const removed = await removeClosedWindowTraces(dir, join(dir, "companion-300.jsonl"), (pid) => pid === 200);
    expect(removed.sort()).toEqual(["companion-100.jsonl", "companion-100.jsonl.1"]);
    expect(readdirSync(dir).sort()).toEqual(["companion-200.jsonl", "companion-300.jsonl", "companion-300.jsonl.1", "kd-hook.log", "seen-ide"]);
  });
});
