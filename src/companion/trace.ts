// The companion's trace, run/companion-<extension host pid>.jsonl: one line per thing the
// companion did in a Kiro window, for `ki-deck doctor` (the version it started with, the
// window's folder) and `ki-deck debug-report`. Only its own events, named by IDs, kinds and
// statuses: never a hub message, a prompt, a command, a file a tool touches, or an ask's text
// (companions up to 0.11.0 wrote every hub message here, chats and diffs included).
//
// Bounded like kd-hook's trace: past TRACE_MAX the file moves to `.1` (one older generation).
// A window that starts removes the traces of windows that are closed.

import { appendFile, mkdir, readdir, rename, rm, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { PermissionAsk } from "./ask";

export const TRACE_MAX = 512 * 1024;

/** A trace file's name: run/companion-<pid>.jsonl, and `.1` for its older part. */
const TRACE_NAME = /^companion-(\d+)\.jsonl(?:\.1)?$/;

/** An ask as the trace keeps it: which call, which tool, which options; not what it would do. */
export function askEntry(ask: PermissionAsk): Record<string, unknown> {
  return {
    toolCallId: ask.toolCallId,
    sessionId: ask.sessionId,
    ...(ask.consentRound !== undefined ? { consentRound: ask.consentRound } : {}),
    ...(ask.toolId ? { toolId: ask.toolId } : {}),
    ...(ask.capability ? { capability: ask.capability } : {}),
    options: ask.options.map((o) => o.kind),
  };
}

/** Appends trace lines in order, and moves the file to `.1` once it would pass `max` bytes. */
export class TraceFile {
  private size?: number;
  private queue: Promise<void> = Promise.resolve();

  constructor(
    readonly path: string,
    private readonly max = TRACE_MAX,
  ) {}

  /** Best effort: a line that cannot be written is dropped. */
  append(entry: Record<string, unknown>): Promise<void> {
    const line = `${JSON.stringify({ ts: new Date().toISOString(), ...entry })}\n`;
    this.queue = this.queue.then(() => this.write(line)).catch(() => undefined);
    return this.queue;
  }

  private async write(line: string): Promise<void> {
    // Not recursive: after `ki-deck uninstall --purge` a window still running the companion
    // must not create ~/.ki-deck again.
    await mkdir(dirname(this.path), { mode: 0o700 }).catch((err: NodeJS.ErrnoException) => {
      if (err.code !== "EEXIST") throw err;
    });
    this.size ??= await stat(this.path).then(
      (s) => s.size,
      () => 0,
    );
    const bytes = Buffer.byteLength(line);
    if (this.size > 0 && this.size + bytes > this.max) {
      await rename(this.path, `${this.path}.1`);
      this.size = 0;
    }
    await appendFile(this.path, line, { mode: 0o600 });
    this.size += bytes;
  }
}

/**
 * Removes the traces of Kiro windows that are closed: every trace file in `dir` but this
 * window's (`own`) whose process is gone. Returns the names removed.
 */
export async function removeClosedWindowTraces(dir: string, own: string, isAlive: (pid: number) => boolean): Promise<string[]> {
  const names = await readdir(dir).catch(() => [] as string[]);
  const ownName = basename(own);
  const removed: string[] = [];
  for (const name of names) {
    const pid = Number(TRACE_NAME.exec(name)?.[1] ?? 0);
    if (pid <= 1 || name === ownName || name === `${ownName}.1` || isAlive(pid)) continue;
    await rm(join(dir, name), { force: true }).then(
      () => removed.push(name),
      () => undefined,
    );
  }
  return removed;
}

/** A process with this PID runs (as any user; PIDs are reused, so a trace may stay a while). */
export function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}
