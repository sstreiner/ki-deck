// Sessions carry their agent (COPILOT.md section 9.1, point 1): kd-hook names it in X-KD-Agent,
// and without the header a session is Kiro's, as with every hook file written before Claude Code and Copilot support.

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Bridge, bridgePaths } from "../src/bridge";
import { silentLogger } from "../src/bridge/logger";
import { parseAgent } from "../src/bridge/sessions";
import { ledgerFile } from "../src/bridge/today";

const home = mkdtempSync(join(tmpdir(), "sdk-agents-"));
const paths = bridgePaths(home);
const bridge = new Bridge({
  version: "test",
  logger: silentLogger,
  paths,
  bins: {},
  isAlive: () => true,
  platform: "darwin",
  run: async () => ({ ok: true, stdout: "", stderr: "" }),
});

beforeAll(async () => {
  mkdirSync(join(home, "run"), { recursive: true, mode: 0o700 });
  // kd-hook's markers from before this start: Copilot called the hooks; the others are no agent's.
  for (const marker of ["seen-copilot-ide", "seen-cursor-ide", "seen-claude-deck", "seen-other"]) writeFileSync(join(home, "run", marker), "");
  writeFileSync(paths.config, JSON.stringify({ notifications: { quietHours: "" } }));
  await bridge.start();
});

afterAll(async () => {
  await bridge.stop();
  rmSync(home, { recursive: true, force: true });
});

/** One hook event as kd-hook posts it; `headers` adds or overrides X-KD-* headers. */
function postHook(event: object, headers: Record<string, string> = {}): Promise<{ status?: number; body: string }> {
  return new Promise((resolve, reject) => {
    request(
      {
        socketPath: paths.socket,
        path: "/v1/hook",
        method: "POST",
        headers: { "content-type": "application/json", "x-kd-mode": "observe", "x-kd-surface": "cli", ...headers },
      },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => (body += chunk));
        res.on("end", () => resolve({ status: res.statusCode, body }));
      },
    )
      .on("error", reject)
      .end(JSON.stringify(event));
  });
}

function getJson(path: string): Promise<unknown> {
  return new Promise((resolve, reject) => {
    request({ socketPath: paths.socket, path, method: "GET" }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => (body += chunk));
      res.on("end", () => resolve(JSON.parse(body)));
    })
      .on("error", reject)
      .end();
  });
}

/** Today's ledger lines for one session. */
function ledgerLines(session: string): Array<Record<string, unknown>> {
  let text = "";
  try {
    text = readFileSync(ledgerFile(paths.data, new Date()), "utf8");
  } catch {
    return [];
  }
  return text
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((line) => line.session === session);
}

const prompt = (session: string) => ({ hook_event_name: "UserPromptSubmit", session_id: session, cwd: "/Users/me/shop", prompt: "hi" });

describe("parseAgent", () => {
  it("knows the three agents and nothing else", () => {
    expect(["kiro", "claude", "copilot"].map(parseAgent)).toEqual(["kiro", "claude", "copilot"]);
    expect([undefined, "", "Claude", "cursor", 1].map(parseAgent)).toEqual([undefined, undefined, undefined, undefined, undefined]);
  });
});

describe("agents seen", () => {
  it("start with the agents whose kd-hook markers are there", async () => {
    expect(bridge.agentsSeen()).toEqual(["copilot"]);
    expect(await getJson("/v1/health")).toMatchObject({ agents: ["copilot"] });
  });
});

describe("sessions carry their agent", () => {
  it("takes the agent from X-KD-Agent and writes it to the ledger", async () => {
    const id = "6f0b6c8e-claude-1";
    expect((await postHook(prompt(id), { "x-kd-agent": "claude" })).status).toBe(204);
    expect(bridge.registry.get(id)?.agent).toBe("claude");
    await vi.waitFor(() => expect(ledgerLines(id)).toHaveLength(1));
    expect(ledgerLines(id)[0]).toMatchObject({ event: "UserPromptSubmit", agent: "claude" });
  });

  it("is Kiro without the header, and Kiro's ledger lines stay as they were", async () => {
    const id = "sess_kiro-1";
    await postHook(prompt(id));
    expect(bridge.registry.get(id)?.agent).toBe("kiro");
    await vi.waitFor(() => expect(ledgerLines(id)).toHaveLength(1));
    expect(ledgerLines(id)[0]).not.toHaveProperty("agent");
  });

  it("treats an agent this bridge does not know as Kiro", async () => {
    const id = "sess_unknown-agent";
    await postHook(prompt(id), { "x-kd-agent": "cursor" });
    expect(bridge.registry.get(id)?.agent).toBe("kiro");
  });

  it("keeps a session's first agent", async () => {
    const id = "6f0b6c8e-copilot-1";
    await postHook(prompt(id), { "x-kd-agent": "copilot" });
    await postHook({ hook_event_name: "Stop", session_id: id }, { "x-kd-agent": "claude" });
    expect(bridge.registry.get(id)).toMatchObject({ agent: "copilot", state: "done" });
  });

  it("lists the agent in /v1/sessions", async () => {
    const sessions = (await getJson("/v1/sessions")) as Array<{ id: string; agent: string }>;
    expect(sessions.find((s) => s.id === "6f0b6c8e-claude-1")?.agent).toBe("claude");
    expect(sessions.find((s) => s.id === "sess_kiro-1")?.agent).toBe("kiro");
  });

  it("carries the agent into a gated call's approval and its Decision line", async () => {
    const id = "6f0b6c8e-claude-2";
    await postHook(prompt(id), { "x-kd-agent": "claude" });
    const gated = postHook(
      { hook_event_name: "PreToolUse", session_id: id, cwd: "/Users/me/shop", tool_name: "Bash", tool_input: { command: "make deploy" } },
      { "x-kd-agent": "claude", "x-kd-mode": "gate", "x-kd-category": "shell" },
    );
    const approval = await vi.waitFor(() => {
      const a = bridge.approvals.forSession(id)[0];
      if (!a) throw new Error("no approval yet");
      return a;
    });
    expect(approval.agent).toBe("claude");
    expect(bridge.decide(approval.id, "allow", { by: "test" })).toBe(true);
    expect((await gated).status).toBe(200);
    await vi.waitFor(() => expect(ledgerLines(id).find((l) => l.event === "Decision")).toBeDefined());
    expect(ledgerLines(id).find((l) => l.event === "Decision")).toMatchObject({ agent: "claude", decision: "allow", by: "test" });
  });
});

describe("agents seen, with sessions", () => {
  it("add the agent of every session, and keep it after the session leaves", async () => {
    expect(bridge.agentsSeen()).toEqual(["kiro", "claude", "copilot"]);
    // Only marker-less agents here: a fresh home with one Claude session that then leaves.
    const other = mkdtempSync(join(tmpdir(), "sdk-agents-seen-"));
    const solo = new Bridge({ version: "test", logger: silentLogger, paths: bridgePaths(other), bins: {}, isAlive: () => true, platform: "darwin" });
    try {
      await solo.start();
      expect(solo.agentsSeen()).toEqual([]);
      const start = { hook_event_name: "SessionStart", session_id: "6f0b6c8e-solo", cwd: "/Users/me/shop" };
      solo.registry.ingest(start, { surface: "ide", agent: "claude", bundle: "", term: "", termSession: "", tmuxPane: "", tty: "" }, Date.now());
      expect(solo.agentsSeen()).toEqual(["claude"]);
      expect(solo.clear("6f0b6c8e-solo")).toBe("dismissed");
      expect(solo.registry.get("6f0b6c8e-solo")).toBeUndefined();
      expect(solo.agentsSeen()).toEqual(["claude"]);
    } finally {
      await solo.stop();
      rmSync(other, { recursive: true, force: true });
    }
  });
});
