// The context ring of Claude Code's and Copilot's chats (src/bridge/transcript-context.ts): the
// share of the window the last model call used, read from the log each agent's hooks name.

import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Bridge, bridgePaths } from "../src/bridge";
import { silentLogger } from "../src/bridge/logger";
import { claudeContext, copilotContext, TranscriptContext } from "../src/bridge/transcript-context";
import { runHook } from "./support/kd-hook";

const jsonl = (...objects: object[]) => objects.map((o) => JSON.stringify(o)).join("\n") + "\n";

/** Claude Code's transcript lines, shortened (2.1.347, the VS Code panel). */
const claudeAssistant = (usage: object, extra: object = {}) => ({
  type: "assistant",
  isSidechain: false,
  message: { model: "claude-opus-5-5", role: "assistant", content: [{ type: "text", text: "…" }], usage },
  ...extra,
});
const CLAUDE_LOG = jsonl(
  { type: "user", message: { role: "user", content: "read the README" } },
  claudeAssistant({ input_tokens: 2, cache_creation_input_tokens: 1605, cache_read_input_tokens: 305_928, output_tokens: 939 }),
  { type: "user", message: { role: "user", content: [{ type: "tool_result", content: "x".repeat(2000) }] } },
  claudeAssistant({ input_tokens: 900_000, cache_read_input_tokens: 0, output_tokens: 5 }, { isSidechain: true }), // a subagent
  { type: "assistant", message: { model: "<synthetic>", role: "assistant", content: [], usage: { input_tokens: 0, output_tokens: 0 } } }, // a local command
);

/** Copilot's session log lines, shortened (copilot-agent 1.0.122, a VS Code chat). */
const copilotRecord = (inputTokens: number) => ({
  type: "session.usage_record",
  data: { usage: { model: "mai-code-2-flash", inputTokens, outputTokens: 7, cacheReadTokens: 9728, maxPromptTokens: 922_000 } },
});
const COPILOT_LOG = jsonl({ type: "session.start", data: { sessionId: "ae01" } }, copilotRecord(19_080), { type: "assistant.turn_end", data: { turnId: "0" } }, copilotRecord(46_100));

describe("the context ring of Claude Code and Copilot", () => {
  it("reads what Claude Code's last model call was sent, of the window its hooks name", () => {
    expect(claudeContext(CLAUDE_LOG, 1_000_000, true)).toBeCloseTo(30.75, 2); // 307 535 of 1M; the subagent and /usage do not count
    expect(claudeContext(CLAUDE_LOG, 0, true)).toBeUndefined();
    expect(claudeContext(jsonl({ type: "user", message: {} }), 200_000, true)).toBeUndefined();
  });

  it("reads Copilot's last prompt of its prompt budget", () => {
    expect(copilotContext(COPILOT_LOG, true)).toBeCloseTo(5, 1); // 46 100 of 922 000
    expect(copilotContext(jsonl({ type: "session.start" }), true)).toBeUndefined();
  });

  it("skips the line a tail cuts off at its start", () => {
    const cut = `"usage":{"input_tokens":5}}\n${JSON.stringify(claudeAssistant({ input_tokens: 100_000 }))}\n`;
    expect(claudeContext(cut, 200_000)).toBe(50);
    expect(claudeContext(`${JSON.stringify(claudeAssistant({ input_tokens: 100_000 }))}\n`, 200_000)).toBeUndefined(); // only a cut line
  });

  it("reads only logs in the agents' own folders, after a burst of events settles", async () => {
    const root = mkdtempSync(join(tmpdir(), "sdk-transcripts-"));
    const claudeDir = join(root, ".claude");
    const copilotDir = join(root, ".copilot");
    const claudeLog = join(claudeDir, "projects", "c--work", "s1.jsonl");
    mkdirSync(join(claudeDir, "projects", "c--work"), { recursive: true });
    writeFileSync(claudeLog, CLAUDE_LOG);
    mkdirSync(join(copilotDir, "session-state", "p1"), { recursive: true });
    writeFileSync(join(copilotDir, "session-state", "p1", "events.jsonl"), COPILOT_LOG);
    const outside = join(root, "secret.jsonl");
    writeFileSync(outside, CLAUDE_LOG);
    const reports: Array<[string, number]> = [];
    const t = new TranscriptContext({ claudeDir, copilotDir, settleMs: 10, report: (id, p) => void reports.push([id, Math.round(p)]) });
    try {
      const window = { context_window: { context_window_size: 1_000_000 } };
      t.observe("claude", "s1", "PostToolUse", { transcript_path: claudeLog, ...window });
      t.observe("claude", "s1", "PostToolUse", { transcript_path: claudeLog, ...window }); // one read for both
      t.observe("claude", "s2", "PostToolUse", { transcript_path: outside, ...window });
      t.observe("claude", "s3", "PostToolUse", { transcript_path: join(claudeDir, "projects", "..", "..", "secret.jsonl"), ...window });
      t.observe("copilot", "p1", "PostToolUse", {}); // Copilot's tool events name no log: its folder is the session's
      await new Promise((r) => setTimeout(r, 100));
      expect(reports.sort()).toEqual([
        ["p1", 5],
        ["s1", 31],
      ]);

      // The window size comes with tool events; a prompt alone reads nothing.
      reports.length = 0;
      appendFileSync(claudeLog, jsonl(claudeAssistant({ input_tokens: 500_000 })));
      t.observe("claude", "s1", "UserPromptSubmit", { transcript_path: claudeLog });
      await new Promise((r) => setTimeout(r, 50));
      expect(reports).toEqual([]);
      t.observe("claude", "s1", "Stop", { transcript_path: claudeLog });
      await new Promise((r) => setTimeout(r, 100));
      expect(reports).toEqual([["s1", 50]]);
    } finally {
      t.stop();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("the context ring on the bridge", () => {
  const home = mkdtempSync(join(tmpdir(), "sdk-context-"));
  const claudeDir = join(home, ".claude");
  const paths = bridgePaths(home);
  const bridge = new Bridge({
    version: "test",
    logger: silentLogger,
    paths,
    bins: {},
    isAlive: () => true,
    platform: "darwin",
    run: async () => ({ ok: true, stdout: "", stderr: "" }),
    claudeDir,
    copilotDir: join(home, ".copilot"),
    transcriptSettleMs: 0,
  });

  beforeAll(async () => {
    writeFileSync(paths.config, JSON.stringify({ notifications: { quietHours: "" } }));
    await bridge.start();
  });
  afterAll(async () => {
    await bridge.stop();
    rmSync(home, { recursive: true, force: true });
  });

  it("fills a Claude Code chat's ring from the transcript its hook event names", async () => {
    const log = join(claudeDir, "projects", "shop", "c-ctx.jsonl");
    mkdirSync(join(claudeDir, "projects", "shop"), { recursive: true });
    writeFileSync(log, CLAUDE_LOG);
    const event = {
      hook_event_name: "PostToolUse",
      session_id: "c-ctx",
      cwd: home,
      transcript_path: log,
      tool_name: "Read",
      tool_input: { file_path: join(home, "README.md") },
      context_window: { context_window_size: 1_000_000 },
    };
    expect((await runHook(home, ["observe", "--agent", "claude"], event)).code).toBe(0);
    for (let i = 0; i < 150 && bridge.registry.get("c-ctx")?.contextPercent === undefined; i++) await new Promise((r) => setTimeout(r, 20));
    expect(bridge.registry.get("c-ctx")?.contextPercent).toBe(30.8);
  });
});
