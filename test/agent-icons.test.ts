// The user's own agent glyphs (config.json `agentIcons`): only filled paths and the viewBox are
// read from a file, and a file that would draw wrong keeps ki-deck's own glyph.

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { Bridge, bridgePaths } from "../src/bridge";
import { customGlyph, drawGlyph, parseGlyph, setAgentGlyphs } from "../src/render/agent-icons";
import type { Session } from "../src/bridge/sessions";
import { renderSessionTile, tileModel } from "../src/render/tiles";

// A made-up mark: a square with a square hole, and a dot.
const MARK = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48" fill="#123456"><title>Test</title><path fill-rule="evenodd" d="M4 4h40v40H4Z M14 14h20v20H14Z"/><path d="M24 20a4 4 0 1 0 0 8 4 4 0 1 0 0-8Z"/></svg>`;

describe("parseGlyph", () => {
  it("reads the viewBox and the filled paths, with their fill rule", () => {
    const result = parseGlyph(MARK);
    expect(result).toEqual({
      glyph: {
        box: [0, 0, 48, 48],
        paths: [
          { d: "M4 4h40v40H4Z M14 14h20v20H14Z", evenOdd: true },
          { d: "M24 20a4 4 0 1 0 0 8 4 4 0 1 0 0-8Z", evenOdd: false },
        ],
      },
    });
  });

  it("skips invisible frames and keeps shapes inside <defs> out", () => {
    const svg = `<svg viewBox="0 0 24 24"><defs><clipPath id="c"><rect width="24" height="24"/></clipPath></defs><path d="M0 0h24v24H0z" fill="none"/><path d="M2 2h20v20H2Z"/></svg>`;
    expect(parseGlyph(svg)).toEqual({ glyph: { box: [0, 0, 24, 24], paths: [{ d: "M2 2h20v20H2Z", evenOdd: false }] } });
  });

  it("refuses files it would draw wrong", () => {
    const wrong = (svg: string) => ("error" in parseGlyph(svg) ? (parseGlyph(svg) as { error: string }).error : "");
    expect(wrong(`<svg viewBox="0 0 24 24"><g transform="scale(2)"><path d="M1 1h2v2H1Z"/></g></svg>`)).toBe("uses transforms");
    expect(wrong(`<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="5"/></svg>`)).toContain("<circle>");
    expect(wrong(`<svg viewBox="0 0 24 24" fill="none" stroke="#000"><path d="M4 12h16"/></svg>`)).toContain("no filled paths");
    expect(wrong(`<svg viewBox="0 0 24 24"><path clip-path="url(#c)" d="M1 1h2v2H1Z"/></svg>`)).toBe("uses clip paths or masks");
    expect(wrong(`<svg><path d="M1 1h2v2H1Z"/></svg>`)).toBe("no usable viewBox");
    expect(wrong(`<svg viewBox="0 0 0 24"><path d="M1 1h2v2H1Z"/></svg>`)).toBe("no usable viewBox");
    expect(wrong("not svg")).toBe("no <svg> element");
    expect(wrong(`<svg viewBox="0 0 24 24"><path d="M1 1${" L2 2".repeat(14_000)}"/></svg>`)).toBe("larger than 64 KB");
  });

  it("lets nothing but path data through", () => {
    expect(parseGlyph(`<svg viewBox="0 0 24 24"><path d="M1 1h2 &amp; url(#x)"/></svg>`)).toEqual({ error: "path data it cannot read" });
    // Markup that breaks out of the attribute never forms path data.
    const sneaky = `<svg viewBox="0 0 24 24"><path d="M1 1h2&quot;/><script>alert(1)</script>"/></svg>`;
    expect(parseGlyph(sneaky)).not.toHaveProperty("glyph");
    expect(parseGlyph(`<svg viewBox="0 0 24 24"><path d='M1 1h2v2H1Z' onload="x()"/></svg>`)).toEqual({ glyph: { box: [0, 0, 24, 24], paths: [{ d: "M1 1h2v2H1Z", evenOdd: false }] } });
  });

  it("fits a glyph into a square, centered", () => {
    const result = parseGlyph(MARK);
    if (!("glyph" in result)) throw new Error(result.error);
    const svg = drawGlyph(result.glyph, 50, 50, 24, "#ffffff", 0.5);
    expect(svg).toContain('transform="translate(38.00 38.00) scale(0.5000)"');
    expect(svg).toContain('fill="#ffffff" fill-opacity="0.5" fill-rule="evenodd"');
    expect(svg).not.toContain("<title>");
  });
});

describe("agent glyphs from config.json", () => {
  const home = mkdtempSync(join(tmpdir(), "sdk-icons-"));
  const paths = bridgePaths(home);
  const warnings: string[] = [];
  const logger = { debug: () => undefined, info: () => undefined, warn: (m: string) => void warnings.push(m), error: () => undefined };

  afterAll(() => {
    setAgentGlyphs({});
    rmSync(home, { recursive: true, force: true });
  });

  it("draws the user's file instead of ki-deck's glyph, and keeps its own for a file it cannot use", async () => {
    writeFileSync(join(home, "mark.svg"), MARK);
    writeFileSync(join(home, "outline.svg"), `<svg viewBox="0 0 24 24" fill="none" stroke="#000"><path d="M4 12h16"/></svg>`);
    writeFileSync(paths.config, JSON.stringify({ agentIcons: { claude: join(home, "mark.svg"), copilot: join(home, "outline.svg"), kiro: join(home, "missing.svg") } }));
    const bridge = new Bridge({ version: "test", logger, paths, bins: {}, isAlive: () => true, platform: "darwin", tickMs: 60_000 });
    await bridge.start();
    try {
      expect(customGlyph("claude")?.paths).toHaveLength(2);
      expect(customGlyph("copilot")).toBeUndefined();
      expect(customGlyph("kiro")).toBeUndefined();
      expect(warnings.some((w) => w.includes("agentIcons.copilot") && w.includes("no filled paths"))).toBe(true);
      expect(warnings.some((w) => w.includes("agentIcons.kiro") && w.includes("cannot read"))).toBe(true);

      const s: Session = {
        id: "c1",
        agent: "claude",
        cwd: "/x/shop",
        workspace: "shop",
        surface: "cli",
        origin: { bundle: "", term: "", termSession: "", tmuxPane: "", tty: "" },
        state: "idle",
        firstSeen: 0,
        lastEvent: 0,
        activeAt: 0,
        pending: [],
        compacting: false,
        counts: { prompts: 0, tools: 0, turns: 0 },
        acknowledged: true,
      };
      const tile = renderSessionTile(tileModel(s, undefined, 0, false, undefined, true));
      expect(tile).toContain('d="M24 20a4 4 0 1 0 0 8 4 4 0 1 0 0-8Z"');
      expect(tile).toContain('fill-rule="evenodd"');
    } finally {
      await bridge.stop();
    }
  });

  it("reads them again when config.json changes", async () => {
    writeFileSync(paths.config, JSON.stringify({ agentIcons: { claude: join(home, "mark.svg") } }));
    const bridge = new Bridge({ version: "test", logger, paths, bins: {}, isAlive: () => true, platform: "darwin", tickMs: 20 });
    await bridge.start();
    try {
      expect(customGlyph("claude")).toBeDefined();
      writeFileSync(paths.config, JSON.stringify({ agentIcons: { claude: "" } }));
      // ConfigStore polls the file every 2 s.
      await vi.waitFor(() => expect(customGlyph("claude")).toBeUndefined(), { timeout: 6000, interval: 100 });
    } finally {
      await bridge.stop();
    }
  });
});
