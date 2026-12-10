#!/usr/bin/env node
// @ts-check
// Builds the Windows installer dist/ki-deck-<version>-setup.exe from scripts/win/installer.nsi.
// Run by `make win`, on macOS, Linux or Windows: makensis compiles Windows installers on all
// three (macOS: brew install makensis; Linux: the nsis package; Windows: NSIS from
// nsis.sourceforge.io). Like the macOS package (scripts/pkg/build.mjs), it wraps the plugin
// package dist/net.streiner.ki-deck.streamDeckPlugin, so both downloads carry the same plugin.
//
//   node scripts/win/build.mjs [--plugin FILE] [--output FILE]
//
// MAKENSIS names the compiler when it is not on the PATH. The installer is not signed yet, so
// Windows SmartScreen warns when it is opened from a download.

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { unzip } from "../lib/zip.mjs";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const PLUGIN_UUID = "net.streiner.ki-deck";
const version = JSON.parse(readFileSync(join(REPO, "package.json"), "utf8")).version;

/** @param {string} message @returns {never} */
const fail = (message) => {
  console.error(`win: ${message}`);
  process.exit(1);
};

/** @param {string} name */
function option(name) {
  const i = process.argv.indexOf(name);
  if (i === -1) return undefined;
  const value = process.argv[i + 1];
  if (!value) fail(`${name} needs a value`);
  return resolve(value);
}
for (const arg of process.argv.slice(2)) {
  if (arg.startsWith("--") && !["--plugin", "--output"].includes(arg)) fail(`unknown option ${arg}`);
}
const plugin = option("--plugin") ?? join(REPO, "dist", `${PLUGIN_UUID}.streamDeckPlugin`);
const output = option("--output") ?? join(REPO, "dist", `ki-deck-${version}-setup.exe`);

/** The NSIS compiler: MAKENSIS, the PATH, or (Windows) NSIS's own folders. */
function makensis() {
  if (process.env.MAKENSIS) return process.env.MAKENSIS;
  const name = process.platform === "win32" ? "makensis.exe" : "makensis";
  const dirs = (process.env.PATH ?? "").split(delimiter).filter(Boolean);
  if (process.platform === "win32") {
    for (const root of [process.env["ProgramFiles(x86)"], process.env.ProgramFiles]) if (root) dirs.push(join(root, "NSIS"));
  }
  const found = dirs.map((d) => join(d, name)).find((p) => existsSync(p));
  if (!found) fail("makensis not found: brew install makensis (macOS), the nsis package (Linux), or NSIS from nsis.sourceforge.io (Windows); or set MAKENSIS");
  return found;
}

/** The plugin package unpacked into `root`; returns the plugin folder. @param {string} root */
function stagePlugin(root) {
  if (!existsSync(plugin)) fail(`missing ${relative(REPO, plugin)}: run make plugin (npm run package) first`);
  for (const [name, data] of unzip(readFileSync(plugin))) {
    const target = resolve(root, name);
    if (!target.startsWith(root + sep)) fail(`${relative(REPO, plugin)}: unexpected path ${name}`);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, data);
  }
  const folder = join(root, `${PLUGIN_UUID}.sdPlugin`);
  const packagedFile = join(folder, "setup", "PACKAGED");
  if (!existsSync(packagedFile)) fail(`${relative(REPO, plugin)} has no setup/PACKAGED: build it with npm run package`);
  const packaged = readFileSync(packagedFile, "utf8").trim();
  if (packaged !== version) fail(`${relative(REPO, plugin)} is ${packaged}, package.json says ${version}: run make plugin again`);
  if (!existsSync(join(folder, "setup", "hooks", "bin", "windows-amd64", "kd-hook.exe"))) fail(`${relative(REPO, plugin)} carries no Windows kd-hook`);
  return folder;
}

const compiler = makensis();
// makensis wants four numbers for the file's version resource; a pre-release suffix is left out.
const [major = "0", minor = "0", patch = "0"] = (/^(\d+)\.(\d+)\.(\d+)/.exec(version) ?? []).slice(1);
const stage = mkdtempSync(join(tmpdir(), "ki-deck-win-"));
try {
  const folder = stagePlugin(stage);
  mkdirSync(dirname(output), { recursive: true });
  rmSync(output, { force: true });
  execFileSync(
    compiler,
    [
      "-V2",
      "-WX", // a warning fails the build
      "-INPUTCHARSET",
      "UTF8",
      `-DVERSION=${version}`,
      `-DVI_VERSION=${major}.${minor}.${patch}.0`,
      `-DSTAGE=${folder}`,
      `-DOUTFILE=${output}`,
      join(REPO, "scripts", "win", "installer.nsi"),
    ],
    { stdio: ["ignore", "inherit", "inherit"] },
  );
} finally {
  rmSync(stage, { recursive: true, force: true });
}
if (!existsSync(output)) fail(`makensis did not write ${relative(REPO, output)}`);
console.log(`${relative(REPO, output)}  (${version}, ${(statSync(output).size / 1024).toFixed(0)} KB, unsigned)`);
