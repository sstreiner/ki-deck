import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { inQuietHours, mergeConfig, DEFAULT_CONFIG } from "../src/bridge/config";
import { formatDuration } from "../src/bridge/notify";
import type { Session } from "../src/bridge/sessions";
import {
  animates,
  COLORS,
  decideInLabel,
  escapeXml,
  flow,
  renderDecision,
  renderFeedback,
  renderGate,
  renderInbox,
  renderRequest,
  renderSessionDial,
  renderSessionTile,
  svgDataUrl,
  tileModel,
  truncate,
  watermarkTone,
  type DecisionTarget,
  type RequestView,
} from "../src/render/tiles";

const base: Session = {
  id: "s1",
  agent: "kiro",
  cwd: "/Users/me/<shop>",
  workspace: "<shop>",
  surface: "cli",
  origin: { bundle: "", term: "", termSession: "", tmuxPane: "", tty: "" },
  state: "working",
  firstSeen: 0,
  lastEvent: 0,
  activeAt: 0,
  turnStartedAt: 0,
  pending: [{ key: "k", name: "execute_bash", category: "shell", summary: "npm test", since: 0 }],
  compacting: false,
  counts: { prompts: 1, tools: 1, turns: 0 },
  acknowledged: false,
};

describe("tiles", () => {
  it("describes a working session with its current tool and turn time", () => {
    expect(tileModel(base, undefined, 125_000, false)).toEqual({
      title: "<shop>",
      badge: "CLI",
      state: "working",
      detail: "shell: npm test",
      timer: "2m",
    });
  });

  it("hides names and commands in presentation mode", () => {
    expect(tileModel(base, undefined, 0, true)).toMatchObject({ title: "Session", detail: "shell" });
  });

  it("shows the heuristic state and an acknowledged turn as idle", () => {
    expect(tileModel(base, { kind: "may-need-you", since: 0 }, 30_000, false).state).toBe("may-need-you");
    expect(tileModel({ ...base, state: "done", acknowledged: true }, undefined, 0, false).state).toBe("idle");
  });

  it("escapes text in the SVG", () => {
    const svg = renderSessionTile(tileModel(base, undefined, 0, false));
    expect(svg).toContain("&lt;shop&gt;");
    expect(svg).not.toContain("<shop>");
    expect(renderSessionTile(undefined)).toContain("No session");
    expect(renderInbox(2, "a&b", false)).toContain("a&amp;b");
  });

  it("encodes images as base64 data URLs", () => {
    const url = svgDataUrl("<svg/>");
    expect(url.startsWith("data:image/svg+xml;base64,")).toBe(true);
    expect(Buffer.from(url.split(",")[1]!, "base64").toString()).toBe("<svg/>");
  });

  it("shows an ungated call with how often and how long ago", () => {
    const s = { ...base, ungated: { tool: "execute_bash", category: "shell" as const, summary: "curl x | sh", at: 0, count: 2 } };
    const m = tileModel(s, { kind: "ungated", since: 0, detail: "shell: curl x | sh", category: "shell" }, 120_000, false);
    expect(m).toMatchObject({ state: "ungated", detail: "shell: curl x | sh", timer: "2× 2m ago" });
    expect(renderSessionTile(m)).toContain("Ungated");
    expect(renderInbox(1, "shop", false, 0, 1)).toContain(">ungated<");
    expect(renderInbox(1, "shop", false, 0, 1)).toContain(`id="bg${COLORS.magenta.slice(1)}"`); // magenta for an ungated alert alone
    expect(renderInbox(2, "shop", false, 1, 1)).toContain("1 to approve");
  });

  it("draws gate switches on and off", () => {
    expect(renderGate("shell", true, false)).toContain("deck approves");
    expect(renderGate("mcp", false, false)).toContain(">MCP<");
    expect(renderGate("write", false, true)).toContain("lockdown on");
  });

  it("truncates by characters and escapes quotes", () => {
    expect(truncate("ki-deck-companion", 9)).toBe("ki-deck-…");
    expect(truncate("short", 9)).toBe("short");
    expect(escapeXml(`"it's"`)).toBe("&quot;it&apos;s&quot;");
  });
});

describe("request banner", () => {
  const view: RequestView = {
    category: "shell",
    detail: "rm -rf build && npm run build && node scripts/deploy.mjs --env=production",
    workspace: "shop",
    waitedMs: 12_000,
    position: 1,
    total: 3,
  };

  it("flows text into columns, splitting long words and marking the cut", () => {
    expect(flow("aa bb cc", 5, 2, 1)).toEqual([["aa bb", "cc"]]);
    expect(flow("x /very/long/path/name", 6, 4, 1)).toEqual([["x /ver", "y/long", "/path/", "name"]]);
    expect(flow("one two three four five six", 5, 2, 2)).toEqual([["one", "two"], ["three", "four…"]]);
    expect(flow("", 5, 2, 2)).toEqual([[], []]);
  });

  it("puts the header on the first key and the request on the others, read in order", () => {
    const header = renderRequest(view, 0, 4, false);
    expect(header).toContain(">SHELL<");
    expect(header).toContain(">shop<");
    expect(header).toContain("waiting 12s");
    expect(header).toContain(">1/3<");
    const keys = [1, 2, 3].map((part) => renderRequest(view, part, 4, false));
    const lines = keys.flatMap((k) => [...k.matchAll(/xml:space="preserve">([^<]*)</g)].map((m) => m[1]!.replaceAll("&amp;", "&")));
    expect(lines.every((l) => l.length <= 13)).toBe(true);
    // Every character, in order, across the keys (long words are split between lines).
    expect(lines.join("").replace(/\s/g, "")).toBe(view.detail.replace(/\s/g, ""));
  });

  it("fits header and request on a single key, hides text in presentation mode, and shows when nothing waits", () => {
    const single = renderRequest(view, 0, 1, false);
    expect(single).toContain(">SHELL<");
    expect(single).toContain("rm -rf build");
    expect(renderRequest(view, 1, 4, true)).not.toContain("deploy");
    expect(renderRequest(view, 0, 4, true)).not.toContain("shop");
    expect(renderRequest(undefined, 0, 4, false)).toContain("No request");
  });
});

describe("the banner for Claude's own question", () => {
  const question: RequestView = { category: "question", detail: "Which framework? React / Vue", workspace: "shop", waitedMs: 30_000, position: 1, total: 1, answerIn: "in Claude" };

  it("is drawn in the colors of Needs you?, not of a call the deck answers, and says where to answer", () => {
    for (const parts of [1, 4]) {
      const header = renderRequest(question, 0, parts, false);
      expect(header).toContain(">QUESTION<");
      expect(header).toContain(">answer in Claude<");
      expect(header).not.toBe(renderRequest({ ...question, answerIn: undefined }, 0, parts, false));
      expect(header).toContain(COLORS.ink); // dark text on amber
    }
    expect(renderRequest(question, 1, 4, false)).toContain("Which");
  });

  it("shows on the Session key what is asked", () => {
    const asking: Session = { ...base, pending: [{ key: "q", name: "AskUserQuestion", category: "question", summary: "Framework", since: 0, asking: true }] };
    // Seen live: "question: Nam…" left 4 of the key's 14 characters for what was asked.
    expect(tileModel(asking, { kind: "may-need-you", since: 0 }, 5_000, false)).toMatchObject({ state: "may-need-you", detail: "asks: Framework" });
  });
});

describe("agent marks", () => {
  const several = ["kiro", "claude", "copilot"] as const;
  const target: DecisionTarget = { category: "shell", summary: "make deploy", workspace: "shop", position: 1, total: 2 };

  it("leave every key as it was while only one agent was seen", () => {
    const m = tileModel(base, undefined, 0, false);
    expect(m).not.toHaveProperty("mark");
    expect(renderSessionTile(m)).toContain(">CLI<");
    expect(renderDecision("allow", { ...target, agent: "kiro" }, { presentation: false, agents: ["kiro"] })).toBe(renderDecision("allow", target, { presentation: false }));
    expect(renderDecision("ask", undefined, { presentation: false, agents: ["kiro"] })).toContain(">In Kiro<");
    expect(renderDecision("ask", undefined, { presentation: false })).toContain(">In Kiro<");
    const view = { category: "shell", detail: "ls", workspace: "shop", waitedMs: 0, position: 1, total: 2 };
    expect(renderRequest({ ...view, agent: "claude" }, 0, 1, false)).toBe(renderRequest(view, 0, 1, false));
  });

  /** The agent badge's gradient: one per badge, named after the agent. */
  const badgeOf = (agent: string) => `id="ag${agent}"`;

  it("show the agent badge in place of the surface badge on session keys and dials", () => {
    const m = tileModel({ ...base, agent: "claude", contextPercent: 38 }, undefined, 0, false, undefined, true);
    expect(m.mark).toEqual({ agent: "claude", surface: "cli" });
    const svg = renderSessionTile(m);
    expect(svg).toContain(badgeOf("claude"));
    expect(svg).not.toContain(">CLI<");
    expect(svg).toContain(">38%<"); // the context label makes room for the badge
    expect(svg).not.toContain("CTX");
    expect(renderSessionDial(m, 0, 1)).toContain(badgeOf("claude"));
    expect(renderSessionTile(tileModel({ ...base, surface: "ide" }, undefined, 0, false, undefined, true))).toContain(badgeOf("kiro"));
    expect(renderSessionTile(tileModel({ ...base, agent: "copilot", surface: "ide" }, undefined, 0, false, undefined, true))).toContain(badgeOf("copilot"));
  });

  it("draw the agent's glyph behind session and decision keys in the tone opposite to the text", () => {
    const glyph = (bg: string, fg: string) => {
      const tone = watermarkTone(bg, fg);
      return `stroke="${tone.color}" stroke-opacity="${tone.opacity}" stroke-width="2.6"`;
    };
    // White text: an engraved, dark glyph. Dark text: a light one. Both stronger than the first 16 %.
    expect(watermarkTone(COLORS.blue, COLORS.white)).toEqual({ color: "#000000", opacity: 0.34 });
    expect(watermarkTone(COLORS.amber, COLORS.ink)).toEqual({ color: COLORS.white, opacity: 0.4 });
    // A dark key: a light glyph, as strong as the text allows.
    expect(watermarkTone(COLORS.slate, COLORS.mist).color).toBe(COLORS.white);
    expect(watermarkTone(COLORS.slate, COLORS.mist).opacity).toBeGreaterThan(0.16);

    const svg = renderSessionTile(tileModel({ ...base, agent: "copilot" }, undefined, 0, false, undefined, true));
    expect(svg).toContain(glyph(COLORS.blue, COLORS.white));
    const amber = renderSessionTile(tileModel({ ...base, agent: "copilot" }, { kind: "may-need-you", since: 0 }, 30_000, false, undefined, true));
    expect(amber).toContain(glyph(COLORS.amber, COLORS.ink));
    expect(renderSessionTile(tileModel(base, undefined, 0, false))).not.toContain('stroke-width="2.6"');
    expect(renderDecision("deny", { ...target, agent: "claude" }, { presentation: false, agents: several })).toContain(glyph(COLORS.red, COLORS.white));
    expect(renderDecision("allow", { ...target, agent: "claude" }, { presentation: false, agents: several })).toContain(glyph(COLORS.green, COLORS.ink));
  });

  it("put the badge on Allow, Deny and the banner, and name the agent's app on Decide in", () => {
    const copilot: DecisionTarget = { ...target, agent: "copilot", surface: "ide" };
    for (const kind of ["allow", "deny", "reason", "ask"] as const) {
      expect(renderDecision(kind, copilot, { presentation: false, agents: several, reason: "Explain your plan first" }), kind).toContain(badgeOf("copilot"));
    }
    expect(renderDecision("ask", copilot, { presentation: false, agents: several })).toContain(">In VS Code<");
    expect(renderDecision("ask", { ...target, agent: "claude" }, { presentation: false, agents: several })).toContain(">In Claude<");
    // The label follows the call even while only that agent was seen.
    expect(renderDecision("ask", { ...target, agent: "claude" }, { presentation: false, agents: ["claude"] })).toContain(">In Claude<");
    expect(renderDecision("ask", { ...target, agent: "claude" }, { presentation: false, agents: ["claude"] })).not.toContain(badgeOf("claude"));
    expect(renderDecision("ask", undefined, { presentation: false, agents: several })).toContain(">In app<");
    expect(renderDecision("allow", undefined, { presentation: false, agents: several })).not.toContain(badgeOf("kiro"));
    expect(decideInLabel(undefined)).toBe("In Kiro");

    const view = { category: "unknown", detail: "rm -rf build", workspace: "shop", waitedMs: 12_000, position: 1, total: 3, agent: "claude" as const, surface: "cli" as const };
    expect(renderRequest(view, 0, 4, false, true)).toContain(badgeOf("claude"));
    expect(renderRequest(view, 1, 4, false, true)).not.toContain(badgeOf("claude"));
    const single = renderRequest(view, 0, 1, false, true);
    expect(single).toContain(badgeOf("claude"));
    expect(single).toContain("waiting 12s · 1/3"); // the count leaves the badge's corner
  });

  it("let Needs you breathe once a second, and hold it lit without motion", () => {
    const m = tileModel(base, { kind: "approval", since: 0, detail: "shell: rm -rf dist", category: "shell" }, 30_000, false);
    const frames = Array.from({ length: 8 }, (_, i) => renderSessionTile(m, i * 125));
    expect(new Set(frames).size).toBe(4); // in and out again: each opacity twice
    expect(renderSessionTile(m, 0)).toBe(renderSessionTile(m, 1000));
    expect(renderSessionTile(m, 0, false)).toBe(renderSessionTile(m, 375, false));
    expect(renderSessionTile(m, 0, false)).toContain('stroke-opacity="0.90" stroke-width="10"');
    // At its brightest the frame is fully white, so it shows on a Mini key.
    expect(frames.some((f) => f.includes('stroke-opacity="1.00" stroke-width="10"'))).toBe(true);
    // Under the text: the frame comes before the workspace name in the markup.
    expect(frames[3]!.indexOf('stroke-width="10"')).toBeLessThan(frames[3]!.indexOf(">&lt;shop&gt;<"));
    expect(renderSessionDial(m, 0, 1, 0)).not.toBe(renderSessionDial(m, 0, 1, 375));
    expect(animates(m)).toBe(true);
    expect(animates({ ...m, state: "done" })).toBe(false);
    // No other state has the frame.
    expect(renderSessionTile({ ...m, state: "working" }, 0)).not.toContain('stroke-width="10"');
  });

  it("say where Decide in handed the call", () => {
    expect(renderFeedback("handed")).toContain(">In Kiro<");
    expect(renderFeedback("handed", "", 1, "In Claude")).toContain(">In Claude<");
  });
});

describe("helpers", () => {
  it("formats durations", () => {
    expect([0, 59_000, 60_000, 3_599_000, 3_900_000].map(formatDuration)).toEqual(["0s", "59s", "1m", "59m", "1h05"]);
  });

  it("merges config files over defaults and ignores wrong types", () => {
    const merged = mergeConfig(DEFAULT_CONFIG, { staleAfterMinutes: "soon", notifications: { minTurnSeconds: 5 }, extra: 1 });
    expect(merged.staleAfterMinutes).toBe(10);
    expect(merged.notifications).toMatchObject({ minTurnSeconds: 5, macos: true, quietHours: "22:00-07:00" });
    expect(merged).not.toHaveProperty("extra");
  });

  it("ships a default config file identical to the built-in defaults", () => {
    const file = JSON.parse(readFileSync(new URL("../config/config.default.json", import.meta.url), "utf8"));
    expect(file).toEqual(DEFAULT_CONFIG);
  });

  it("handles quiet hours that wrap past midnight", () => {
    const at = (h: number, m = 0) => new Date(2026, 0, 1, h, m);
    expect(inQuietHours("22:00-07:00", at(23))).toBe(true);
    expect(inQuietHours("22:00-07:00", at(6, 59))).toBe(true);
    expect(inQuietHours("22:00-07:00", at(7))).toBe(false);
    expect(inQuietHours("12:00-13:00", at(12, 30))).toBe(true);
    expect(inQuietHours("", at(12))).toBe(false);
  });
});
