// Comparing workspace paths from hooks, the companion and Kiro's files. A path is compared in
// the style it is written in, whatever OS the code runs on: POSIX paths exactly (Linux is
// case-sensitive), Windows paths ("c:\x", "C:/x", "\\server\share") without case and with
// either separator, the way Windows itself treats them.

import { createHash } from "node:crypto";
import { posix, win32 } from "node:path";

/**
 * A terminal's device name under /dev: "ttys002" (macOS), "pts/3" (Linux). The bridge sends it
 * to the companion, which finds Kiro's integrated terminal by it.
 */
export const TTY = /^(ttys?\d{1,4}|pts\/\d{1,4})$/;

/** A Windows path: a drive letter or a UNC prefix. */
export function isWindowsPath(p: string): boolean {
  return /^[A-Za-z]:([\\/]|$)/.test(p) || /^[\\/]{2}[^\\/]/.test(p);
}

/** An absolute path in either style. */
export function isAbsolutePath(p: string): boolean {
  return p.startsWith("/") || isWindowsPath(p);
}

/** The form two paths are compared in. */
export function pathKey(p: string): string {
  if (!isWindowsPath(p)) return p.length > 1 ? p.replace(/\/+$/, "") || "/" : p;
  const k = p.replace(/\//g, "\\").toLowerCase();
  return /^[a-z]:\\$/.test(k) ? k : k.replace(/\\+$/, "");
}

/** The last segment of a path, split in its own style ("C:\x\shop" is "shop" on a Mac too). */
export function pathBasename(p: string): string {
  return isWindowsPath(p) ? win32.basename(p) : posix.basename(p);
}

export function samePath(a: string, b: string): boolean {
  return pathKey(a) === pathKey(b);
}

/** `child` is `root` or inside it ("/a/bc" is not inside "/a/b"). */
export function isWithin(child: string, root: string): boolean {
  const c = pathKey(child);
  const r = pathKey(root);
  if (c === r) return true;
  const sep = isWindowsPath(root) ? "\\" : "/";
  return c.startsWith(r.endsWith(sep) ? r : r + sep);
}

/**
 * Kiro's folder name for a workspace under ~/.kiro/sessions and ~/.kiro/workspace-roots: the
 * first 16 hex digits of sha256 of the path. On macOS the path is the real path as it is
 * (verified live); on Windows Kiro writes it with "/" and in lowercase
 * ("c:/users/me/shop", verified on Kiro 1.7.2).
 */
export function kiroWorkspaceKey(path: string): string {
  const normalized = isWindowsPath(path) ? path.replace(/\\/g, "/").toLowerCase() : path;
  return createHash("sha256").update(normalized).digest("hex").slice(0, 16);
}

/**
 * The folder an agent's window has open (Claude Code's CLAUDE_PROJECT_DIR, Copilot's
 * COPILOT_PROJECT_DIR), or undefined when there is none: a VS Code window without a folder runs
 * Claude Code in the home folder and Copilot in ~/.copilot/chats/<id>. Opening either would make
 * VS Code open a new window instead of raising the session's.
 */
export function windowFolder(project: string | undefined, home: string): string | undefined {
  if (!project || !isAbsolutePath(project) || samePath(project, home)) return undefined;
  if (/[\\/]\.copilot[\\/]chats([\\/]|$)/.test(project)) return undefined;
  return project;
}
