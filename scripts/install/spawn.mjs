// @ts-check
// How the installer starts a command. Windows runs `.cmd` files (npm.cmd, kiro.cmd) only
// through cmd.exe, and Node refuses to start them without a shell. The quoting is
// cross-spawn's (MIT), which Kiro itself uses: each argument is quoted for the program, then
// cmd's own characters are escaped with ^, twice, because a .cmd file hands %* to cmd once more.

import { normalize } from "node:path";
import { which } from "./core.mjs";

const CMD_META = /([()\][%!^"`<>&|;, *?])/g;

/** @param {string} arg */
export function cmdArgument(arg) {
  const quoted = `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, "$1$1")}"`;
  return quoted.replace(CMD_META, "^$1").replace(CMD_META, "^$1");
}

/**
 * The program to spawn for `cmd`: on Windows, a .cmd or .bat goes through cmd.exe with
 * verbatim arguments; everything else runs as it is.
 * @param {string} cmd
 * @param {string[]} args
 * @param {NodeJS.Platform} [platform]
 * @returns {{ file: string, args: string[], verbatim: boolean }}
 */
export function spawnTarget(cmd, args, platform = process.platform) {
  if (platform !== "win32") return { file: cmd, args, verbatim: false };
  const resolved = /[\\/]/.test(cmd) ? cmd : (which(cmd, process.env.PATH) ?? cmd);
  if (!/\.(cmd|bat)$/i.test(resolved)) return { file: resolved, args, verbatim: false };
  const line = [normalize(resolved).replace(CMD_META, "^$1"), ...args.map(cmdArgument)].join(" ");
  return { file: process.env.ComSpec || "cmd.exe", args: ["/d", "/s", "/c", `"${line}"`], verbatim: true };
}
