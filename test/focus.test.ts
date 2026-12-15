import { homedir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Companions, parseCompanionInfo } from "../src/bridge/companions";
import { ideRootFor, LINK_DELAY_MS, planFocus } from "../src/bridge/focus";
import type { Origin, Session } from "../src/bridge/sessions";

function session(surface: Session["surface"], origin: Partial<Origin>, cwd = "/Users/me/shop"): Session {
  return {
    id: "s1",
    agent: "kiro",
    cwd,
    workspace: "shop",
    surface,
    origin: { bundle: "", term: "", termSession: "", tmuxPane: "", tty: "", ...origin },
    state: "done",
    firstSeen: 0,
    lastEvent: 0,
    activeAt: 0,
    pending: [],
    compacting: false,
    counts: { prompts: 0, tools: 0, turns: 0 },
    acknowledged: false,
  };
}

const bins = { tmux: "/opt/homebrew/bin/tmux" };
const OPEN_IN_KIRO = (folder: string) => [{ cmd: "/usr/bin/open", args: ["-b", "dev.kiro.desktop", folder] }];

describe("planFocus", () => {
  it("focuses IDE sessions by opening their folder in Kiro, then by activating Kiro", () => {
    const plan = planFocus(session("ide", { bundle: "dev.kiro.desktop" }), [], bins);
    expect(plan).toEqual([OPEN_IN_KIRO("/Users/me/shop"), [{ cmd: "/usr/bin/open", args: ["-b", "dev.kiro.desktop"] }]]);
  });

  it("only activates Kiro when the session has no folder", () => {
    expect(planFocus(session("ide", {}, ""), [], {})).toEqual([[{ cmd: "/usr/bin/open", args: ["-b", "dev.kiro.desktop"] }]]);
  });

  it("selects the iTerm2 session by the UUID part of ITERM_SESSION_ID", () => {
    const plan = planFocus(
      session("cli", { bundle: "com.googlecode.iterm2", term: "iTerm.app", termSession: "w0t1p0:ABC-123" }),
      [],
      bins,
    );
    expect(plan[0]?.[0]?.args.at(-1)).toBe("ABC-123");
    expect(plan.at(-1)).toEqual([{ cmd: "/usr/bin/open", args: ["-b", "com.googlecode.iterm2"] }]);
  });

  it("selects the Terminal.app tab by tty", () => {
    const plan = planFocus(session("cli", { bundle: "com.apple.Terminal", term: "Apple_Terminal", tty: "ttys004" }), [], bins);
    expect(plan[0]?.[0]?.args.at(-1)).toBe("/dev/ttys004");
  });

  it("selects the tmux pane, then activates the terminal", () => {
    const plan = planFocus(session("cli", { bundle: "com.apple.Terminal", tmuxPane: "%3" }), [], bins);
    expect(plan[0]?.map((s) => s.args[0])).toEqual(["select-window", "select-pane", "-b"]);
  });

  it("focuses the IDE window that contains a kiro-cli in Kiro's terminal", () => {
    const s = session("cli", { bundle: "dev.kiro.desktop", term: "kiro", tty: "ttys009" }, "/Users/me/shop/api");
    expect(planFocus(s, ["/Users/me/shop", "/Users/me/other"], bins)[0]).toEqual(OPEN_IN_KIRO("/Users/me/shop"));
  });
});

describe("planFocus for VS Code sessions", () => {
  const vscode = (agent: Session["agent"], bundle = "com.microsoft.VSCode", project = "/Users/me/shop") => ({
    ...session("ide", { bundle, project }, "/Users/me/shop/src"),
    id: "fdd0b04a-9eee-4f9f-b500-302f433175ef",
    agent,
  });

  it("raises the VS Code window of the window's folder (not cwd), then opens the Claude Code conversation by link once it is up", () => {
    const link = { cmd: "/usr/bin/open", args: ["vscode://anthropic.claude-code/open?session=fdd0b04a-9eee-4f9f-b500-302f433175ef"], delayMs: LINK_DELAY_MS };
    expect(planFocus(vscode("claude"), [], bins)).toEqual([
      [{ cmd: "/usr/bin/open", args: ["-b", "com.microsoft.VSCode", "/Users/me/shop"] }, link],
      [{ cmd: "/usr/bin/open", args: ["-b", "com.microsoft.VSCode"] }, link],
    ]);
    expect(LINK_DELAY_MS).toBe(400);
  });

  it("uses the Insiders scheme there, Kiro's in Kiro, and no link in an editor it does not know", () => {
    expect(planFocus(vscode("claude", "com.microsoft.VSCodeInsiders"), [], bins)[0]![1]!.args[0]).toMatch(/^vscode-insiders:\/\//);
    expect(planFocus(vscode("claude", "com.todesktop.230313mzl4w4u92"), [], bins)[0]).toHaveLength(1);
    // Claude Code's panel in Kiro: Kiro's window, Kiro's scheme; never Kiro's own chat.
    expect(planFocus(vscode("claude", "dev.kiro.desktop"), [], bins)[0]).toEqual([
      { cmd: "/usr/bin/open", args: ["-b", "dev.kiro.desktop", "/Users/me/shop"] },
      { cmd: "/usr/bin/open", args: ["kiro://anthropic.claude-code/open?session=fdd0b04a-9eee-4f9f-b500-302f433175ef"], delayMs: LINK_DELAY_MS },
    ]);
  });

  it("only raises the window when its companion opens the conversation", () => {
    expect(planFocus(vscode("claude", "dev.kiro.desktop"), [], bins, undefined, "darwin", false)).toEqual([
      [{ cmd: "/usr/bin/open", args: ["-b", "dev.kiro.desktop", "/Users/me/shop"] }],
      [{ cmd: "/usr/bin/open", args: ["-b", "dev.kiro.desktop"] }],
    ]);
  });

  it("only raises the window for Copilot, and never opens Kiro", () => {
    expect(planFocus(vscode("copilot"), [], bins)).toEqual([
      [{ cmd: "/usr/bin/open", args: ["-b", "com.microsoft.VSCode", "/Users/me/shop"] }],
      [{ cmd: "/usr/bin/open", args: ["-b", "com.microsoft.VSCode"] }],
    ]);
    expect(planFocus(vscode("copilot", "", ""), [], bins)).toEqual([[{ cmd: "/usr/bin/open", args: ["-b", "com.microsoft.VSCode"] }]]);
  });

  it("opens no folder for a window without one, which would make VS Code open a new window", () => {
    const link = { cmd: "/usr/bin/open", args: ["vscode://anthropic.claude-code/open?session=fdd0b04a-9eee-4f9f-b500-302f433175ef"], delayMs: LINK_DELAY_MS };
    for (const project of [homedir(), join(homedir(), ".copilot", "chats", "b30156c1-557e-4051-ab22-dc460474bd58"), ""]) {
      expect(planFocus(vscode("claude", "com.microsoft.VSCode", project), [], bins)).toEqual([[{ cmd: "/usr/bin/open", args: ["-b", "com.microsoft.VSCode"] }, link]]);
    }
  });

  describe("on Windows", () => {
    const CODE = "C:\\Users\\Me\\AppData\\Local\\Programs\\Microsoft VS Code\\Code.exe";
    const KIRO = "C:\\Users\\Me\\AppData\\Local\\Programs\\Kiro\\Kiro.exe";
    const win = { kiroApp: KIRO, vscodeApp: CODE };
    const chat = (agent: Session["agent"], bundle = "", project = "C:\\Users\\Me\\shop") => ({ ...vscode(agent, bundle, project), cwd: "C:\\Users\\Me\\shop\\src" });
    const linkTo = (url: string) => ({ cmd: expect.stringMatching(/powershell\.exe$/), args: expect.any(Array), env: { KD_FILE: url } });
    const CLAUDE_LINK = "vscode://anthropic.claude-code/open?session=fdd0b04a-9eee-4f9f-b500-302f433175ef";

    it("hands the window's folder to Code.exe, then opens the Claude Code conversation by link; else the link alone", () => {
      expect(planFocus(chat("claude"), [], win, undefined, "win32")).toEqual([
        [{ cmd: CODE, args: ["C:\\Users\\Me\\shop"] }, { ...linkTo(CLAUDE_LINK), delayMs: LINK_DELAY_MS }],
        [linkTo(CLAUDE_LINK)],
      ]);
      expect(planFocus(chat("claude"), [], { kiroApp: KIRO }, undefined, "win32")).toEqual([[linkTo(CLAUDE_LINK)]]); // no Code.exe found
      expect(planFocus(chat("claude", "", ""), [], win, undefined, "win32")).toEqual([[linkTo(CLAUDE_LINK)]]); // a window without a folder
    });

    it("only raises the window for Copilot, never without a folder, and never in Kiro", () => {
      expect(planFocus(chat("copilot"), [], win, undefined, "win32")).toEqual([[{ cmd: CODE, args: ["C:\\Users\\Me\\shop"] }]]);
      expect(planFocus(chat("copilot", "", ""), [], win, undefined, "win32")).toEqual([]);
      expect(planFocus(chat("copilot"), [], { kiroApp: KIRO }, undefined, "win32")).toEqual([]);
    });

    it("raises Kiro's window for Claude Code's panel in Kiro, with Kiro's link unless its companion opens the conversation", () => {
      expect(planFocus(chat("claude", "dev.kiro.desktop"), [], win, undefined, "win32", false)).toEqual([[{ cmd: KIRO, args: ["C:\\Users\\Me\\shop"] }]]);
      expect(planFocus(chat("claude", "dev.kiro.desktop"), [], win, undefined, "win32")[0]![1]).toMatchObject({
        env: { KD_FILE: "kiro://anthropic.claude-code/open?session=fdd0b04a-9eee-4f9f-b500-302f433175ef" },
        delayMs: LINK_DELAY_MS,
      });
    });

    it("opens the link with the plugin's own kd-hook when it has one", () => {
      const KD = "C:\\plugin\\setup\\hooks\\bin\\windows-amd64\\kd-hook.exe";
      expect(planFocus(chat("claude"), [], { ...win, kdHook: KD }, undefined, "win32")).toEqual([
        [{ cmd: CODE, args: ["C:\\Users\\Me\\shop"] }, { cmd: KD, args: ["_open", CLAUDE_LINK], delayMs: LINK_DELAY_MS }],
        [{ cmd: KD, args: ["_open", CLAUDE_LINK] }],
      ]);
    });
  });
});

describe("planFocus on Windows and Linux", () => {
  const KIRO = "C:\\Users\\Me\\AppData\\Local\\Programs\\Kiro\\Kiro.exe";
  const win = { kiroApp: KIRO };

  it("hands an IDE chat's folder to the running Kiro.exe, and never starts Kiro without one", () => {
    expect(planFocus(session("ide", { bundle: "dev.kiro.desktop" }, "C:\\Users\\Me\\shop"), [], win, undefined, "win32")).toEqual([[{ cmd: KIRO, args: ["C:\\Users\\Me\\shop"] }]]);
    expect(planFocus(session("ide", {}, ""), [], win, undefined, "win32")).toEqual([]);
    expect(planFocus(session("ide", {}), [], {}, undefined, "win32")).toEqual([]); // no Kiro.exe found
  });

  it("finds the Kiro window of kiro-cli in Kiro's terminal, in any case and separator", () => {
    const s = session("cli", { bundle: "dev.kiro.desktop", term: "kiro" }, "c:\\users\\me\\shop\\api");
    expect(planFocus(s, ["C:/Users/Me/shop", "C:\\Users\\Me\\other"], win, undefined, "win32")).toEqual([[{ cmd: KIRO, args: ["C:/Users/Me/shop"] }]]);
  });

  it("has no way to raise a Windows Terminal tab", () => {
    expect(planFocus(session("cli", { termSession: "a-wt-guid" }, "C:\\x"), [], win, undefined, "win32")).toEqual([]);
  });

  it("opens a deck transcript in Kiro, else in its default app", () => {
    const plan = planFocus(session("deck", {}), [], win, "C:\\Users\\Me\\.ki-deck\\deck\\s1.md", "win32");
    expect(plan[0]).toEqual([{ cmd: KIRO, args: ["C:\\Users\\Me\\.ki-deck\\deck\\s1.md"] }]);
    expect(plan[1]?.[0]?.cmd).toMatch(/powershell\.exe$/);
    expect(plan[1]?.[0]?.env).toEqual({ KD_FILE: "C:\\Users\\Me\\.ki-deck\\deck\\s1.md" });
  });

  it("selects the tmux pane on Linux, without a bundle to activate", () => {
    const plan = planFocus(session("cli", { tmuxPane: "%3" }), [], { tmux: "/usr/bin/tmux", kiroApp: "/usr/bin/kiro" }, undefined, "linux");
    expect(plan).toEqual([[{ cmd: "/usr/bin/tmux", args: ["select-window", "-t", "%3"] }, { cmd: "/usr/bin/tmux", args: ["select-pane", "-t", "%3"] }]]);
  });
});

describe("ideRootFor", () => {
  it("does not treat a name prefix as a parent folder", () => {
    expect(ideRootFor("/Users/me/shop-admin", ["/Users/me/shop"])).toBeUndefined();
    expect(ideRootFor("/Users/me/shop/a", ["/Users/me", "/Users/me/shop"])).toBe("/Users/me/shop");
  });
});

describe("Companions", () => {
  const info = (pid: number, ...folders: string[]) => ({ pid, version: "0.4.0", folders });

  it("sends a command to the window that owns the session", () => {
    const c = new Companions();
    const got: Record<number, string[]> = { 1: [], 2: [] };
    c.add(info(1, "/Users/me"), (l) => void got[1]!.push(l.trim()));
    c.add(info(2, "/Users/me/shop"), (l) => void got[2]!.push(l.trim()));

    // No claim yet: the window with the closest workspace folder.
    expect(c.send("s1", "/Users/me/shop/api", { kind: "focus", sessionId: "s1" })).toBe(true);
    expect(got[2]).toEqual(['{"kind":"focus","sessionId":"s1"}']);

    // A window that reported the session's context owns it, wherever its folder is.
    c.claim(1, "s1");
    c.send("s1", "/Users/me/shop/api", { kind: "focus", sessionId: "s1" });
    expect(got[1]).toHaveLength(1);

    expect(c.send("s9", "/elsewhere", { kind: "focus", sessionId: "s9" })).toBe(false);
    expect(c.send("s9", "", { kind: "focus", sessionId: "s9" })).toBe(false);
  });

  it("knows whether the window of a session has a companion with a feature", () => {
    const c = new Companions();
    c.add({ ...info(1, "/Users/me/shop"), features: ["usage", "claude-session"] }, () => undefined);
    c.add({ ...info(2, "/Users/me/api"), features: ["usage"] }, () => undefined);
    expect(c.supports("c1", "/Users/me/shop", "claude-session")).toBe(true);
    expect(c.supports("c1", "/Users/me/api", "claude-session")).toBe(false); // companion 0.9.0
    expect(c.supports("c1", "/elsewhere", "usage")).toBe(false);
  });

  it("forgets a stream when it closes; after a reload the newest stream wins", () => {
    const c = new Companions();
    const old: string[] = [];
    const fresh: string[] = [];
    const closeOld = c.add(info(1, "/Users/me/shop"), (l) => void old.push(l));
    c.add(info(3, "/Users/me/shop"), (l) => void fresh.push(l));
    c.send("s1", "/Users/me/shop", { kind: "focus", sessionId: "s1" });
    expect([old.length, fresh.length]).toEqual([0, 1]);
    closeOld();
    expect(c.list().map((i) => i.pid)).toEqual([3]);
  });

  it("reads a hello defensively", () => {
    expect(parseCompanionInfo({ pid: 71769, version: "0.4.0", folders: ["/Users/me/shop", 7, "relative"] })).toEqual({ pid: 71769, version: "0.4.0", folders: ["/Users/me/shop"], features: [] });
    // Only features the bridge knows are kept.
    expect(parseCompanionInfo({ pid: 71769, version: "0.9.0", folders: [], features: ["usage", "run_anything", 7] })?.features).toEqual(["usage"]);
    expect(parseCompanionInfo({ pid: 71769, version: "0.10.0", folders: [], features: ["claude-session", "usage"] })?.features).toEqual(["usage", "claude-session"]);
    expect(parseCompanionInfo({ pid: 71769, version: "0.9.0", folders: [], features: "usage" })?.features).toEqual([]);
    expect(parseCompanionInfo({ pid: 1, folders: [] })).toBeUndefined();
    expect(parseCompanionInfo({ pid: "71769" })).toBeUndefined();
    expect(parseCompanionInfo(null)).toBeUndefined();
  });
});
