// The Windows release: the profile swap `ki-deck profiles --replace [--offline]` does (bin/ki-deck.mjs,
// which the Windows installer runs while Stream Deck is quit), and the installer build
// (scripts/win/build.mjs with scripts/win/installer.nsi). The build runs only where makensis is
// installed (macOS: brew install makensis), since it compiles a real installer.

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { applyProfiles, planProfiles } from "../bin/ki-deck.mjs";
import { zip } from "../scripts/lib/zip.mjs";

const REPO = fileURLToPath(new URL("..", import.meta.url));
const VERSION = JSON.parse(readFileSync(join(REPO, "package.json"), "utf8")).version as string;
const root = mkdtempSync(join(tmpdir(), "sdk-win-installer-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const write = (file: string, text: string) => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
};

describe("profiles --replace", () => {
  /** Stream Deck's ProfilesV3 with one Kiro profile (one old page), and the plugin's current layout. */
  function fixture(name: string) {
    const dir = join(root, name);
    const profiles = join(dir, "ProfilesV3");
    const device = { Model: "20GBL9901", UUID: "@(1)[4057/165/A1B2C3]" };
    const installed = join(profiles, "AAAA.sdProfile");
    write(
      join(installed, "manifest.json"),
      JSON.stringify({ Device: device, InstalledByPluginUUID: "net.streiner.ki-deck", Name: "Kiro", Pages: { Current: "old-page", Default: "old-page", Pages: ["old-page"] }, PreconfiguredName: "profiles/kiro-stream-deck", Version: "3.0" }),
    );
    write(join(installed, "Profiles", "OLD-PAGE", "manifest.json"), JSON.stringify({ Controllers: [{ Actions: { "0,0": { ActionID: "a" } } }] }));
    // A layout the plugin no longer ships, and a profile of the user's own.
    write(join(profiles, "BBBB.sdProfile", "manifest.json"), JSON.stringify({ InstalledByPluginUUID: "net.streiner.ki-deck", Name: "Old", PreconfiguredName: "profiles/kiro-gone" }));
    write(join(profiles, "CCCC.sdProfile", "manifest.json"), JSON.stringify({ Device: device, Name: "Default Profile", Pages: { Current: "x", Pages: ["x"] } }));
    const plugin = join(dir, "net.streiner.ki-deck.sdPlugin");
    mkdirSync(join(plugin, "profiles"), { recursive: true });
    writeFileSync(
      join(plugin, "profiles", "kiro-stream-deck.streamDeckProfile"),
      zip([
        { name: "NEW.sdProfile/manifest.json", data: JSON.stringify({ Device: { Model: "20GBA9901", UUID: "" }, Name: "Kiro", Pages: { Current: "new-page", Default: "new-page", Pages: ["new-page"] }, Version: "3.0" }) },
        { name: "NEW.sdProfile/Profiles/NEW-PAGE/manifest.json", data: JSON.stringify({ Controllers: [{ Actions: { "0,0": { ActionID: "a" }, "1,0": { ActionID: "b" } } }] }) },
      ]),
    );
    const work = join(dir, "work");
    mkdirSync(work);
    return { dir, profiles, plugin, installed, device, work };
  }

  it("plans each Kiro profile with the layout it came from, and skips layouts that are gone", () => {
    const f = fixture("plan");
    const plan = planProfiles(f.profiles, f.plugin, f.work);
    expect(plan.map((e) => [e.name, e.skip ? "skip" : `${e.before} -> ${e.after}`]).sort()).toEqual([
      ["Kiro", "1 -> 2"],
      ["Old", "skip"],
    ]);
    expect(plan.find((e) => e.name === "Old")?.skip).toContain("profiles/kiro-gone");
  });

  it("swaps in the layout's pages, keeps the device, name and plugin link, and backs up the old profile", () => {
    const f = fixture("apply");
    const untouched = readFileSync(join(f.profiles, "CCCC.sdProfile", "manifest.json"), "utf8");
    const backup = join(f.dir, "backups", "profiles-test");
    applyProfiles(planProfiles(f.profiles, f.plugin, f.work).filter((e) => !e.skip), backup, f.work);

    const manifest = JSON.parse(readFileSync(join(f.installed, "manifest.json"), "utf8"));
    expect(manifest).toMatchObject({ Device: f.device, Name: "Kiro", InstalledByPluginUUID: "net.streiner.ki-deck", PreconfiguredName: "profiles/kiro-stream-deck" });
    expect(manifest.Pages).toEqual({ Current: "new-page", Default: "new-page", Pages: ["new-page"] });
    expect(readdirSync(join(f.installed, "Profiles"))).toEqual(["NEW-PAGE"]);
    expect(existsSync(join(backup, "AAAA.sdProfile", "Profiles", "OLD-PAGE", "manifest.json"))).toBe(true);
    expect(readFileSync(join(f.profiles, "CCCC.sdProfile", "manifest.json"), "utf8")).toBe(untouched);
  });
});

/** makensis as scripts/win/build.mjs finds it, or undefined. */
function findMakensis(): string | undefined {
  if (process.env.MAKENSIS) return process.env.MAKENSIS;
  const name = process.platform === "win32" ? "makensis.exe" : "makensis";
  const dirs = (process.env.PATH ?? "").split(delimiter).filter(Boolean);
  if (process.platform === "win32") for (const r of [process.env["ProgramFiles(x86)"], process.env.ProgramFiles]) if (r) dirs.push(join(r, "NSIS"));
  return dirs.map((d) => join(d, name)).find((p) => existsSync(p));
}
const makensis = findMakensis();

describe.runIf(makensis !== undefined)("Windows installer build", () => {
  /** A plugin package with what build.mjs checks for: setup/PACKAGED and the Windows kd-hook. */
  function pluginPackage(version: string, withWindowsHook = true) {
    const file = join(root, `plugin-${version}-${withWindowsHook}.streamDeckPlugin`);
    const plugin = "net.streiner.ki-deck.sdPlugin";
    writeFileSync(
      file,
      zip([
        { name: `${plugin}/manifest.json`, data: "{}" },
        { name: `${plugin}/setup/PACKAGED`, data: `${version}\n` },
        { name: `${plugin}/setup/bin/ki-deck.cmd`, data: "@echo off\r\n" },
        ...(withWindowsHook ? [{ name: `${plugin}/setup/hooks/bin/windows-amd64/kd-hook.exe`, data: "MZ" }] : []),
      ]),
    );
    return file;
  }
  const build = (plugin: string, output: string) =>
    spawnSync(process.execPath, [join(REPO, "scripts", "win", "build.mjs"), "--plugin", plugin, "--output", output], { encoding: "utf8", env: { ...process.env, MAKENSIS: makensis } });

  it("compiles the installer from the plugin package, with no warnings", () => {
    const output = join(root, "out", "ki-deck-setup.exe");
    const result = build(pluginPackage(VERSION), output);
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(readFileSync(output).subarray(0, 2).toString("latin1")).toBe("MZ"); // a Windows program
    expect(result.stdout).toContain(`(${VERSION}, `);
  }, 120_000);

  it("refuses a plugin package of another version, or one without the Windows kd-hook", () => {
    const output = join(root, "out", "refused.exe");
    const other = build(pluginPackage("0.0.1"), output);
    expect(other.status).toBe(1);
    expect(other.stderr).toContain("package.json says");
    const noHook = build(pluginPackage(VERSION, false), output);
    expect(noHook.status).toBe(1);
    expect(noHook.stderr).toContain("carries no Windows kd-hook");
    expect(existsSync(output)).toBe(false);
  });

  it("names makensis when it is missing", () => {
    // Windows spells these keys in any case: drop every spelling before setting them.
    const env: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(path|programfiles(\(x86\))?|makensis)$/i.test(k)));
    Object.assign(env, { PATH: dirname(process.execPath), ProgramFiles: root, "ProgramFiles(x86)": root });
    const result = spawnSync(process.execPath, [join(REPO, "scripts", "win", "build.mjs"), "--plugin", pluginPackage(VERSION)], { encoding: "utf8", env });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("makensis not found");
  });
});
