// What `ki-deck debug-report` removes before the file goes to someone else (bin/ki-deck.mjs).

import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { copilotHookRecord, redactConfig, redactReport } from "../bin/ki-deck.mjs";

describe("copilotHookRecord", () => {
  const session = (home: string, id: string, events: object[]) => {
    mkdirSync(join(home, "session-state", id), { recursive: true });
    writeFileSync(join(home, "session-state", id, "events.jsonl"), events.map((e) => JSON.stringify(e)).join("\n") + "\n");
  };
  const at = (ms: number) => new Date(Date.UTC(2026, 11, 15, 9, 0, 0, ms)).toISOString();

  it("counts runs, failures and times per hook type, and never copies a hook's input or output", () => {
    const home = mkdtempSync(join(tmpdir(), "kd-copilot-"));
    session(home, "11111111-1111-4111-8111-111111111111", [
      { type: "session.start", data: { sessionId: "1" }, timestamp: at(0) },
      { type: "user.message", data: { content: "my secret plan" }, timestamp: at(10) },
      { type: "hook.start", data: { hookInvocationId: "a", hookType: "preToolUse", input: { prompt: "my secret plan", toolArgs: { command: "rm -rf x" } } }, timestamp: at(100) },
      { type: "hook.end", data: { hookInvocationId: "a", hookType: "preToolUse", success: true, output: { reason: "secret output" } }, timestamp: at(160) },
      { type: "hook.start", data: { hookInvocationId: "b", hookType: "preToolUse", input: {} }, timestamp: at(200) },
      { type: "hook.end", data: { hookInvocationId: "b", hookType: "preToolUse", success: false, error: { message: "Hook command timed out after 600 seconds" } }, timestamp: at(900) },
      { type: "session.warning", data: { message: "Invalid hook configuration in ki-deck.json" }, timestamp: at(950) },
    ]);
    const out = copilotHookRecord(home);
    expect(out).toContain("1 session(s)");
    expect(out).toContain("preToolUse: 2 run(s), 1 failed, median 700 ms, max 700 ms");
    expect(out).toContain("error: Hook command timed out after 600 seconds");
    expect(out).toContain("warning: Invalid hook configuration in ki-deck.json");
    expect(out).toContain("1 prompt(s)");
    expect(out).not.toMatch(/secret|rm -rf/);
  });

  it("says when a session with prompts ran no hook at all, and when there is no runtime session", () => {
    const home = mkdtempSync(join(tmpdir(), "kd-copilot-"));
    expect(copilotHookRecord(home)).toContain("missing");
    session(home, "22222222-2222-4222-8222-222222222222", [{ type: "user.message", data: { content: "hi" }, timestamp: at(0) }]);
    expect(copilotHookRecord(home)).toContain("no hook ran: ki-deck's hooks were not loaded for this session");
  });
});

describe("redactConfig", () => {
  it("keeps only the push provider and server", () => {
    const ntfy = JSON.parse(redactConfig(JSON.stringify({ gate: { timeoutSeconds: 590 }, notifications: { push: { provider: "ntfy", url: "https://ntfy.sh/my-secret-topic", token: "tk_abc" } } })));
    expect(ntfy.notifications.push).toEqual({ provider: "ntfy", host: "ntfy.sh", credentials: "<removed>" });
    expect(ntfy.gate).toEqual({ timeoutSeconds: 590 });
    const pushover = redactConfig(JSON.stringify({ notifications: { push: { provider: "pushover", token: "a".repeat(30), user: "u".repeat(30) } } }));
    expect(pushover).not.toContain("aaaa");
    expect(pushover).not.toContain("uuuu");
    expect(redactConfig(JSON.stringify({ notifications: { push: null } }))).toContain('"push": null');
    expect(redactConfig("{ not json")).toBe("(not valid JSON)");
  });
});

describe("redactReport", () => {
  it("writes the home folder as ~, in every spelling a log or a JSON file has it", () => {
    const home = process.platform === "win32" ? "C:\\Users\\Jane" : "/Users/jane";
    const text = [`${home}\\x`, `${home.replace(/\\/g, "/")}/y`, JSON.stringify({ path: `${home}\\z` })].join("\n");
    const out = redactReport(text, home);
    expect(out).not.toContain(process.platform === "win32" ? "Jane" : "jane");
    expect(out.split("\n")[0]).toBe("~\\x");
  });

  it("removes values of fields named like credentials, but not token counts", () => {
    const out = redactReport('"token": "tk_123", password=hunter2, "inputTokens": 5, apiKey: sk-1', "/nowhere");
    expect(out).toBe('"token": "<removed>", password=<removed>, "inputTokens": 5, apiKey: <removed>');
  });

  it("removes bearer tokens and anything shaped like a GitHub or Anthropic token, wherever it is", () => {
    const gh = `gho_${"a".repeat(36)}`;
    const out = redactReport(`Authorization: Bearer abcdef123456789 | x-token ${gh} | url ?key=sk-ant-api03-${"b".repeat(40)}`, "/nowhere");
    expect(out).not.toMatch(/abcdef123456789|aaaa|bbbb/);
  });
});
