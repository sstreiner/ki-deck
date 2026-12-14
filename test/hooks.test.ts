// The hook file Kiro reads (hooks/ki-deck.json): its shape, and the one combined PreToolUse hook.
//
// Until the combined hook, the file had a "tool start" observer plus gate hooks matched by Kiro's
// tool tags (`shell`, `write`, `@mcp`, and `^memory$` for the untagged memory tool). Hook events
// carry no tags, so the combined hook takes each tool's category from kd-hook's own lists
// (hooks/kd-hook/agents.go), the same way for Kiro, Claude Code and Copilot; test/pretool.test.ts
// keeps the Kiro list in step with the bridge's.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { windowsHookFile } from "../scripts/install/core.mjs";

interface Hook {
  name: string;
  trigger: string;
  matcher?: string;
  timeout: number;
  action: { type: string; command: string };
}

const json = readFileSync(join(import.meta.dirname, "..", "hooks", "ki-deck.json"), "utf8");
const file = JSON.parse(json) as { version: string; hooks: Hook[] };

describe("hooks/ki-deck.json", () => {
  it("has what Kiro's schema requires on every hook (a file that fails it is dropped whole)", () => {
    expect(file.version).toBe("v1");
    for (const h of file.hooks) {
      expect(h.name).toMatch(/^ki-deck /);
      expect(h.trigger).toMatch(/^[A-Z][A-Za-z]+$/);
      expect(h.action).toMatchObject({ type: "command", command: expect.stringContaining("/.ki-deck/bin/kd-hook\" ") });
      expect(h.timeout).toBeGreaterThan(0);
    }
    expect(new Set(file.hooks.map((h) => h.name)).size).toBe(file.hooks.length);
  });

  it("runs one combined hook for every tool call, which reports it and holds it when gated", () => {
    const pre = file.hooks.filter((h) => h.trigger === "PreToolUse");
    expect(pre).toHaveLength(1);
    expect(pre[0]).toMatchObject({ name: "ki-deck tool call", timeout: 600 }); // kd-hook answers at 590 s
    expect(pre[0]!.matcher).toBeUndefined(); // every tool: the category comes from kd-hook's list
    expect(pre[0]!.action.command).toMatch(/kd-hook" pretool --agent kiro$/);
  });

  it("only reports every other event", () => {
    for (const h of file.hooks.filter((x) => x.trigger !== "PreToolUse")) {
      expect([h.name, h.action.command]).toEqual([h.name, expect.stringMatching(/kd-hook" observe$/)]);
      expect(h.timeout).toBeLessThanOrEqual(3);
    }
  });

  it("names kd-hook.exe on Windows, the combined hook included", () => {
    const win = JSON.parse(windowsHookFile(json, "C:\\Users\\me\\.ki-deck", "C:\\Users\\me")) as typeof file;
    expect(win.hooks.find((h) => h.trigger === "PreToolUse")!.action.command).toBe('"%USERPROFILE%\\.ki-deck\\bin\\kd-hook.exe" pretool --agent kiro');
  });
});
