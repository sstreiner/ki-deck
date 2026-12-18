// The installer (scripts/install/core.mjs) against temporary folders: in-process with a fake
// platform and runner, and once end to end through scripts/install.mjs on macOS.

import { spawn, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { copilotHooks, install, PATH_HINT_PREFIX, windowsHookFile, type Deps, type Platform, type RunOptions } from "../scripts/install/core.mjs";
import { macos } from "../scripts/install/macos.mjs";
import { cmdArgument, spawnTarget } from "../scripts/install/spawn.mjs";
import { KD_HOOK } from "./support/kd-hook";

const REPO = join(__dirname, "..");
const roots: string[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

function write(path: string, text: string, mode = 0o644): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  chmodSync(path, mode);
}

const modeOf = (path: string) => statSync(path).mode & 0o777;

interface FixtureOptions {
  /** A package's setup/ folder (default) or a repository checkout. */
  repo?: boolean;
  /** Executables on the PATH (besides Go in a checkout). */
  tools?: string[];
  /** The Windows platform instead of macOS. */
  windows?: boolean;
}

/** A source folder (package or repo), an empty home and a PATH with fake tools. */
function fixture({ repo = false, tools = ["kiro"], windows = false }: FixtureOptions = {}) {
  const root = mkdtempSync(join(tmpdir(), "sdk-install-"));
  roots.push(root);
  const src = join(root, "src");
  const home = join(root, "home");
  const fakebin = join(root, "fakebin");
  const base = join(home, ".ki-deck");
  mkdirSync(home);
  // kd-hook builds, as `npm run kd-hook` (a checkout) or the package (all of them) leave them.
  for (const target of ["darwin-arm64", "darwin-amd64"]) write(join(src, "hooks", "bin", target, "kd-hook"), "kd-hook v2\n", 0o755);
  write(join(src, "hooks", "bin", "windows-amd64", "kd-hook.exe"), "kd-hook v2\n", 0o755);
  write(
    join(src, "hooks", "ki-deck.json"),
    `${JSON.stringify({ version: "v1", hooks: [{ name: "ki-deck gate shell", trigger: "PreToolUse", action: { type: "command", command: '"$HOME/.ki-deck/bin/kd-hook" gate shell' } }] })}\n`,
  );
  write(join(src, "bin", "ki-deck"), "#!/bin/sh\necho \"doctor ok\"\n", 0o755);
  write(join(src, "bin", "ki-deck.mjs"), 'console.log("doctor ok");\n');
  write(join(src, "bin", "ki-deck.cmd"), "@echo off\r\n");
  write(join(src, "config", "config.default.json"), '{ "default": true }\n');
  if (repo) tools = [...tools, "go"];
  if (repo) {
    write(join(src, "package.json"), '{ "name": "ki-deck", "version": "0.11.0" }\n');
    mkdirSync(join(src, "net.streiner.ki-deck.sdPlugin"));
    write(join(src, "extension", "package.json"), "{}\n");
  } else {
    write(join(src, "PACKAGED"), "0.11.0\n");
    write(join(src, "extension", "ki-deck-companion-0.5.0.vsix"), "zip");
  }
  for (const tool of tools) write(join(fakebin, tool), "#!/bin/sh\nexit 0\n", 0o755);
  mkdirSync(fakebin, { recursive: true });
  const localBin = join(home, ".local", "bin");
  mkdirSync(localBin, { recursive: true });

  const ran: Array<{ cmd: string; args: string[]; options?: RunOptions }> = [];
  const lines: string[] = [];
  const errors: string[] = [];
  const userPath: string[] = [];
  const platform: Platform = {
    style: windows ? "windows" : "posix",
    machine: windows ? "PC" : "Mac",
    requiredTools: [],
    kdHookTarget: () => (windows ? ["windows", "amd64"] : ["darwin", "arm64"]),
    offersNotifier: !windows,
    ...(windows
      ? {
          addToUserPath: async (dir: string, dry: boolean) => {
            if (!dry) userPath.push(dir);
            return "added" as const;
          },
        }
      : {}),
    checkSystem: () => (windows ? "Windows 11 Pro (10.0.26100)" : "macOS 26.0"),
    appVersion: (name) => (name === "Kiro" ? "1.4.154" : "7.6.1"),
    bundledKiro: () => undefined,
    bundledCode: () => undefined,
    pluginsDir: join(root, "Plugins"),
    sharedBinDirs: [],
    shellProfile: "~/.zshrc",
    streamDeckLog: "StreamDeck.log",
    loginShellPath: async () => undefined,
    streamDeckRunning: () => false,
    quitStreamDeck: async () => {},
    openStreamDeck: async () => {},
  };
  const deps: Deps = {
    root: src,
    home,
    env: { PATH: [fakebin, localBin].join(delimiter) },
    nodeVersion: "24.11.0",
    interactive: false,
    ask: async () => "n",
    out: (text) => lines.push(text),
    err: (text) => errors.push(text),
    run: async (cmd, args, options) => {
      ran.push({ cmd, args, options });
      return { ok: true, stdout: "", stderr: "" };
    },
    platform,
    now: () => new Date(2026, 10, 12, 9, 30, 5),
    sleep: async () => {},
    bridgePid: async () => undefined,
  };
  const output = () => lines.join("\n");
  return { root, src, home, base, fakebin, localBin, deps, platform, ran, output, errors, userPath };
}

/** The installer's own build of kd-hook in a checkout, before anything else it runs. */
const buildsKdHook = (f: ReturnType<typeof fixture>, target = "darwin-arm64") => [process.execPath, join(f.src, "scripts", "build-kd-hook.mjs"), "--target", target].join(" ");

// POSIX: symlinks, modes and sh scripts (the fake tools).
describe.skipIf(process.platform === "win32")("install", () => {
  it("installs the Kiro side from a package into an empty home", async () => {
    const f = fixture();
    f.platform.loginShellPath = async () => `/usr/bin:${f.localBin}`;
    expect(await install(["--yes"], f.deps)).toBe(0);

    expect(readFileSync(join(f.base, "bin", "kd-hook"), "utf8")).toContain("kd-hook v2");
    expect(modeOf(join(f.base, "bin", "kd-hook"))).toBe(0o755);
    expect(modeOf(join(f.base, "bin", "ki-deck"))).toBe(0o755); // the launcher
    expect(modeOf(join(f.base, "bin", "ki-deck.mjs"))).toBe(0o644); // the command, which it runs on Node
    expect(existsSync(join(f.base, "bin", "ki-deck.cmd"))).toBe(false);
    for (const dir of ["", "bin", "run", "data", "logs", "backups"]) expect(modeOf(join(f.base, dir))).toBe(0o700);
    expect(readFileSync(join(f.base, "config.json"), "utf8")).toBe('{ "default": true }\n');
    expect(modeOf(join(f.base, "config.json"))).toBe(0o600);
    expect(readFileSync(join(f.base, "gated"), "utf8")).toBe("");
    expect(modeOf(join(f.home, ".kiro", "hooks", "ki-deck.json"))).toBe(0o644);
    expect(readFileSync(join(f.base, "VERSION"), "utf8")).toBe("0.11.0\n");
    expect(readlinkSync(join(f.localBin, "ki-deck"))).toBe(join(f.base, "bin", "ki-deck"));

    const vsix = join(f.src, "extension", "ki-deck-companion-0.5.0.vsix");
    expect(f.ran.map((r) => [r.cmd, ...r.args])).toEqual([
      [join(f.fakebin, "kiro"), "--install-extension", vsix, "--force"],
      [process.execPath, join(f.base, "bin", "ki-deck.mjs"), "doctor"], // on this installer's Node
    ]);
    expect(f.output()).toContain("Stream Deck plugin: installed from the package");
    expect(f.output()).toContain("Next steps");
    expect(f.errors).toEqual([]);
  });

  it("skips unchanged files on a re-run, and backs up a changed one before replacing it", async () => {
    const f = fixture();
    await install(["--yes"], f.deps);
    const again = fixture();
    Object.assign(f.deps, { out: again.deps.out });
    await install(["--yes"], f.deps);
    expect(again.output().match(/up to date:/g)).toHaveLength(4); // kd-hook, the command and its launcher, the hook file
    expect(readdirSync(join(f.base, "backups"))).toEqual([]);

    const installed = join(f.base, "bin", "kd-hook");
    writeFileSync(installed, "edited by hand\n");
    await install(["--yes"], f.deps);
    const backup = join(f.base, "backups", "kd-hook.20261112-093005");
    expect(readFileSync(backup, "utf8")).toBe("edited by hand\n");
    expect(readFileSync(installed, "utf8")).toContain("kd-hook v2");
    expect(modeOf(installed)).toBe(0o755);
  });

  it("cleans up afterwards: old backups, traces of closed Kiro windows, leftovers of interrupted runs", async () => {
    const f = fixture();
    const backups = join(f.base, "backups");
    const run = join(f.base, "run");
    // Four backups of kd-hook, two of the hook file, four profile sets, and a folder that is no backup.
    for (const s of ["20261110-161440", "20261110-182255", "20261112-120510", "20261201-210339"]) write(join(backups, `kd-hook.${s}`), "old\n");
    for (const s of ["20261201-210339", "20261208-202930"]) write(join(backups, `ki-deck.json.${s}`), "{}\n");
    for (const s of ["20261110-224618", "20261111-004333", "20261207-161705", "20261207-171151"]) write(join(backups, `profiles-${s}`, "AAAA.sdProfile", "manifest.json"), "{}\n");
    write(join(backups, "notes", "mine.txt"), "kept\n");
    // Traces: two windows still open (100, 200), two closed ones (300, and 400, the newest).
    const alive = new Set([100, 200]);
    for (const [pid, age] of [[100, 5], [200, 4], [300, 3], [400, 1]] as const) {
      write(join(run, `companion-${pid}.jsonl`), "{}\n");
      utimesSync(join(run, `companion-${pid}.jsonl`), new Date(Date.now() - age * 60_000), new Date(Date.now() - age * 60_000));
    }
    // Their older parts (companion 0.11.1): the closed window's goes with it, the others stay.
    for (const pid of [200, 300, 400]) write(join(run, `companion-${pid}.jsonl.1`), "{}\n");
    // Leftovers: an interrupted install (pid 999 is gone) and one running right now (pid 100).
    write(join(f.base, "bin", "kd-hook.tmp-999"), "half\n");
    write(join(f.base, "bin", "kd-hook.tmp-100"), "in progress\n");
    write(join(f.home, ".kiro", "hooks", "ki-deck.json.tmp-999"), "{");
    write(join(run, "bridge.key.999.tmp"), "k\n");
    write(join(run, "profiles.abc123", "x"), "x\n");
    utimesSync(join(run, "profiles.abc123"), new Date(Date.now() - 7_200_000), new Date(Date.now() - 7_200_000));
    f.deps.isAlive = (pid) => alive.has(pid);

    // A dry run says what would go and keeps everything.
    await install(["--dry-run", "--yes"], f.deps);
    expect(f.output()).toContain("would remove 2 old backups (the newest 3 of each stay)");
    expect(f.output()).toContain("would remove 2 traces of closed Kiro windows");
    expect(f.output()).toContain("would remove 4 leftovers of an interrupted install or update");
    expect(readdirSync(backups)).toHaveLength(11);

    expect(await install(["--yes"], f.deps)).toBe(0);
    expect(readdirSync(backups).sort()).toEqual([
      "kd-hook.20261110-182255",
      "kd-hook.20261112-120510",
      "kd-hook.20261201-210339",
      "ki-deck.json.20261201-210339",
      "ki-deck.json.20261208-202930",
      "notes",
      "profiles-20261111-004333",
      "profiles-20261207-161705",
      "profiles-20261207-171151",
    ]);
    // Closed window 300 goes; 400 is closed too but the newest, which doctor reads.
    expect(readdirSync(run).filter((n) => n.startsWith("companion-")).sort()).toEqual([
      "companion-100.jsonl",
      "companion-200.jsonl",
      "companion-200.jsonl.1",
      "companion-400.jsonl",
      "companion-400.jsonl.1",
    ]);
    expect(existsSync(join(f.base, "bin", "kd-hook.tmp-999"))).toBe(false);
    expect(existsSync(join(f.base, "bin", "kd-hook.tmp-100"))).toBe(true); // that install still runs
    expect(existsSync(join(f.home, ".kiro", "hooks", "ki-deck.json.tmp-999"))).toBe(false);
    expect(existsSync(join(run, "bridge.key.999.tmp"))).toBe(false);
    expect(existsSync(join(run, "profiles.abc123"))).toBe(false);
    expect(f.output()).toContain("removed 2 old backups");
    expect(f.output()).toContain("removed 4 leftovers of an interrupted install or update");
  });

  it("leaves a log of what it printed and ran, and keeps the newest five", () => installLogTest(fixture()));

  it("changes nothing in a dry run", async () => {
    const f = fixture();
    expect(await install(["--dry-run", "--yes"], f.deps)).toBe(0);
    expect(readdirSync(f.home)).toEqual([".local"]);
    expect(readdirSync(f.localBin)).toEqual([]);
    expect(f.ran).toEqual([]);
    expect(f.output()).toContain(`would install: ${join(f.base, "bin", "kd-hook")}`);
    expect(f.output()).toContain("(skipped in a dry run)");
  });

  it("needs --yes without a terminal, and changes nothing when the answer is no", async () => {
    const f = fixture();
    expect(await install([], f.deps)).toBe(1);
    expect(f.errors.join("\n")).toContain("not a terminal: re-run with --yes");
    expect(existsSync(f.base)).toBe(false);

    f.deps.interactive = true;
    expect(await install([], f.deps)).toBe(0);
    expect(f.output()).toContain("Nothing changed.");
    expect(existsSync(f.base)).toBe(false);
  });

  it("writes the gated categories it is given and keeps them on the next run", async () => {
    const f = fixture();
    await install(["--yes", "--gate", "shell, mcp"], f.deps);
    expect(readFileSync(join(f.base, "gated"), "utf8")).toBe("shell\nmcp\n");
    await install(["--yes"], f.deps);
    expect(f.output()).toContain("keeping gated categories: shell mcp");
    expect(readFileSync(join(f.base, "gated"), "utf8")).toBe("shell\nmcp\n");
  });

  it("refuses unknown options and gate categories", async () => {
    const f = fixture();
    expect(await install(["--gate", "bogus"], f.deps)).toBe(1);
    expect(f.errors).toContain("install: unknown gate category 'bogus' (use shell, write, mcp)");
    expect(await install(["--frobnicate"], f.deps)).toBe(1);
    expect(f.errors.join("\n")).toContain("Usage: scripts/install.sh");
    expect(existsSync(f.base)).toBe(false);
  });

  it("keeps an existing config", async () => {
    const f = fixture();
    write(join(f.base, "config.json"), '{ "mine": true }\n', 0o600);
    await install(["--yes"], f.deps);
    expect(readFileSync(join(f.base, "config.json"), "utf8")).toBe('{ "mine": true }\n');
    expect(f.output()).toContain("keeping existing");
  });

  it("installs the companion with Kiro.app's own launcher when the kiro command is missing", async () => {
    const f = fixture({ tools: [] });
    f.platform.bundledKiro = () => "/Applications/Kiro.app/Contents/Resources/app/bin/code";
    await install(["--yes"], f.deps);
    expect(f.ran[0]!.cmd).toBe("/Applications/Kiro.app/Contents/Resources/app/bin/code");
    expect(f.ran[0]!.args[0]).toBe("--install-extension");
  });

  it("skips the companion when Kiro IDE is not installed", async () => {
    const f = fixture({ tools: [] });
    await install(["--yes"], f.deps);
    expect(f.ran.map((r) => r.args.at(-1))).toEqual(["doctor"]);
    expect(f.output()).toContain("skipped (Kiro IDE not found");
  });

  it("installs the same companion into VS Code, built once, where it reads Copilot's limits", async () => {
    const f = fixture({ repo: true, tools: ["kiro", "npm", "code"] });
    const vsix = join(f.src, "extension", "ki-deck-companion-0.11.0.vsix");
    write(vsix, "zip");
    expect(await install(["--yes"], f.deps)).toBe(0);
    const commands = f.ran.map((r) => [r.cmd, ...r.args].join(" "));
    expect(commands.filter((c) => c === "npm run companion")).toHaveLength(1);
    const kiro = commands.indexOf(`${join(f.fakebin, "kiro")} --install-extension ${vsix} --force`);
    const code = commands.indexOf(`${join(f.fakebin, "code")} --install-extension ${vsix} --force`);
    expect(kiro).toBeGreaterThan(0);
    expect(code).toBe(kiro + 1);
    expect(f.output()).toContain("into VS Code too");
    expect(f.output()).toContain("reload open VS Code windows");
  });

  it("installs the companion into VS Code alone, with Visual Studio Code.app's launcher, when Kiro is missing", async () => {
    const f = fixture({ tools: [] });
    const launcher = "/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code";
    f.platform.bundledCode = () => launcher;
    expect(await install(["--yes"], f.deps)).toBe(0);
    expect(f.ran[0]).toMatchObject({ cmd: launcher, args: ["--install-extension", join(f.src, "extension", "ki-deck-companion-0.5.0.vsix"), "--force"] });
    expect(f.output()).toContain("skipped (Kiro IDE not found");
  });

  it("links the command where a new terminal looks, not where the plugin's PATH does", async () => {
    const f = fixture();
    const shared = join(f.root, "homebrew-bin");
    mkdirSync(shared);
    f.platform.sharedBinDirs = [shared];
    // The plugin's PATH has ~/.local/bin (toolEnv), the user's shell does not.
    f.platform.loginShellPath = async () => `/usr/bin:${shared}`;
    await install(["--yes"], f.deps);
    expect(existsSync(join(f.localBin, "ki-deck"))).toBe(false);
    expect(readlinkSync(join(shared, "ki-deck"))).toBe(join(f.base, "bin", "ki-deck"));
  });

  it("prints the PATH line when no folder on the user's PATH can take the link", async () => {
    const f = fixture();
    f.platform.loginShellPath = async () => "/usr/bin:/bin";
    await install(["--yes"], f.deps);
    expect(f.output()).toContain("add this to ~/.zshrc to use the ki-deck command:");
    expect(f.output()).toContain('export PATH="$HOME/.ki-deck/bin:$PATH"');
  });

  it("leaves a file of the same name alone", async () => {
    const f = fixture();
    write(join(f.localBin, "ki-deck"), "someone else's\n", 0o755);
    await install(["--yes"], f.deps);
    expect(lstatSync(join(f.localBin, "ki-deck")).isSymbolicLink()).toBe(false);
    expect(readFileSync(join(f.localBin, "ki-deck"), "utf8")).toBe("someone else's\n");
    expect(f.output()).toContain("exists and is not ours; left alone");
  });

  it("replaces its own older link, but not a link to something else", async () => {
    const f = fixture();
    const link = join(f.localBin, "ki-deck");
    symlinkSync("/old/checkout/bin/ki-deck", link);
    await install(["--yes"], f.deps);
    expect(readlinkSync(link)).toBe(join(f.base, "bin", "ki-deck"));

    const g = fixture();
    symlinkSync("/usr/bin/true", join(g.localBin, "ki-deck"));
    await install(["--yes"], g.deps);
    expect(readlinkSync(join(g.localBin, "ki-deck"))).toBe("/usr/bin/true");
    expect(g.output()).toContain("exists and is not ours; left alone");
  });

  it("warns when another ki-deck comes first on the PATH", async () => {
    const f = fixture({ tools: ["kiro", "ki-deck"] });
    f.deps.interactive = true;
    f.deps.ask = async () => "y";
    await install(["--yes"], f.deps);
    expect(f.output()).toContain(`warn: ${join(f.fakebin, "ki-deck")} comes first on your PATH`);
  });

  it("also prints the PATH line when the login shell's PATH could not be read", async () => {
    const f = fixture();
    await install(["--yes"], f.deps); // loginShellPath() answers undefined: the plugin's PATH decides
    expect(readlinkSync(join(f.localBin, "ki-deck"))).toBe(join(f.base, "bin", "ki-deck"));
    expect(f.output()).toContain("if a new terminal does not find it, add this to ~/.zshrc:");
    expect(f.output()).toContain(`${PATH_HINT_PREFIX}$HOME/.ki-deck/bin:$PATH"`);
  });

  it("takes gate lists separated by commas or spaces", async () => {
    const f = fixture();
    await install(["--yes", "--gate", "shell write"], f.deps);
    expect(readFileSync(join(f.base, "gated"), "utf8")).toBe("shell\nwrite\n");
  });

  it("builds and links the plugin from the repository", async () => {
    const f = fixture({ repo: true, tools: ["kiro", "npm"] });
    write(join(f.src, "extension", "ki-deck-companion-0.6.0.vsix"), "zip");
    expect(await install(["--yes"], f.deps)).toBe(0);
    const commands = f.ran.map((r) => [r.cmd, ...r.args].join(" "));
    expect(commands.slice(0, 5)).toEqual([
      buildsKdHook(f),
      "npm ci",
      "npm run build",
      `npm exec --no -- streamdeck link ${join(f.src, "net.streiner.ki-deck.sdPlugin")}`,
      "npm run companion",
    ]);
    expect(f.ran[1]!.options).toMatchObject({ cwd: f.src, inherit: true });
    expect(f.output()).toContain("Stream Deck is not running: open it to load the plugin");
    expect(readFileSync(join(f.base, "VERSION"), "utf8")).toBe("0.11.0\n");
  });

  it("builds and installs kd-hook for the target the platform names, not this Node's arch (Rosetta)", async () => {
    const f = fixture({ repo: true, tools: ["kiro", "npm"] });
    write(join(f.src, "hooks", "bin", "darwin-amd64", "kd-hook"), "kd-hook v2 for Intel\n", 0o755);
    f.platform.kdHookTarget = () => ["darwin", "amd64"]; // what sysctl says, whatever process.arch is
    await install(["--yes", "--skip-plugin"], f.deps);
    expect(f.ran.map((r) => [r.cmd, ...r.args].join(" "))[0]).toBe(buildsKdHook(f, "darwin-amd64"));
    expect(readFileSync(join(f.base, "bin", "kd-hook"), "utf8")).toBe("kd-hook v2 for Intel\n"); // the build it named
  });

  it("restarts Stream Deck when streamdeck restart does not load the new build", async () => {
    const f = fixture({ repo: true, tools: ["kiro", "npm"] });
    let running = true;
    let pid = 100;
    f.platform.streamDeckRunning = () => running;
    f.platform.quitStreamDeck = async () => {
      running = false;
    };
    f.platform.openStreamDeck = async () => {
      running = true;
      pid = 200;
    };
    f.deps.bridgePid = async () => (running ? pid : undefined);
    await install(["--yes"], f.deps);
    expect(f.ran.map((r) => r.args.join(" "))).toContain("exec --no -- streamdeck restart net.streiner.ki-deck");
    expect(f.output()).toContain("Stream Deck restarted; plugin running (bridge PID 200)");
  });

  /** A copy of the plugin in Stream Deck's folder, as a .streamDeckPlugin or the .pkg leaves it. */
  function installedCopy(f: ReturnType<typeof fixture>, uuid = "net.streiner.ki-deck") {
    const dir = join(f.platform.pluginsDir, "net.streiner.ki-deck.sdPlugin");
    write(join(dir, "manifest.json"), JSON.stringify({ UUID: uuid, Version: "0.12.0.0" }));
    write(join(dir, "logs", "net.streiner.ki-deck.0.log"), "old log\n");
    return dir;
  }

  it("moves a copy from a package aside, with Stream Deck quit, and links the checkout", async () => {
    const f = fixture({ repo: true, tools: ["kiro", "npm"] });
    const copy = installedCopy(f);
    let running = true;
    let pid = 100;
    const seen: string[] = [];
    f.platform.streamDeckRunning = () => running;
    f.platform.quitStreamDeck = async () => {
      seen.push(`quit, copy ${existsSync(copy) ? "still there" : "gone"}`);
      running = false;
    };
    f.platform.openStreamDeck = async () => {
      seen.push("open");
      running = true;
      pid = 200;
    };
    f.deps.bridgePid = async () => (running ? pid : undefined);
    expect(await install(["--yes"], f.deps)).toBe(0);

    expect(seen).toEqual(["quit, copy still there", "open"]); // one restart, the folder moved while quit
    expect(existsSync(copy)).toBe(false);
    const backup = join(f.base, "backups", "net.streiner.ki-deck.sdPlugin.20261112-093005");
    expect(readFileSync(join(backup, "logs", "net.streiner.ki-deck.0.log"), "utf8")).toBe("old log\n");
    const commands = f.ran.map((r) => [r.cmd, ...r.args].join(" "));
    expect(commands).toContain(`npm exec --no -- streamdeck link ${join(f.src, "net.streiner.ki-deck.sdPlugin")}`);
    expect(commands.some((c) => c.includes("streamdeck restart"))).toBe(false); // Stream Deck starts with the link in place
    expect(f.output()).toContain("replaces the installed copy (0.12.0) from a plugin file or the installer package");
    expect(f.output()).toContain(`moved it to ${backup}`);
    expect(f.output()).toContain("Stream Deck restarted; plugin running (bridge PID 200)");
  });

  it("keeps the copy when asked not to move it, and links nothing", async () => {
    const f = fixture({ repo: true, tools: ["kiro", "npm"] });
    const copy = installedCopy(f);
    f.deps.interactive = true;
    f.deps.ask = async (question) => (question.startsWith("Continue?") ? "y" : "n");
    expect(await install([], f.deps)).toBe(0);
    expect(existsSync(join(copy, "manifest.json"))).toBe(true);
    expect(f.ran.some((r) => r.args.includes("link"))).toBe(false);
    expect(f.output()).toContain("kept the installed copy; this checkout's plugin is not linked");
  });

  it("leaves a folder alone that is not ki-deck's, and stops", async () => {
    const f = fixture({ repo: true, tools: ["kiro", "npm"] });
    const copy = installedCopy(f, "com.example.other");
    expect(await install(["--yes"], f.deps)).toBe(1);
    expect(existsSync(join(copy, "manifest.json"))).toBe(true);
    expect(f.errors.join("\n")).toContain("is not a ki-deck plugin (its manifest says com.example.other)");
  });

  it("only says what it would move in a dry run", async () => {
    const f = fixture({ repo: true, tools: ["kiro", "npm"] });
    const copy = installedCopy(f);
    expect(await install(["--yes", "--dry-run"], f.deps)).toBe(0);
    expect(existsSync(join(copy, "manifest.json"))).toBe(true);
    expect(f.output()).toContain("would move the installed plugin (0.12.0) to");
  });

  it("needs Node 24 to build the plugin, but not for --skip-plugin", async () => {
    const f = fixture({ repo: true, tools: ["kiro", "npm"] });
    f.deps.nodeVersion = "22.12.0";
    expect(await install(["--yes"], f.deps)).toBe(1);
    expect(f.errors.join("\n")).toContain("Node.js v22.12.0 is too old to build the plugin");
    expect(await install(["--yes", "--skip-plugin"], f.deps)).toBe(0);
    expect(f.ran.some((r) => r.cmd === "npm")).toBe(false);
    expect(f.output()).toContain("skipped (it is built with the plugin; --skip-plugin leaves both out)");
  });
});

describe.runIf(process.platform === "darwin")("macOS login shell PATH", () => {
  /** A fake $SHELL: runs the probe's command with /bin/sh, then `after`. */
  function shell(after: string): string {
    const root = mkdtempSync(join(tmpdir(), "sdk-shell-"));
    roots.push(root);
    const path = join(root, "zsh");
    write(path, `#!/bin/sh\nshift\n${after}\n`, 0o755);
    return path;
  }

  it("answers as soon as the shell prints, even if its profile leaves a job holding the pipe", async () => {
    const platform = macos("/nonexistent", { SHELL: shell('/bin/sh -c "$1"\nexec sleep 2') });
    const started = Date.now();
    expect(await platform.loginShellPath()).toBe("/usr/bin:/bin:/usr/sbin:/sbin");
    expect(Date.now() - started).toBeLessThan(1500);
  });

  it("gives up on a shell that never answers and ignores SIGTERM", async () => {
    const platform = macos("/nonexistent", { SHELL: shell("trap '' TERM\nsleep 30") }, { probeTimeoutMs: 300 });
    const started = Date.now();
    expect(await platform.loginShellPath()).toBeUndefined();
    expect(Date.now() - started).toBeLessThan(2000);
  });
});

describe.skipIf(process.platform === "win32")("Claude Code and Copilot hooks", () => {
  const claudeHooksOf = (home: string) => JSON.parse(readFileSync(join(home, ".claude", "skills", "ki-deck", "hooks", "hooks.json"), "utf8"));
  const copilotHooksOf = (home: string) => JSON.parse(readFileSync(join(home, ".copilot", "hooks", "ki-deck.json"), "utf8"));

  it("leaves both out when neither agent is on this machine", async () => {
    const f = fixture();
    expect(await install(["--yes"], f.deps)).toBe(0);
    expect(existsSync(join(f.home, ".claude"))).toBe(false);
    expect(existsSync(join(f.home, ".copilot"))).toBe(false);
    expect(f.output()).toContain("Claude Code: not found, skipped");
    expect(f.output()).toContain("GitHub Copilot: not found, skipped");
  });

  it("installs Claude Code's plugin, which starts kd-hook directly with its arguments", async () => {
    const f = fixture();
    mkdirSync(join(f.home, ".claude"));
    expect(await install(["--yes"], f.deps)).toBe(0);
    const dir = join(f.home, ".claude", "skills", "ki-deck");
    expect(JSON.parse(readFileSync(join(dir, ".claude-plugin", "plugin.json"), "utf8"))).toMatchObject({ name: "ki-deck", version: "0.11.0" });
    const hooks = claudeHooksOf(f.home).hooks;
    const kdHook = join(f.base, "bin", "kd-hook");
    expect(hooks.PreToolUse).toEqual([{ matcher: "*", hooks: [{ type: "command", command: kdHook, args: ["pretool", "--agent", "claude"], timeout: 600 }] }]);
    // Claude Code's own prompt reaches the deck, as Kiro's does through the companion.
    // It stays as long as the prompt may stay open in VS Code: 8 hours, not the gate's 600 s.
    expect(hooks.PermissionRequest).toEqual([{ matcher: "*", hooks: [{ type: "command", command: kdHook, args: ["permission", "--agent", "claude"], timeout: 28_800 }] }]);
    expect(hooks.Stop).toEqual([{ hooks: [{ type: "command", command: kdHook, args: ["observe", "--agent", "claude"], timeout: 5 }] }]);
    expect(Object.keys(hooks)).toEqual(["SessionStart", "UserPromptSubmit", "PreToolUse", "PermissionRequest", "PostToolUse", "PostToolUseFailure", "Stop", "StopFailure", "Interrupt", "SessionEnd", "PreCompact", "PostCompact"]);
    expect(modeOf(join(dir, "hooks", "hooks.json"))).toBe(0o644);
    expect(f.output()).toContain("in an open one, run /reload-plugins");
  });

  it("installs Copilot's hook file with PascalCase events, and backs it up under its own name", async () => {
    const f = fixture({ tools: ["kiro", "code"] }); // VS Code on the PATH, no ~/.copilot yet
    expect(await install(["--yes"], f.deps)).toBe(0);
    const file = copilotHooksOf(f.home);
    const kdHook = join(f.base, "bin", "kd-hook");
    expect(file.version).toBe(1);
    // The Copilot runtime starts kd-hook directly; VS Code's Local harness runs the shell command.
    expect(file.hooks.PreToolUse[0]).toEqual({ type: "command", exec: kdHook, args: ["pretool", "--agent", "copilot"], timeoutSec: 600 });
    expect(file.hooks.UserPromptSubmit[1]).toMatchObject({ exec: kdHook, args: ["_skip"], bash: `"${kdHook}" observe --agent copilot` });

    // A changed file is backed up as copilot-ki-deck.json, apart from Kiro's ki-deck.json backups.
    writeFileSync(join(f.home, ".copilot", "hooks", "ki-deck.json"), "{}\n");
    expect(await install(["--yes"], f.deps)).toBe(0);
    expect(readdirSync(join(f.base, "backups")).filter((n) => n.includes("ki-deck.json"))).toEqual(["copilot-ki-deck.json.20261112-093005"]);
  });

  it("follows COPILOT_HOME, and changes nothing in a dry run", async () => {
    const f = fixture();
    const copilotHome = join(f.root, "copilot-home");
    mkdirSync(copilotHome);
    f.deps.env.COPILOT_HOME = copilotHome;
    expect(await install(["--yes", "--dry-run"], f.deps)).toBe(0);
    expect(f.output()).toContain(`would install: ${join(copilotHome, "hooks", "ki-deck.json")}`);
    expect(existsSync(join(copilotHome, "hooks"))).toBe(false);
    expect(await install(["--yes"], f.deps)).toBe(0);
    expect(existsSync(join(copilotHome, "hooks", "ki-deck.json"))).toBe(true);
  });
});

describe.skipIf(process.platform === "win32")("ki-deck uninstall", () => {
  it("removes ki-deck's Claude Code plugin and Copilot hooks, and only those", async () => {
    const f = fixture({ tools: ["kiro", "code"] });
    mkdirSync(join(f.home, ".claude"));
    await install(["--yes"], f.deps);
    const otherPlugin = join(f.home, ".claude", "skills", "graphify", "SKILL.md");
    write(otherPlugin, "# not ours\n");
    const otherCopilot = join(f.home, ".copilot", "hooks", "other.json");
    write(otherCopilot, "{}\n");
    symlinkSync(process.execPath, join(f.fakebin, "node"));
    const result = spawnSync("/bin/sh", [join(REPO, "bin", "ki-deck"), "uninstall", "--yes"], {
      env: { HOME: f.home, PATH: `${f.fakebin}:/usr/bin:/bin:/usr/sbin:/sbin` },
      stdio: ["ignore", "pipe", "pipe"],
      encoding: "utf8",
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("ki-deck's Claude Code plugin");
    expect(existsSync(join(f.home, ".claude", "skills", "ki-deck"))).toBe(false);
    expect(existsSync(join(f.home, ".copilot", "hooks", "ki-deck.json"))).toBe(false);
    expect(existsSync(otherPlugin)).toBe(true);
    expect(existsSync(otherCopilot)).toBe(true);
  });

  it("removes the command's links and keeps the config", async () => {
    const f = fixture();
    await install(["--yes"], f.deps);
    const homeBin = join(f.home, "bin");
    mkdirSync(homeBin);
    symlinkSync(join(f.base, "bin", "ki-deck"), join(homeBin, "ki-deck"));
    // The launcher runs ki-deck.mjs on the first node on the PATH: this test's own.
    symlinkSync(process.execPath, join(f.fakebin, "node"));
    const result = spawnSync("/bin/sh", [join(REPO, "bin", "ki-deck"), "uninstall", "--yes"], {
      env: { HOME: f.home, PATH: `${f.fakebin}:/usr/bin:/bin:/usr/sbin:/sbin` },
      stdio: ["ignore", "pipe", "pipe"],
      encoding: "utf8",
    });
    expect(result.status).toBe(0);
    expect(existsSync(join(f.localBin, "ki-deck"))).toBe(false);
    expect(existsSync(join(homeBin, "ki-deck"))).toBe(false);
    expect(existsSync(join(f.home, ".kiro", "hooks", "ki-deck.json"))).toBe(false);
    expect(existsSync(join(f.base, "config.json"))).toBe(true);
  });
});

describe.runIf(process.platform === "darwin")("install.mjs end to end", () => {
  it("runs from a package's setup folder with a bare environment, as the plugin starts it", () => {
    // A fake code too: the real platform would find VS Code.app in /Applications.
    const f = fixture({ tools: ["kiro", "code"] });
    for (const file of ["install.mjs", "install/core.mjs", "install/macos.mjs", "install/windows.mjs", "install/spawn.mjs"]) {
      mkdirSync(dirname(join(f.src, "scripts", file)), { recursive: true });
      copyFileSync(join(REPO, "scripts", file), join(f.src, "scripts", file));
    }
    // A fake kiro. The login shell answers with the system PATH only, so the test never links
    // into a real folder such as /usr/local/bin.
    write(join(f.fakebin, "zsh"), '#!/bin/sh\nshift\nexec /bin/sh -c "$1"\n', 0o755);
    const result = spawnSync(process.execPath, [join(f.src, "scripts", "install.mjs"), "--yes"], {
      env: { HOME: f.home, PATH: `${f.fakebin}:/usr/bin:/bin:/usr/sbin:/sbin`, SHELL: join(f.fakebin, "zsh") },
      stdio: ["ignore", "pipe", "pipe"],
      encoding: "utf8",
      timeout: 60_000,
    });
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(existsSync(join(f.base, "bin", "kd-hook"))).toBe(true);
    expect(readFileSync(join(f.base, "VERSION"), "utf8")).toBe("0.11.0\n");
    // The doctor's output (a child process) follows the installer's own lines.
    expect(result.stdout.indexOf("doctor ok")).toBeGreaterThan(result.stdout.indexOf("==> Checking the result"));
    expect(result.stdout).toContain("add this to ~/.zshrc"); // no PATH folder in this home
  });
});

describe("the hook file on Windows", () => {
  const source = readFileSync(join(REPO, "hooks", "ki-deck.json"), "utf8");

  it("names kd-hook.exe through %USERPROFILE%, which cmd.exe expands (it knows no $HOME)", () => {
    const home = "C:\\Users\\Me";
    const hooks = JSON.parse(windowsHookFile(source, `${home}\\.ki-deck`, home)).hooks as Array<{ action: { command: string } }>;
    expect(hooks.length).toBe(JSON.parse(source).hooks.length);
    for (const h of hooks) expect(h.action.command).toMatch(/^"%USERPROFILE%\\\.ki-deck\\bin\\kd-hook\.exe" (observe|pretool --agent kiro)$/);
  });

  it("names it by its path for another ki-deck folder (KI_DECK_HOME)", () => {
    const hooks = JSON.parse(windowsHookFile(source, "D:\\Tools\\ki-deck", "C:\\Users\\Me")).hooks as Array<{ action: { command: string } }>;
    expect(hooks[0]!.action.command).toBe('"D:\\Tools\\ki-deck\\bin\\kd-hook.exe" observe');
  });
});

describe("Copilot's hook file", () => {
  type Entry = { type: string; exec?: string; args?: string[]; bash?: string; powershell?: string; timeoutSec: number };
  const kdHook = "C:\\Users\\Me\\.ki-deck\\bin\\kd-hook.exe";
  const file = JSON.parse(copilotHooks(kdHook)) as { version: number; hooks: Record<string, Entry[]> };
  // Which entries each reader runs, as checked against VS Code 1.151 and its Copilot runtime:
  // the runtime skips an entry with `exec` next to a shell command; the Local harness knows no `exec`.
  const runtimeRuns = (e: Entry) => (e.exec ? !(e.bash || e.powershell) : Boolean(e.bash || e.powershell));
  const localRuns = (e: Entry) => Boolean(e.bash || e.powershell);

  it("gives each event exactly one entry for the Copilot runtime, which starts kd-hook without a shell", () => {
    for (const [event, entries] of Object.entries(file.hooks)) {
      const ran = entries.filter(runtimeRuns);
      expect(ran, event).toHaveLength(1);
      expect(ran[0]).toEqual({ type: "command", exec: kdHook, args: [event === "PreToolUse" ? "pretool" : "observe", "--agent", "copilot"], timeoutSec: event === "PreToolUse" ? 600 : 5 });
    }
  });

  it("gives each event exactly one entry for VS Code's Local harness, whose exec does nothing", () => {
    for (const [event, entries] of Object.entries(file.hooks)) {
      const ran = entries.filter(localRuns);
      expect(ran, event).toHaveLength(1);
      const mode = event === "PreToolUse" ? "pretool" : "observe";
      expect(ran[0]).toMatchObject({ exec: kdHook, args: ["_skip"], bash: `"${kdHook}" ${mode} --agent copilot`, powershell: `& "${kdHook}" ${mode} --agent copilot` });
    }
    expect(Object.keys(file.hooks)).toEqual(["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "PostToolUseFailure", "Stop", "SessionEnd", "PreCompact"]);
  });
});

describe("starting .cmd files on Windows", () => {
  it("runs them through cmd.exe, quoted and escaped as cross-spawn does", () => {
    const target = spawnTarget("C:\\Program Files\\nodejs\\npm.cmd", ["exec", "--no", "--", "streamdeck", "link", "C:\\Users\\Me & Co\\ki-deck"], "win32");
    expect(target.verbatim).toBe(true);
    expect(target.args.slice(0, 3)).toEqual(["/d", "/s", "/c"]);
    expect(target.args[3]).toBe('"C:\\Program^ Files\\nodejs\\npm.cmd ^^^"exec^^^" ^^^"--no^^^" ^^^"--^^^" ^^^"streamdeck^^^" ^^^"link^^^" ^^^"C:\\Users\\Me^^^ ^^^&^^^ Co\\ki-deck^^^""');
    expect(cmdArgument('say "hi" 100%')).toBe('^^^"say^^^ \\^^^"hi\\^^^"^^^ 100^^^%^^^"');
  });

  it("starts programs directly", () => {
    expect(spawnTarget("C:\\Kiro\\Kiro.exe", ["--version"], "win32")).toEqual({ file: "C:\\Kiro\\Kiro.exe", args: ["--version"], verbatim: false });
    expect(spawnTarget("npm", ["ci"], "darwin")).toEqual({ file: "npm", args: ["ci"], verbatim: false });
  });

  it.runIf(process.platform === "win32")("hands every argument through a real .cmd unchanged", () => {
    const dir = mkdtempSync(join(tmpdir(), "sdk cmd & co-"));
    roots.push(dir);
    const echo = join(dir, "echo args.cmd");
    writeFileSync(echo, `@"${process.execPath}" -e "console.log(JSON.stringify(process.argv.slice(1)))" %*\r\n`);
    const args = ["plain", "with space", 'quo"te', "a&b|c<d>e^f", "100%", "!bang!", "(paren)", "trailing\\", ""];
    const target = spawnTarget(echo, args, "win32");
    const result = spawnSync(target.file, target.args, { windowsVerbatimArguments: target.verbatim, encoding: "utf8" });
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual(args);
  });
});

describe.runIf(process.platform === "win32")("install on Windows", () => {
  it("installs kd-hook.exe, the ki-deck command and the hook file, and puts the command on the PATH", async () => {
    const f = fixture({ windows: true });
    expect(await install(["--yes"], f.deps)).toBe(0);
    expect(f.errors).toEqual([]);
    expect(readFileSync(join(f.base, "bin", "kd-hook.exe"), "utf8")).toBe("kd-hook v2\n");
    expect(existsSync(join(f.base, "bin", "ki-deck.cmd"))).toBe(true);
    expect(existsSync(join(f.base, "bin", "ki-deck.mjs"))).toBe(true);
    expect(existsSync(join(f.base, "bin", "ki-deck"))).toBe(false); // the sh command is macOS's
    const hook = JSON.parse(readFileSync(join(f.home, ".kiro", "hooks", "ki-deck.json"), "utf8"));
    expect(hook.hooks[0].action.command).toBe('"%USERPROFILE%\\.ki-deck\\bin\\kd-hook.exe" gate shell');
    expect(f.userPath).toEqual([join(f.base, "bin")]);
    const vsix = join(f.src, "extension", "ki-deck-companion-0.5.0.vsix");
    expect(f.ran.map((r) => [r.cmd, ...r.args])).toEqual([
      [join(f.fakebin, "kiro"), "--install-extension", vsix, "--force"],
      [process.execPath, join(f.base, "bin", "ki-deck.mjs"), "doctor"],
    ]);
    expect(f.output()).toContain("every new Kiro IDE and CLI session on this PC reports to Stream Deck");
    expect(f.output()).not.toContain("terminal-notifier");
  });

  it("installs the companion into VS Code with its own code.cmd when code is not on the PATH", async () => {
    const f = fixture({ windows: true });
    const codeCmd = join(f.root, "Microsoft VS Code", "bin", "code.cmd");
    f.platform.bundledCode = () => codeCmd;
    expect(await install(["--yes"], f.deps)).toBe(0);
    const vsix = join(f.src, "extension", "ki-deck-companion-0.5.0.vsix");
    expect(f.ran.map((r) => [r.cmd, ...r.args])).toEqual([
      [join(f.fakebin, "kiro"), "--install-extension", vsix, "--force"],
      [codeCmd, "--install-extension", vsix, "--force"],
      [process.execPath, join(f.base, "bin", "ki-deck.mjs"), "doctor"],
    ]);
    // Stream Deck's PATH may predate VS Code: Copilot's chats still get their hooks.
    expect(existsSync(join(f.home, ".copilot", "hooks", "ki-deck.json"))).toBe(true);
  });

  it("installs Claude Code's hooks when only its VS Code extension is there, before it ever ran", async () => {
    const f = fixture({ windows: true });
    mkdirSync(join(f.home, ".vscode", "extensions", "anthropic.claude-code-2.1.347-win32-x64"), { recursive: true });
    expect(await install(["--yes"], f.deps)).toBe(0);
    expect(f.output()).toContain("Claude Code found (its extension in VS Code or Kiro)");
    expect(existsSync(join(f.home, ".claude", "skills", "ki-deck", "hooks", "hooks.json"))).toBe(true);
  });

  it("replaces a kd-hook.exe that is running (a gate waiting on the deck), and removes the old one later", async () => {
    const f = fixture({ windows: true });
    // The real kd-hook, waiting for its event on stdin, as a running program Windows cannot replace.
    const installed = join(f.base, "bin", "kd-hook.exe");
    mkdirSync(dirname(installed), { recursive: true });
    copyFileSync(KD_HOOK, installed);
    const running = spawn(installed, ["observe"], { env: { KI_DECK_HOME: f.base, SystemRoot: process.env.SystemRoot ?? "C:\\Windows" } });
    const exited = new Promise((done) => running.on("close", done));
    await new Promise((r) => setTimeout(r, 300));
    expect(await install(["--yes"], f.deps)).toBe(0);
    expect(readFileSync(installed, "utf8")).toBe("kd-hook v2\n");
    expect(readdirSync(join(f.base, "bin")).filter((n) => n.includes(".old-"))).toHaveLength(1); // still running
    running.stdin.end("{}");
    await exited;
    await install(["--yes"], f.deps);
    expect(readdirSync(join(f.base, "bin")).filter((n) => n.includes(".old-"))).toEqual([]);
  }, 20_000);

  it("names kd-hook by its path for a ki-deck folder of its own", async () => {
    const f = fixture({ windows: true });
    const base = join(f.root, "elsewhere", "ki-deck");
    f.deps.env.KI_DECK_HOME = base;
    expect(await install(["--yes"], f.deps)).toBe(0);
    const hook = JSON.parse(readFileSync(join(f.home, ".kiro", "hooks", "ki-deck.json"), "utf8"));
    expect(hook.hooks[0].action.command).toBe(`"${join(base, "bin", "kd-hook.exe")}" gate shell`);
  });

  it("needs Go in a checkout, to build kd-hook", async () => {
    const f = fixture({ windows: true, repo: true, tools: ["kiro", "npm"] });
    rmSync(join(f.fakebin, "go"));
    expect(await install(["--yes"], f.deps)).toBe(1);
    expect(f.errors.join("\n")).toContain("Go not found: it builds kd-hook");
    // The failure is in the log too, for someone reading it on another machine.
    const logs = readdirSync(join(f.base, "logs")).filter((n) => n.startsWith("install-"));
    expect(readFileSync(join(f.base, "logs", logs[0]!), "utf8")).toContain("exit code 1");
  });

  it("leaves a log of what it printed and ran, and keeps the newest five", () => installLogTest(fixture({ windows: true })));
});

/** The install log, on either OS. */
async function installLogTest(f: ReturnType<typeof fixture>) {
  const logs = join(f.base, "logs");
  mkdirSync(logs, { recursive: true });
  for (const day of ["01", "02", "03", "04", "05"]) writeFileSync(join(logs, `install-202601${day}-120000.log`), "older\n");
  expect(await install(["--yes"], f.deps)).toBe(0);
  const names = readdirSync(logs).filter((n) => n.startsWith("install-")).sort();
  expect(names).toEqual(["install-20260102-120000.log", "install-20260103-120000.log", "install-20260104-120000.log", "install-20260105-120000.log", "install-20261112-093005.log"]);
  const log = readFileSync(join(logs, "install-20261112-093005.log"), "utf8");
  expect(log).toMatch(/^ki-deck install log\nstarted: {3}2026-11-12T/);
  expect(log).toContain("exit code 0");
  expect(log).toContain("arguments: --yes");
  expect(log).toContain("==> Plan");
  expect(log).toMatch(/\[ran\] .*kiro(\.cmd)? --install-extension .* -> ok/);
  // What finding the agents was based on: in the log, not on the screen.
  expect(log).toContain(`[log] PATH: ${f.deps.env.PATH}`);
  expect(log).toContain(`[log] ${join(f.home, ".copilot")} missing; ${join(f.home, ".vscode")} missing`);
  expect(f.output()).not.toContain("[log]");
  expect(f.output()).toContain(`Install log: ${join(logs, "install-20261112-093005.log")}`);

  // A dry run changes nothing, so it leaves no log either; nor does a run that was refused (no
  // terminal and no --yes) or declined.
  rmSync(logs, { recursive: true });
  expect(await install(["--yes", "--dry-run"], f.deps)).toBe(0);
  expect(existsSync(logs)).toBe(false);
  const interactive = f.deps.interactive;
  f.deps.interactive = false;
  expect(await install([], f.deps)).toBe(1);
  f.deps.interactive = true;
  expect(await install([], f.deps)).toBe(0);
  f.deps.interactive = interactive;
  expect(f.output()).toContain("Nothing changed.");
  expect(existsSync(logs)).toBe(false);
}
