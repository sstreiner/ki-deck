// Builds a test build of kd-hook (native/kd-hook, `-tags kdtest`) once per test run, for the
// tests that run it against a real bridge (test/support/kd-hook.ts). Needs Go.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestProject } from "vitest/node";
import { buildKdHook, goTarget, kdHookName } from "../scripts/build-kd-hook.mjs";

declare module "vitest" {
  export interface ProvidedContext {
    kdHook: string;
  }
}

export default function setup(project: TestProject): () => void {
  const dir = mkdtempSync(join(tmpdir(), "kd-hook-test-"));
  const [goos, goarch] = goTarget(process.platform, process.arch);
  const file = buildKdHook({ goos: goos!, goarch: goarch!, out: join(dir, kdHookName(goos!)), tags: "kdtest", version: "test" });
  project.provide("kdHook", file);
  return () => rmSync(dir, { recursive: true, force: true });
}
