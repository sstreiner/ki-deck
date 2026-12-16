// What `ki-deck debug-report` removes before the file goes to someone else (bin/ki-deck.mjs).

import { mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { companionTraceLines, copilotHookRecord, keepNewestFiles, parseTrace, redactConfig, redactReport, safeCompanionEntry, startTimes } from "../bin/ki-deck.mjs";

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
    expect(out).toContain("preToolUse: 2 run(s), 1 failed, min 60 ms, median 380 ms, max 700 ms");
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

  const hook = (id: string, hookType: string, start: string, end: string, success = true) => [
    { type: "hook.start", data: { hookInvocationId: id, hookType, input: { prompt: "secret" } }, timestamp: start },
    { type: "hook.end", data: { hookInvocationId: id, hookType, success, ...(success ? {} : { error: { message: "Hook command timed out after 5 seconds" } }) }, timestamp: end },
  ];

  // A colleague's Copilot chat on Windows 11 (0.15.1): Copilot's own times, and kd-hook's trace.
  it("lines each run up with kd-hook's trace line: the time before kd-hook ran, in it, and after", () => {
    const home = mkdtempSync(join(tmpdir(), "kd-copilot-"));
    const id = "0633ef34-de68-4190-b786-f58e9ca981b6";
    session(home, id, [
      ...hook("a", "sessionStart", "2026-12-15T16:39:52.627Z", "2026-12-15T16:39:53.216Z"),
      ...hook("b", "userPromptSubmitted", "2026-12-15T16:39:53.056Z", "2026-12-15T16:39:53.432Z"),
      ...hook("c", "userPromptTransformed", "2026-12-15T16:39:53.450Z", "2026-12-15T16:39:53.455Z"),
      ...hook("d", "agentStop", "2026-12-15T16:39:56.464Z", "2026-12-15T16:39:58.112Z"),
    ]);
    const trace = [
      `2026-12-15T16:39:53.185Z copilot ide observe SessionStart session=${id} tool=- harness=copilot-runtime(41736) -> bridge 204 137ms`,
      `2026-12-15T16:39:53.414Z copilot ide observe UserPromptSubmit session=${id} tool=- harness=copilot-runtime(41736) -> bridge 204 75ms`,
      `2026-12-15T16:39:58.021Z copilot ide observe Stop session=${id} tool=- harness=copilot-runtime(41736) -> bridge 204 279ms`,
      `2026-12-15T16:39:58.500Z copilot ide observe Stop session=another-session tool=- harness=copilot-runtime(41736) -> bridge 204 5ms`,
    ].join("\n");
    const out = copilotHookRecord(home, trace);
    expect(out).toMatch(/16:39:52\.627 sessionStart\s+ok\s+589 = before 421 \+ kd-hook 137 \+ after 31\n/);
    expect(out).toMatch(/16:39:53\.056 userPromptSubmitted\s+ok\s+376 = before 283 \+ kd-hook 75 \+ after 18\n/);
    expect(out).toMatch(/16:39:53\.450 userPromptTransformed\s+ok\s+5\s+not one of ki-deck's hooks\n/);
    expect(out).toMatch(/16:39:56\.464 agentStop\s+ok\s+1648 = before 1278 \+ kd-hook 279 \+ after 91\n/);
    expect(out).not.toContain("secret");
  });

  it("splits the time before kd-hook at the process's creation, and lists kd-hook's steps", () => {
    const home = mkdtempSync(join(tmpdir(), "kd-copilot-"));
    const id = "33333333-3333-4333-8333-333333333333";
    session(home, id, hook("a", "preToolUse", at(500), at(1010)));
    const trace = `${at(1000)} copilot ide pretool PreToolUse session=${id} tool=bash harness=copilot-runtime(41736) -> bridge 204 100ms launch=300ms stdin=1ms procs=20ms seen=0ms connect=30ms answer=49ms`;
    expect(copilotHookRecord(home, trace)).toMatch(
      /preToolUse\s+ok\s+510 = before 400 \(until created 100, launch 300\) \+ kd-hook 100 \(stdin 1, procs 20, seen 0, connect 30, answer 49\) \+ after 10\n/,
    );
  });

  it("says when Copilot stopped waiting before kd-hook ended, and when a run has no trace line", () => {
    const home = mkdtempSync(join(tmpdir(), "kd-copilot-"));
    const id = "e8279bf2-8b9a-4c57-a658-971380dc0d70";
    session(home, id, [
      ...hook("a", "sessionStart", "2026-12-15T16:37:56.000Z", "2026-12-15T16:38:01.271Z", false),
      ...hook("b", "agentStop", "2026-12-15T16:38:07.800Z", "2026-12-15T16:38:09.000Z"),
    ]);
    const trace = `2026-12-15T16:38:01.419Z copilot ide observe SessionStart session=${id} tool=- harness=copilot-runtime(41736) -> no answer within 1s 1250ms`;
    const out = copilotHookRecord(home, trace);
    expect(out).toMatch(/sessionStart\s+FAIL\s+5271 = before 4169 \+ kd-hook 1250; Copilot stopped waiting 148 before kd-hook ended\n/);
    expect(out).toMatch(/agentStop\s+ok\s+1200\s+no kd-hook trace line for it/);
  });
});

describe("companion traces in the report", () => {
  // Lines as companion 0.11.0 wrote them: every hub message, and each ask in full.
  const old = [
    { ts: "t0", event: "started", version: "0.11.0", pid: 23307, trusted: true },
    { ts: "t1", event: "endpoints", folders: ["/Users/me/shop"], endpoints: [{ windowId: 1, port: 5000, folders: ["/Users/me/shop"] }], picked: 1 },
    { ts: "t2", event: "initialized", windowId: 1, port: 5000, result: { agentInfo: { name: "secret-init" } } },
    { ts: "t3", event: "message", direction: "in", message: { method: "session/update", params: { content: { type: "text", text: "the secret plan" } } } },
    {
      ts: "t4",
      event: "ask",
      ask: { toolCallId: "c1", sessionId: "s1", consentRound: 1, title: "rm -rf secret", toolId: "run_command", capability: "shell", command: "rm -rf secret", paths: ["/secret.ts"], text: "secret", options: [{ optionId: "1", kind: "allow_once", name: "Allow" }] },
    },
    { ts: "t5", event: "answered", toolCallId: "c1", decision: { kind: "deny", reason: "secret reason", by: "deck" } },
    { ts: "t6", event: "resolved", resolved: { toolCallId: "c1", sessionId: "s1" } },
    { ts: "t7", event: "sessions", changed: [{ sessionId: "s1", status: "idle", title: "secret title" }] },
  ];

  it("keeps the companion's own events by IDs, kinds and statuses, and leaves out hub messages and what an ask would do", () => {
    const { lines, dropped } = companionTraceLines([...old.map((e) => JSON.stringify(e)), '{"ts":"cut', ""].join("\n"), 60);
    expect(dropped).toBe(2);
    expect(lines.map((l) => JSON.parse(l))).toEqual([
      { ts: "t0", event: "started", version: "0.11.0", pid: 23307, trusted: true },
      { ts: "t1", event: "endpoints", folders: ["/Users/me/shop"], endpoints: [{ windowId: 1, port: 5000, folders: ["/Users/me/shop"] }], picked: 1 },
      { ts: "t2", event: "initialized", windowId: 1, port: 5000 },
      { ts: "t4", event: "ask", toolCallId: "c1", sessionId: "s1", consentRound: 1, toolId: "run_command", capability: "shell", options: ["allow_once"] },
      { ts: "t5", event: "answered", toolCallId: "c1", decision: "deny" },
      { ts: "t6", event: "resolved", toolCallId: "c1", sessionId: "s1" },
      { ts: "t7", event: "sessions", changed: [{ sessionId: "s1", status: "idle" }] },
    ]);
    expect(lines.join("\n")).not.toContain("secret");
  });

  it("reads the flat lines of companion 0.11.1 the same way", () => {
    const now = { ts: "t4", event: "ask", toolCallId: "c1", sessionId: "s1", toolId: "run_command", options: ["allow_once", "reject_once"] };
    expect(safeCompanionEntry(now)).toEqual(now);
    expect(safeCompanionEntry({ ts: "t5", event: "answered", toolCallId: "c1", decision: "allow" })).toEqual({ ts: "t5", event: "answered", toolCallId: "c1", decision: "allow" });
    expect(safeCompanionEntry({ event: "something-new", text: "secret" })).toBeUndefined();
  });
});

describe("the report's housekeeping and measurements", () => {
  it("keeps the newest debug reports", () => {
    const dir = mkdtempSync(join(tmpdir(), "kd-reports-"));
    const names = ["ki-deck-debug-20261201-100000.txt", "ki-deck-debug-20261215-174239.txt", "ki-deck-debug-20261210-090000.txt", "kiro-report-2026-12-01.html"];
    for (const n of names) writeFileSync(join(dir, n), "x");
    keepNewestFiles(dir, /^ki-deck-debug-\d{8}-\d{6}\.txt$/, 2);
    expect(readdirSync(dir).sort()).toEqual(["ki-deck-debug-20261210-090000.txt", "ki-deck-debug-20261215-174239.txt", "kiro-report-2026-12-01.html"]);
  });

  it("names the first program start apart from the rest", () => {
    expect(startTimes([328.2, 61.4, 94.8, 70, 126.2])).toBe("first 328 ms, then min 61, median 83, max 126 ms (4 runs)");
    expect(startTimes([40])).toBe("40 ms");
    expect(startTimes([])).toBe("no run");
  });
});

describe("parseTrace", () => {
  it("reads kd-hook's time and steps, whatever the mode, the outcome or the harness's name", () => {
    const lines = parseTrace(
      [
        "2026-12-15T16:38:01.419Z copilot ide observe SessionStart session=e8 tool=- harness=copilot-runtime(41736) -> no answer within 1s 1250ms",
        "2026-12-16T13:26:45.692Z kiro ide pretool shell held PreToolUse session=k1 tool=execute_bash harness=Kiro Helper (Plugin)(23321) -> bridge 200 9000ms launch=12ms stdin=0ms procs=3ms seen=0ms connect=1ms answer=8990ms",
        "2026-12-16T13:26:45.692Z kiro cli observe Stop session=k2 tool=- harness=?(0) -> not reachable: dial unix /x/run/bridge.sock: connect: no such file or directory 2ms launch=8ms stdin=0ms procs=1ms seen=0ms connect=0ms",
        "an older line without a time",
        "",
      ].join("\r\n"),
    );
    expect(lines).toEqual([
      { end: Date.parse("2026-12-15T16:38:01.419Z"), agent: "copilot", event: "SessionStart", session: "e8", total: 1250, steps: [] },
      {
        end: Date.parse("2026-12-16T13:26:45.692Z"),
        agent: "kiro",
        event: "PreToolUse",
        session: "k1",
        total: 9000,
        launch: 12,
        steps: [
          ["stdin", 0],
          ["procs", 3],
          ["seen", 0],
          ["connect", 1],
          ["answer", 8990],
        ],
      },
      {
        end: Date.parse("2026-12-16T13:26:45.692Z"),
        agent: "kiro",
        event: "Stop",
        session: "k2",
        total: 2,
        launch: 8,
        steps: [
          ["stdin", 0],
          ["procs", 1],
          ["seen", 0],
          ["connect", 0],
        ],
      },
    ]);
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
