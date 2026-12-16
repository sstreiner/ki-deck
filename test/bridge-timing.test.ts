// What the bridge logs when hooks wait on it (src/bridge/loop-stalls.ts, src/bridge/server.ts).

import { mkdtempSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Logger } from "../src/bridge/logger";
import { LoopStalls, SLEPT_MS, STALL_MS } from "../src/bridge/loop-stalls";
import { listen, SLOW_ANSWER_MS, type Handlers, type HookRequest } from "../src/bridge/server";

function recordingLogger(): Logger & { warnings: string[] } {
  const warnings: string[] = [];
  return { debug: () => undefined, info: () => undefined, warn: (m) => void warnings.push(m), error: () => undefined, warnings };
}

describe("event loop stalls", () => {
  it("logs a stall from 250 ms on, and keeps the newest ten with their time", () => {
    const log = recordingLogger();
    const delays = [12, STALL_MS - 1, 812, ...Array.from({ length: 11 }, (_x, i) => 300 + i)];
    let clock = Date.UTC(2026, 11, 15, 16, 38, 1);
    const stalls = new LoopStalls(log, () => clock, () => delays.shift() ?? 0);
    for (let i = 0; i < 14; i++, clock += 1000) stalls.check();
    expect(log.warnings[0]).toBe("event loop blocked for at least 812 ms: hooks and keys waited meanwhile");
    expect(log.warnings).toHaveLength(12);
    expect(stalls.recent).toHaveLength(10);
    expect(stalls.recent.at(-1)).toEqual({ at: "2026-12-15T16:38:14.000Z", ms: 310 });
  });

  it("takes a gap of half a minute or more for the system sleeping, not for a stall", () => {
    const log = recordingLogger();
    const infos: string[] = [];
    log.info = (m) => void infos.push(m);
    const delays = [976_085, SLEPT_MS - 1];
    const stalls = new LoopStalls(log, () => 0, () => delays.shift() ?? 0);
    stalls.check();
    stalls.check();
    expect(infos).toEqual(["the system slept (or the plugin was suspended) for about 16 min"]);
    expect(stalls.recent.map((s) => s.ms)).toEqual([SLEPT_MS - 1]);
  });
});

describe("slow answers to hooks", () => {
  const post = (socketPath: string, headers: Record<string, string>, body: object) =>
    new Promise<number>((resolve, reject) => {
      const req = request({ socketPath, path: "/v1/hook", method: "POST", headers }, (res) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode ?? 0));
      });
      req.on("error", reject);
      req.end(JSON.stringify(body));
    });

  it("logs a report the bridge answered late, but not a call held for the deck", async () => {
    const base = mkdtempSync(join(tmpdir(), "sdk-timing-"));
    const log = recordingLogger();
    const handlers = {
      hook: async (r: HookRequest) => {
        await new Promise((done) => setTimeout(done, SLOW_ANSWER_MS + 50));
        return { status: r.category ? 200 : 204 };
      },
    } as unknown as Handlers;
    const socket = join(base, "run", "bridge.sock");
    const server = await listen(socket, handlers, log, join(base, "run", "bridge.key"));
    try {
      expect(await post(socket, { "X-KD-Mode": "observe", "X-KD-Agent": "copilot" }, { hook_event_name: "SessionStart", session_id: "s1" })).toBe(204);
      expect(await post(socket, { "X-KD-Mode": "pretool", "X-KD-Category": "shell" }, { hook_event_name: "PreToolUse", session_id: "s1" })).toBe(200);
    } finally {
      await server.close();
    }
    expect(log.warnings).toHaveLength(1);
    expect(log.warnings[0]).toMatch(/^slow answer to SessionStart \(copilot\): \d+ ms, \d+ ms of it reading the event$/);
  });
});
