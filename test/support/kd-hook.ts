// Runs the test build of kd-hook (test/global-setup.ts) the way Kiro runs hooks.

import { spawn, type SpawnOptions } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inject } from "vitest";

export const KD_HOOK = inject("kdHook");

export interface HookResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

export interface HookOptions {
  /** Like Kiro: through `sh -c` (macOS, Linux) or `cmd.exe /d /s /c` (Windows). */
  viaShell?: boolean;
  /** Whose rules tell IDE from CLI (KD_HOOK_TEST_GOOS); default macOS's, as the tests were written. */
  originOS?: "darwin" | "windows" | "linux";
  /** Replaces the process table (KD_HOOK_TEST_PROCS): PID, or "*" for any other, to its parent, tty and executable. */
  procs?: Record<string, { ppid: number; tty?: string; exe: string }>;
  spawn?: SpawnOptions;
}

/** The environment a hook gets: only what the test sets, plus what Windows itself needs. */
export function hookEnv(home: string, env: Record<string, string> = {}, options: HookOptions = {}): Record<string, string> {
  const base: Record<string, string> = { PATH: process.env.PATH ?? "", HOME: home, KI_DECK_HOME: home, KD_HOOK_TEST_GOOS: options.originOS ?? "darwin" };
  if (process.platform === "win32") {
    base.SystemRoot = process.env.SystemRoot ?? "C:\\Windows";
    base.USERPROFILE = home;
  }
  if (options.procs) {
    const file = join(mkdtempSync(join(tmpdir(), "kd-procs-")), "procs.json");
    writeFileSync(file, JSON.stringify(options.procs));
    base.KD_HOOK_TEST_PROCS = file;
  }
  return { ...base, ...env };
}

/** Runs kd-hook with `args` and one event on stdin. */
export function runHook(home: string, args: string[], event: object, env: Record<string, string> = {}, options: HookOptions = {}): Promise<HookResult> {
  const spawnOptions: SpawnOptions = { ...options.spawn, env: hookEnv(home, env, options) };
  const child = options.viaShell ? spawn(`"${KD_HOOK}" ${args.join(" ")}`, { ...spawnOptions, shell: true }) : spawn(KD_HOOK, args, spawnOptions);
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (d) => (stdout += d));
    child.stderr?.on("data", (d) => (stderr += d));
    child.on("close", (code) => resolve({ code, stdout, stderr }));
    child.stdin?.end(JSON.stringify(event));
  });
}
