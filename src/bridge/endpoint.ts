// Where the bridge listens, for the ki-deck folder `base`. The same rule is in
// native/kd-hook/endpoint.go and scripts/install/core.mjs; test/endpoint.test.ts keeps all
// three in step.
//
//   POSIX (macOS, Linux): <base>/run/bridge.sock, a Unix domain socket, 0600 in a 0700 folder
//   Windows:              \\.\pipe\ki-deck-<first 16 hex of sha256(lowercase absolute base)>
//
// Node's net and http treat both the same way (`listen(path)`, `request({ socketPath })`), so
// only this address differs. The pipe name comes from the folder: it is per user (the folder
// is in the profile), tests with their own KI_DECK_HOME get their own pipe, and no file has to
// be read to find it.

import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { connect, type Socket } from "node:net";
import { join, win32 } from "node:path";

const PIPE_PREFIX = "\\\\.\\pipe\\";

export function bridgeEndpoint(base: string, platform: NodeJS.Platform = process.platform): string {
  if (platform !== "win32") return join(base, "run", "bridge.sock");
  const key = createHash("sha256").update(win32.resolve(base).toLowerCase()).digest("hex").slice(0, 16);
  return `${PIPE_PREFIX}ki-deck-${key}`;
}

/** A Windows named pipe, which has no file to create, chmod or remove. */
export function isPipe(endpoint: string): boolean {
  return endpoint.startsWith(PIPE_PREFIX);
}

// ---- Proving the bridge is this user's -------------------------------------------------------
//
// Named pipes are machine-wide and the name above is predictable, so while no bridge runs,
// another user could create the pipe, read what the companion sends (Kiro's permission prompts,
// workspace folders) and answer it (the companion approves Kiro's prompts). The bridge therefore
// writes a new secret at every start into run/, which only this user can read, and answers a
// client's nonce with an HMAC of it. On a pipe the companion and the command line ask for that
// proof first, on the connection they then send on (provenConnection). kd-hook checks the pipe
// server's account instead (native/kd-hook/dial_windows.go). bin/ki-deck.mjs, which stands
// alone, has its own copy of the client side.

export const NONCE_HEADER = "x-kd-nonce";
export const PROOF_HEADER = "x-kd-proof";
const NONCE = /^[0-9a-f]{32}$/;

/** The bridge's secret for this start. */
export function bridgeKeyFile(base: string): string {
  return join(base, "run", "bridge.key");
}

export function newBridgeKey(): string {
  return randomBytes(32).toString("hex");
}

export function newNonce(): string {
  return randomBytes(16).toString("hex");
}

/** What the bridge answers to `nonce`; undefined for anything that is not a nonce. */
export function bridgeProof(key: string, nonce: string): string | undefined {
  return NONCE.test(nonce) ? createHmac("sha256", key).update(nonce).digest("hex") : undefined;
}

/**
 * Whether a client must check the proof: on a named pipe. A Unix socket is 0600 in a 0700
 * folder, so only this user can have created it, and bridges from before the key keep working.
 */
export function needsProof(endpoint: string): boolean {
  return isPipe(endpoint);
}

/** Whether the answer to `nonce` came from the bridge that wrote `keyFile`. */
export function provesBridge(keyFile: string, nonce: string, proof: string | string[] | undefined): boolean {
  let key: string;
  try {
    key = readFileSync(keyFile, "utf8").trim();
  } catch {
    return false;
  }
  const expected = bridgeProof(key, nonce);
  // Only hex reaches the comparison: header values arrive as Latin-1, so "é" would be one
  // character but two bytes, and timingSafeEqual throws on buffers of different lengths.
  const given = typeof proof === "string" && PROOF.test(proof) ? proof : "";
  return expected !== undefined && given !== "" && timingSafeEqual(Buffer.from(given), Buffer.from(expected));
}

const PROOF = /^[0-9a-f]{64}$/;

/** Why a client sends nothing: the pipe did not prove it is this user's bridge. */
export const NOT_OUR_BRIDGE = "the pipe did not prove it is this user's bridge";

/**
 * Connects to the bridge and has it prove itself before anything is sent that another user must
 * not read: a bodiless `GET /v1/proof` with a nonce, on the connection the caller then uses for
 * its own request (`http.request({ createConnection })`). Rejects with NOT_OUR_BRIDGE, or the
 * connection's error.
 */
export function provenConnection(endpoint: string, keyFile: string, timeoutMs = 5000): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const nonce = newNonce();
    const socket = connect(endpoint);
    let head = Buffer.alloc(0);
    const fail = (error: Error): void => {
      clearTimeout(timer);
      socket.destroy();
      reject(error);
    };
    const timer = setTimeout(() => fail(new Error("the bridge did not answer in time")), timeoutMs);
    const onData = (chunk: Buffer): void => {
      head = Buffer.concat([head, chunk]);
      const end = head.indexOf("\r\n\r\n");
      if (end < 0) {
        if (head.length > 16 * 1024) fail(new Error(NOT_OUR_BRIDGE));
        return;
      }
      clearTimeout(timer);
      socket.off("data", onData);
      socket.off("error", fail);
      const [status, ...headers] = head.subarray(0, end).toString("latin1").split("\r\n");
      const proof = headers.find((h) => h.toLowerCase().startsWith(`${PROOF_HEADER}:`))?.slice(PROOF_HEADER.length + 1).trim();
      // A 204 has no body, so nothing may follow it before the caller's own request.
      if (!/^HTTP\/1\.1 204 /.test(status ?? "") || head.length !== end + 4 || !provesBridge(keyFile, nonce, proof)) {
        fail(new Error(NOT_OUR_BRIDGE));
        return;
      }
      resolve(socket);
    };
    socket.on("data", onData);
    socket.once("error", fail);
    socket.write(`GET /v1/proof HTTP/1.1\r\nHost: localhost\r\n${NONCE_HEADER}: ${nonce}\r\n\r\n`);
  });
}
