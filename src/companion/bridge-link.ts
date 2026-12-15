// Hands each permission ask Kiro shows to the plugin's bridge over its private Unix socket (a
// named pipe on Windows, where every answer must prove it comes from this user's bridge), and
// waits for the deck's decision. One held-open POST per ask, mirroring the gate's kd-hook flow:
// the bridge merges the ask into the same approval model, and the reply says how the deck
// answered. The request is aborted when Kiro resolves the ask (answered in its own dialog or
// elsewhere), in which case the companion leaves the dialog to Kiro and answers nothing.

import { request, type ClientRequest, type IncomingMessage, type RequestOptions } from "node:http";
import type { CompanionCommand, CompanionConfigResult, CompanionInfo, CompanionUsageResult, ConfigId } from "../bridge/companions";
import { needsProof, NOT_OUR_BRIDGE, provenConnection } from "../bridge/endpoint";
import { TTY } from "../bridge/paths";
import type { PermissionAsk } from "./ask";

export type { CompanionCommand };

export interface BridgeDecision {
  kind: "allow" | "deny" | "ask";
  /** For deny: the reason the agent sees. */
  reason?: string;
}

export interface BridgeLinkOptions {
  /** Talk only to a bridge that proves it is this user's; default on a named pipe. */
  requireProof?: boolean;
}

export { NOT_OUR_BRIDGE };

export class BridgeLink {
  private readonly inflight = new Map<string, AbortController>();
  private readonly requireProof: boolean;

  /** `keyFile`: the bridge's secret (src/bridge/endpoint.ts bridgeKeyFile), which proves it. */
  constructor(
    private readonly socketPath: string,
    private readonly keyFile: string,
    options: BridgeLinkOptions = {},
  ) {
    this.requireProof = options.requireProof ?? needsProof(socketPath);
  }

  /**
   * POSTs `body` to the bridge. When the proof is required, the connection proves whose bridge
   * it is before the body goes out (provenConnection), so another user's pipe neither reads nor
   * answers anything. `onFail` gets every other outcome (unreachable, aborted, not ours) and may
   * run more than once, so it must be idempotent.
   */
  private send(path: string, body: string, options: { signal?: AbortSignal; timeout?: number }, onAnswer: (res: IncomingMessage) => void, onFail: (reason: string) => void): ClientRequest {
    const proven: RequestOptions["createConnection"] = (_options, connected) => {
      provenConnection(this.socketPath, this.keyFile).then(
        (socket) => connected(null, socket),
        (error: Error) => connected(error, undefined as never),
      );
      return undefined;
    };
    const req = request({ socketPath: this.socketPath, path, method: "POST", headers: jsonHeaders(body), ...options, ...(this.requireProof ? { createConnection: proven } : {}) }, onAnswer);
    req.on("error", (error) => onFail(error.message));
    req.end(body);
    return req;
  }

  private static key(toolCallId: string, consentRound?: number): string {
    return `${toolCallId}:${consentRound ?? 0}`;
  }

  /**
   * Posts an ask and resolves with the deck's decision. Resolves undefined when the bridge is
   * unreachable or the ask was cancelled, so the caller leaves Kiro's own dialog to handle it.
   */
  ask(ask: PermissionAsk): Promise<BridgeDecision | undefined> {
    const key = BridgeLink.key(ask.toolCallId, ask.consentRound);
    this.inflight.get(key)?.abort(); // a new consent round for the same call supersedes the old
    const controller = new AbortController();
    this.inflight.set(key, controller);
    const body = JSON.stringify(ask);

    return new Promise<BridgeDecision | undefined>((resolve) => {
      let settled = false;
      const done = (value: BridgeDecision | undefined): void => {
        if (settled) return;
        settled = true;
        if (this.inflight.get(key) === controller) this.inflight.delete(key);
        resolve(value);
      };
      this.send(
        "/v1/companion/ask",
        body,
        { signal: controller.signal },
        (res) => {
          let data = "";
          res.setEncoding("utf8");
          res.on("data", (chunk) => (data += chunk));
          res.on("end", () => done(res.statusCode === 200 ? parseDecision(data) : undefined));
        },
        () => done(undefined), // unreachable bridge, an abort, or not this user's bridge
      );
    });
  }

  /** Kiro resolved the ask: stop waiting on the bridge for it. */
  cancel(toolCallId: string, consentRound?: number): void {
    if (consentRound !== undefined) {
      this.inflight.get(BridgeLink.key(toolCallId, consentRound))?.abort();
      return;
    }
    for (const [key, controller] of this.inflight) {
      if (key.startsWith(`${toolCallId}:`)) controller.abort();
    }
  }

  /** Aborts every pending post, e.g. when the hub connection drops. */
  close(): void {
    for (const controller of this.inflight.values()) controller.abort();
    this.inflight.clear();
  }

  /**
   * How full a chat's context window is. Resolves true when the bridge took it, false when it
   * does not know the chat yet or is unreachable.
   */
  context(pid: number, sessionId: string, percent: number): Promise<boolean> {
    return this.post("/v1/companion/context", { pid, sessionId, percent });
  }

  /** Returns a session setting result to the bridge process that requested it. */
  configResult(pid: number, requestId: string, result: CompanionConfigResult): Promise<boolean> {
    return this.post("/v1/companion/config-result", { pid, requestId, ...result });
  }

  /**
   * Returns the account's usage to the bridge that asked for it: Kiro's getUsage result, or in VS
   * Code the parts of Copilot's quota the deck shows.
   */
  usageResult(pid: number, requestId: string, result: CompanionUsageResult): Promise<boolean> {
    return this.post("/v1/companion/usage-result", { pid, requestId, ...result });
  }

  /**
   * Holds a stream open to the bridge, which writes a command per line for this window: show a
   * chat, show a terminal, or set one live session option. `onOpen` runs when the bridge accepted
   * it, `onClose` once when it ends. Returns a function that closes it.
   */
  commands(hello: CompanionHello, handlers: { onOpen(): void; onCommand(command: CompanionCommand): void; onClose(reason: string): void }): () => void {
    const body = JSON.stringify(hello);
    let closed = false;
    const close = (reason: string): void => {
      if (closed) return;
      closed = true;
      handlers.onClose(reason);
    };
    const req = this.send(
      "/v1/companion/connect",
      body,
      {},
      (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          return close(`bridge answered ${res.statusCode}`);
        }
        handlers.onOpen();
        let buffer = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => {
          buffer += chunk;
          for (let newline = buffer.indexOf("\n"); newline >= 0; newline = buffer.indexOf("\n")) {
            const command = parseCommand(buffer.slice(0, newline));
            buffer = buffer.slice(newline + 1);
            if (command) handlers.onCommand(command);
          }
        });
        res.on("end", () => close("bridge closed the stream"));
        res.on("error", () => close("stream error"));
      },
      close,
    );
    return () => {
      closed = true;
      req.destroy();
    };
  }

  private post(path: string, value: object): Promise<boolean> {
    return new Promise((resolve) => {
      const req = this.send(
        path,
        JSON.stringify(value),
        { timeout: 5000 },
        (res) => {
          res.resume();
          resolve(res.statusCode === 204);
        },
        () => resolve(false),
      );
      req.on("timeout", () => req.destroy());
    });
  }
}

/** Who holds a command stream: one companion, in one Kiro window with these workspace folders, or in a VS Code window. */
export type CompanionHello = CompanionInfo;

function jsonHeaders(body: string): Record<string, string | number> {
  return { "content-type": "application/json", "content-length": Buffer.byteLength(body) };
}


/** One line of the command stream. Unknown or malformed commands are skipped. */
export function parseCommand(line: string): CompanionCommand | undefined {
  try {
    const value = JSON.parse(line) as {
      kind?: unknown;
      requestId?: unknown;
      sessionId?: unknown;
      configId?: unknown;
      value?: unknown;
      tty?: unknown;
      pids?: unknown;
      ask?: unknown;
    };
    if (value.kind === "focus" && bounded(value.sessionId, 160)) return { kind: "focus", sessionId: value.sessionId };
    if (value.kind === "terminal") {
      const tty = typeof value.tty === "string" && TTY.test(value.tty) ? value.tty : "";
      const pids = Array.isArray(value.pids) ? value.pids.filter((p): p is number => Number.isInteger(p) && p > 1).slice(0, 8) : [];
      if (tty || pids.length) return { kind: "terminal", tty, ...(pids.length ? { pids } : {}) };
    }
    if (
      value.kind === "set_config" &&
      bounded(value.requestId, 80) &&
      bounded(value.sessionId, 160) &&
      isConfigId(value.configId) &&
      bounded(value.value, 256)
    ) {
      return { kind: "set_config", requestId: value.requestId, sessionId: value.sessionId, configId: value.configId, value: value.value };
    }
    if (value.kind === "usage" && bounded(value.requestId, 80)) return { kind: "usage", requestId: value.requestId };
    if (value.kind === "copilot-usage" && bounded(value.requestId, 80)) return { kind: "copilot-usage", requestId: value.requestId, ask: value.ask === true };
    // Claude Code's session IDs are UUIDs; nothing else goes into the link.
    if (value.kind === "claude-session" && typeof value.sessionId === "string" && /^[0-9A-Za-z-]{1,80}$/.test(value.sessionId)) {
      return { kind: "claude-session", sessionId: value.sessionId };
    }
  } catch {
    // a partial or foreign line
  }
  return undefined;
}

function isConfigId(value: unknown): value is ConfigId {
  return value === "model" || value === "effortLevel" || value === "autopilot";
}

function bounded(value: unknown, max: number): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= max;
}

function parseDecision(body: string): BridgeDecision | undefined {
  try {
    const parsed = JSON.parse(body) as { kind?: unknown; reason?: unknown };
    if (parsed.kind !== "allow" && parsed.kind !== "deny" && parsed.kind !== "ask") return undefined;
    return { kind: parsed.kind, ...(typeof parsed.reason === "string" ? { reason: parsed.reason } : {}) };
  } catch {
    return undefined;
  }
}
