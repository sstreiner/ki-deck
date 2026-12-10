#!/usr/bin/env node
// @ts-check
// Builds kd-hook, the Go hook client (native/kd-hook), into hooks/bin/<goos>-<goarch>/.
//
//   node scripts/build-kd-hook.mjs                       this machine's build (npm run build)
//   node scripts/build-kd-hook.mjs --target darwin-arm64  one target (the installer names the
//                                                         machine's, also when Node runs under Rosetta)
//   node scripts/build-kd-hook.mjs --all                 every OS and architecture ki-deck ships (npm run package)
//
// Static (CGO_ENABLED=0), reproducible (-trimpath, no build ID or VCS stamp) and stamped with
// package.json's version. Needs Go (https://go.dev/dl/); go.mod pins the toolchain, which Go
// fetches and verifies by itself.

import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..");
const SOURCE = join(REPO, "native", "kd-hook");
export const OUT = join(REPO, "hooks", "bin");

/** Everything the package carries: [goos, goarch]. */
export const TARGETS = [
  ["darwin", "arm64"],
  ["darwin", "amd64"],
  ["windows", "amd64"],
  ["windows", "arm64"],
  ["linux", "amd64"],
  ["linux", "arm64"],
];

/** Go's names for a Node platform and architecture. @param {string} platform @param {string} arch */
export function goTarget(platform, arch) {
  return [platform === "win32" ? "windows" : platform, arch === "x64" ? "amd64" : arch];
}

/** @param {string} goos */
export function kdHookName(goos) {
  return goos === "windows" ? "kd-hook.exe" : "kd-hook";
}

/** Where the build for one target goes. @param {string} goos @param {string} goarch */
export function kdHookPath(goos, goarch, out = OUT) {
  return join(out, `${goos}-${goarch}`, kdHookName(goos));
}

/**
 * Builds one target and returns the file.
 * @param {{ goos: string, goarch: string, out?: string, tags?: string, version?: string }} target
 */
export function buildKdHook({ goos, goarch, out = kdHookPath(goos, goarch), tags, version }) {
  const pkg = JSON.parse(readFileSync(join(REPO, "package.json"), "utf8"));
  mkdirSync(dirname(out), { recursive: true });
  const args = ["build", "-trimpath", "-buildvcs=false", "-ldflags", `-s -w -buildid= -X main.version=${version ?? pkg.version}`, "-o", out];
  if (tags) args.push("-tags", tags);
  args.push(".");
  try {
    execFileSync("go", args, { cwd: SOURCE, stdio: ["ignore", "inherit", "inherit"], env: { ...process.env, CGO_ENABLED: "0", GOOS: goos, GOARCH: goarch } });
  } catch (error) {
    const code = /** @type {NodeJS.ErrnoException} */ (error).code;
    if (code === "ENOENT") throw new Error("Go is needed to build kd-hook: install it from https://go.dev/dl/");
    throw error;
  }
  return out;
}

if (process.argv[1] && resolve(process.argv[1]).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase()) {
  const named = process.argv[process.argv.indexOf("--target") + 1];
  const target = process.argv.includes("--target") ? TARGETS.find(([goos, goarch]) => `${goos}-${goarch}` === named) : undefined;
  if (process.argv.includes("--target") && !target) {
    console.error(`kd-hook: unknown target '${named ?? ""}' (one of ${TARGETS.map((t) => t.join("-")).join(", ")})`);
    process.exit(1);
  }
  const targets = process.argv.includes("--all") ? TARGETS : [target ?? goTarget(process.platform, process.arch)];
  try {
    for (const [goos, goarch] of targets) {
      const file = buildKdHook({ goos: /** @type {string} */ (goos), goarch: /** @type {string} */ (goarch) });
      console.log(relative(REPO, file));
    }
  } catch (error) {
    console.error(`kd-hook: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
