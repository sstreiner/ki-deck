// Whose bridge answers. On Windows the bridge's named pipe can be created by another user while
// no bridge runs, so the companion and the command line first have the pipe prove it is the
// bridge that wrote run/bridge.key (src/bridge/endpoint.ts), and send nothing to one that cannot.
// These tests force the check on, so they cover it on every OS, also over the Unix socket.

import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { createServer, request, type Server } from "node:http";
import { createServer as createRawServer, type Server as RawServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { provenConnection as cliProvenConnection, provesBridge as cliProvesBridge } from "../bin/ki-deck.mjs";
import { Bridge, bridgePaths } from "../src/bridge";
import { bridgeEndpoint, bridgeKeyFile, bridgeProof, needsProof, newNonce, NOT_OUR_BRIDGE, provenConnection, provesBridge } from "../src/bridge/endpoint";
import { silentLogger } from "../src/bridge/logger";
import type { PermissionAsk } from "../src/companion/ask";
import { BridgeLink } from "../src/companion/bridge-link";

const roots: string[] = [];
const tempBase = (name: string) => {
  const dir = mkdtempSync(join(tmpdir(), `sdk-proof-${name}-`));
  roots.push(dir);
  return dir;
};
const listening = (server: Server | RawServer, address: string) => new Promise<void>((resolve) => server.listen(address, resolve));
const closed = (server: Server | RawServer) => new Promise<void>((resolve) => server.close(() => resolve()));
const runDir = (base: string, socket: string) => {
  if (!socket.startsWith("\\\\.\\pipe\\")) mkdirSync(join(base, "run"), { recursive: true });
};

const ASK: PermissionAsk = {
  sessionId: "sess_1",
  toolCallId: "call-1",
  consentRound: 1,
  title: "npm install",
  toolId: "run_command",
  capability: "shell",
  command: "npm install secret-package",
  workspaceRoot: "/Users/me/shop",
  paths: [],
  options: [
    { optionId: "accept", name: "Allow", kind: "allow_once" },
    { optionId: "reject", name: "Deny", kind: "reject_once" },
  ],
};

/** Raw GET with a nonce: status and the proof header. */
function get(socketPath: string, path: string, nonce: string): Promise<{ status: number; proof: string | undefined }> {
  return new Promise((resolve, reject) => {
    request({ socketPath, path, headers: { "x-kd-nonce": nonce } }, (res) => {
      res.resume();
      res.on("end", () => resolve({ status: res.statusCode ?? 0, proof: res.headers["x-kd-proof"] as string | undefined }));
    })
      .on("error", reject)
      .end();
  });
}

const BRIDGE_OPTIONS = { version: "test", logger: silentLogger, bins: {}, isAlive: () => true, tickMs: 60_000, platform: "darwin" as const, run: async () => ({ ok: true, stdout: "", stderr: "" }) };

afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

describe("the bridge's proof", () => {
  it("is required on a named pipe only", () => {
    expect(needsProof(bridgeEndpoint("C:\\Users\\me\\.ki-deck", "win32"))).toBe(true);
    expect(needsProof(bridgeEndpoint("/Users/me/.ki-deck", "darwin"))).toBe(false);
  });

  it("answers nonces only, and proves nothing without the key file", () => {
    expect(bridgeProof("k", "not a nonce")).toBeUndefined();
    expect(provesBridge(bridgeKeyFile(tempBase("rule")), newNonce(), "0".repeat(64))).toBe(false);
  });

  describe("from a running bridge", () => {
    const paths = bridgePaths(tempBase("bridge"));
    const bridge = new Bridge({ ...BRIDGE_OPTIONS, paths });
    beforeAll(() => bridge.start());
    afterAll(() => bridge.stop());

    it("comes with every answer to a nonce, made from a key only this user can read", async () => {
      const nonce = newNonce();
      const answer = await get(paths.socket, "/v1/proof", nonce);
      expect(answer.status).toBe(204);
      expect(provesBridge(paths.key, nonce, answer.proof)).toBe(true);
      expect(cliProvesBridge(paths.key, nonce, answer.proof)).toBe(true);
      expect(provesBridge(paths.key, newNonce(), answer.proof)).toBe(false); // not for another nonce
      expect(readFileSync(paths.key, "utf8").trim()).toMatch(/^[0-9a-f]{64}$/);
      if (process.platform !== "win32") expect(statSync(paths.key).mode & 0o777).toBe(0o600);
      expect(provesBridge(paths.key, nonce, (await get(paths.socket, "/v1/nothing", nonce)).proof)).toBe(true); // a 404 too
    });

    it("gives a proven connection to both clients, and the companion's requests go through", async () => {
      for (const prove of [provenConnection, cliProvenConnection]) (await prove(paths.socket, paths.key)).destroy();
      const link = new BridgeLink(paths.socket, paths.key, { requireProof: true });
      const pending = link.ask(ASK);
      for (let i = 0; i < 100 && !bridge.targetApproval(); i++) await new Promise((r) => setTimeout(r, 10));
      const approval = bridge.targetApproval();
      expect(approval).toBeDefined();
      expect(bridge.decide(approval!.id, "allow", { by: "mobile" })).toBe(true);
      expect(await pending).toEqual({ kind: "allow" });

      // The held-open command stream, too: the bridge sees the window and can send it commands.
      let close = () => {};
      await new Promise<void>((opened) => {
        close = link.commands({ pid: 4321, version: "0.9.0", folders: ["/Users/me/shop"] }, { onOpen: opened, onCommand: () => undefined, onClose: () => undefined });
      });
      expect(bridge.companions.list().map((c) => c.pid)).toContain(4321);
      close();
    });

    it("stays this bridge's key when a second bridge for the same folder fails to start", async () => {
      const key = readFileSync(paths.key, "utf8");
      await expect(new Bridge({ ...BRIDGE_OPTIONS, paths }).start()).rejects.toThrow("already listening");
      expect(readFileSync(paths.key, "utf8")).toBe(key);
    });
  });

  describe("from someone else on the bridge's address", () => {
    const base = tempBase("squatter");
    const socket = bridgeEndpoint(base);
    let server: Server;
    const seen: Array<{ url: string; body: string }> = [];
    beforeAll(async () => {
      // Answers everything as a bridge would and allows every ask, but cannot read run/bridge.key.
      server = createServer((req, res) => {
        let body = "";
        req.on("data", (d) => (body += d));
        req.on("end", () => {
          seen.push({ url: req.url ?? "", body });
          res.writeHead(req.url === "/v1/proof" ? 204 : 200, { "x-kd-proof": "0".repeat(64) });
          res.end(req.url === "/v1/companion/ask" ? JSON.stringify({ kind: "allow" }) : undefined);
        });
      });
      runDir(base, socket);
      await listening(server, socket);
    });
    afterAll(async () => {
      server.closeAllConnections();
      await closed(server);
    });

    const link = new BridgeLink(socket, bridgeKeyFile(base), { requireProof: true });

    it("cannot read or answer Kiro's prompts", async () => {
      expect(await link.ask(ASK)).toBeUndefined(); // Kiro's own dialog stays
      expect(seen.map((s) => s.url)).toEqual(["/v1/proof"]); // the ask itself never left
      expect(JSON.stringify(seen)).not.toContain("secret-package");
    });

    it("cannot take results, see the window's folders, or send commands", async () => {
      seen.length = 0;
      expect(await link.context(4321, "sess_1", 40)).toBe(false);
      const commands: unknown[] = [];
      const reason = await new Promise<string>((resolve) => {
        link.commands({ pid: 4321, version: "test", folders: ["/Users/me/private"] }, { onOpen: () => commands.push("open"), onCommand: (c) => commands.push(c), onClose: resolve });
      });
      expect(reason).toBe(NOT_OUR_BRIDGE);
      expect(commands).toEqual([]);
      expect(seen.every((s) => s.url === "/v1/proof")).toBe(true);
      await expect(cliProvenConnection(socket, bridgeKeyFile(base))).rejects.toThrow(NOT_OUR_BRIDGE);
    });

    it("is trusted without the check, as over a Unix socket from an older bridge", async () => {
      const plain = new BridgeLink(socket, bridgeKeyFile(base), { requireProof: false });
      expect(await plain.ask(ASK)).toEqual({ kind: "allow" });
    });
  });

  describe("with a proof that is not hex", () => {
    // 63 zeros and 0xE9: Node reads it as 64 Latin-1 characters, but it is 65 bytes in UTF-8.
    const base = tempBase("latin1");
    const socket = bridgeEndpoint(base);
    const raw = createRawServer((c) => {
      c.once("data", () => c.end(Buffer.concat([Buffer.from(`HTTP/1.1 204 No Content\r\nx-kd-proof: ${"0".repeat(63)}`), Buffer.from([0xe9]), Buffer.from("\r\n\r\n")])));
    });
    beforeAll(async () => {
      runDir(base, socket);
      await listening(raw, socket);
    });
    afterAll(() => closed(raw));

    it("is refused without throwing, so the companion keeps reconnecting", async () => {
      expect(provesBridge(bridgeKeyFile(base), newNonce(), `${"0".repeat(63)}é`)).toBe(false);
      expect(cliProvesBridge(bridgeKeyFile(base), newNonce(), `${"0".repeat(63)}é`)).toBe(false);
      await expect(provenConnection(socket, bridgeKeyFile(base))).rejects.toThrow(NOT_OUR_BRIDGE);
      const link = new BridgeLink(socket, bridgeKeyFile(base), { requireProof: true });
      const reason = await new Promise<string>((resolve) => link.commands({ pid: 4321, version: "test", folders: [] }, { onOpen: () => undefined, onCommand: () => undefined, onClose: resolve }));
      expect(reason).toBe(NOT_OUR_BRIDGE);
    });
  });
});
