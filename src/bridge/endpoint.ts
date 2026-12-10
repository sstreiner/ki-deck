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

import { createHash } from "node:crypto";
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
