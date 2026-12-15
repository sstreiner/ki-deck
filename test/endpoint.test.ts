// The bridge's address and Kiro's workspace key are computed in four places: the bridge and
// companion (src/bridge), the installer (scripts/install/core.mjs), the Windows command
// (bin/ki-deck.mjs) and kd-hook (hooks/kd-hook, Go). They must agree on every OS.

import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { agentHookPrograms, bridgeEndpoint as cliEndpoint, hookPrograms, kiroWorkspaceKey as cliKey } from "../bin/ki-deck.mjs";
import { claudeHooks, copilotHooks } from "../scripts/install/core.mjs";
import { bridgeEndpoint as installerEndpoint } from "../scripts/install/core.mjs";
import { bridgeEndpoint, isPipe } from "../src/bridge/endpoint";
import { isAbsolutePath, isWithin, kiroWorkspaceKey, pathKey, samePath, windowFolder } from "../src/bridge/paths";
import { goTarget as buildTarget, kdHookName as buildName } from "../scripts/build-kd-hook.mjs";
import { goTarget as setupTarget, kdHookName as setupName } from "../src/bridge/setup";
import { hookEnv, KD_HOOK } from "./support/kd-hook";

// The same vectors are in hooks/kd-hook/endpoint_test.go.
const PIPES: Record<string, string> = {
  "C:\\Users\\Me\\.ki-deck": "\\\\.\\pipe\\ki-deck-0ee44731eb5233dc",
  "c:/Users/Me/.ki-deck/": "\\\\.\\pipe\\ki-deck-0ee44731eb5233dc",
  "D:\\x\\..\\Data\\ki-deck": "\\\\.\\pipe\\ki-deck-94c38183d0b297fc",
};

describe("the bridge's address", () => {
  it("is a named pipe per ki-deck folder on Windows, the same in every implementation", () => {
    for (const [base, pipe] of Object.entries(PIPES)) {
      expect(bridgeEndpoint(base, "win32")).toBe(pipe);
      expect(installerEndpoint(base, "win32")).toBe(pipe);
      expect(cliEndpoint(base, "win32")).toBe(pipe);
      expect(isPipe(pipe)).toBe(true);
    }
  });

  it("is the socket in run/ on macOS and Linux", () => {
    for (const platform of ["darwin", "linux"] as const) {
      expect(bridgeEndpoint("/Users/me/.ki-deck", platform)).toBe(join("/Users/me/.ki-deck", "run", "bridge.sock"));
      expect(installerEndpoint("/Users/me/.ki-deck", platform)).toBe(join("/Users/me/.ki-deck", "run", "bridge.sock"));
    }
    expect(isPipe("/Users/me/.ki-deck/run/bridge.sock")).toBe(false);
  });

  it("is where kd-hook looks on this OS", () => {
    const base = join(KD_HOOK, "..", "some", "ki-deck");
    const printed = execFileSync(KD_HOOK, ["endpoint"], { env: hookEnv(base), encoding: "utf8" }).trim();
    expect(printed).toBe(bridgeEndpoint(base));
  });
});

describe("kd-hook's build for a machine", () => {
  // The plugin (src/bridge/setup.ts) cannot import the build script, which builds when it runs.
  it("is named the same by the build and by the plugin that looks for it", () => {
    for (const [platform, arch] of [["darwin", "arm64"], ["darwin", "x64"], ["win32", "x64"], ["win32", "arm64"], ["linux", "x64"]] as const) {
      const [goos] = buildTarget(platform, arch);
      expect(setupTarget(platform, arch)).toBe(buildTarget(platform, arch).join("-"));
      expect(setupName(platform === "win32" ? "win32" : platform)).toBe(buildName(goos ?? ""));
    }
  });
});

describe("Kiro's workspace key", () => {
  it("hashes Windows paths with / and in lowercase, as Kiro writes them (seen on Kiro 1.7.2)", () => {
    for (const path of ["c:\\Users\\sstreiner.CORP\\Projects\\ki-deck", "C:/Users/sstreiner.corp/Projects/ki-deck"]) {
      expect(kiroWorkspaceKey(path)).toBe("b9e7d133e5b4c462");
      expect(cliKey(path)).toBe("b9e7d133e5b4c462");
    }
  });

  it("hashes POSIX paths as they are", () => {
    expect(kiroWorkspaceKey("/Users/me/shop")).toBe(cliKey("/Users/me/shop"));
    expect(kiroWorkspaceKey("/Users/me/shop")).not.toBe(kiroWorkspaceKey("/users/me/shop"));
  });
});

describe("paths", () => {
  it("compare Windows paths without case and with either separator, POSIX paths exactly", () => {
    expect(samePath("c:\\Users\\Me\\shop", "C:/users/me/shop/")).toBe(true);
    expect(samePath("/Users/me/shop", "/users/me/shop")).toBe(false);
    expect(samePath("/Users/me/shop/", "/Users/me/shop")).toBe(true);
    expect(pathKey("C:\\")).toBe("c:\\");
  });

  it("know a folder inside another, but not a name that only starts the same", () => {
    expect(isWithin("C:\\Users\\Me\\shop\\api", "c:\\users\\me\\shop")).toBe(true);
    expect(isWithin("C:\\Users\\Me\\shop-admin", "C:\\Users\\Me\\shop")).toBe(false);
    expect(isWithin("/Users/me/shop/api", "/Users/me/shop")).toBe(true);
    expect(isWithin("/Users/me/Shop/api", "/Users/me/shop")).toBe(false);
    expect(isWithin("/anything", "/")).toBe(true);
  });

  it("accept absolute paths of both styles from a companion", () => {
    for (const p of ["/Users/me", "C:\\Users\\me", "c:/x", "\\\\server\\share"]) expect(isAbsolutePath(p)).toBe(true);
    for (const p of ["shop", "./x", "C:x"]) expect(isAbsolutePath(p)).toBe(false);
  });
});

describe("doctor's hook file check", () => {
  it("finds the programs the hook file starts, on both OSes' commands", () => {
    const json = JSON.stringify({
      hooks: [
        { action: { type: "command", command: '"%USERPROFILE%\\.ki-deck\\bin\\kd-hook.exe" observe' } },
        { action: { type: "command", command: '"$HOME/.ki-deck/bin/kd-hook" gate shell' } },
        { action: { type: "command", command: "other-tool --x" } },
      ],
    });
    const programs = hookPrograms(json);
    expect(programs).toHaveLength(2);
    expect(programs[0]).toMatch(/[\\/]\.ki-deck\\bin\\kd-hook\.exe$/);
    expect(programs[0]).not.toContain("%USERPROFILE%");
    expect(programs[1]).not.toContain("$HOME");
  });
});

describe("the programs of Claude Code's and Copilot's hook files (doctor)", () => {
  it("finds kd-hook in Claude Code's exec form and in Copilot's shell commands", () => {
    expect(agentHookPrograms(claudeHooks("/Users/me/.ki-deck/bin/kd-hook"))).toEqual(["/Users/me/.ki-deck/bin/kd-hook"]);
    expect(agentHookPrograms(copilotHooks("/Users/me/.ki-deck/bin/kd-hook"))).toEqual(["/Users/me/.ki-deck/bin/kd-hook"]);
    // Started directly, the program is the whole field: a home folder with a space stays whole.
    const spaced = "C:\\Users\\Jane Doe\\.ki-deck\\bin\\kd-hook.exe";
    expect(agentHookPrograms(claudeHooks(spaced))).toEqual([spaced]);
    expect(agentHookPrograms(copilotHooks(spaced))).toEqual([spaced]);
  });
});

describe("windowFolder", () => {
  it("is the agent's project folder, unless it is no window's folder", () => {
    expect(windowFolder("/Users/me/shop", "/Users/me")).toBe("/Users/me/shop");
    expect(windowFolder("/Users/me", "/Users/me")).toBeUndefined(); // Claude Code in a window without a folder
    expect(windowFolder("/Users/me/.copilot/chats/b30156c1", "/Users/me")).toBeUndefined(); // Copilot's chat without a folder
    expect(windowFolder("C:\\Users\\me\\.copilot\\chats\\x", "C:\\Users\\me")).toBeUndefined();
    expect(windowFolder("relative/dir", "/Users/me")).toBeUndefined();
    expect(windowFolder(undefined, "/Users/me")).toBeUndefined();
  });
});
