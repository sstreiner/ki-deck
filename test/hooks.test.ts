// The hook file Kiro reads (hooks/ki-deck.json): its shape, its order, and which tools its gate
// matchers catch under Kiro's matcher rule.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

interface Hook {
  name: string;
  trigger: string;
  matcher?: string;
  timeout: number;
  action: { type: string; command: string };
}

const file = JSON.parse(readFileSync(join(import.meta.dirname, "..", "hooks", "ki-deck.json"), "utf8")) as { version: string; hooks: Hook[] };
const byName = (name: string): Hook => file.hooks.find((h) => h.name === name)!;

/**
 * Kiro's matcher rule for PreToolUse (compileMatcher and hookMatchesTrigger, read in Kiro IDE
 * 1.6.42 and kiro-cli 3.8.2): a matcher without any of \ ^ $ ( ) [ ] { } | + matches a tool's ID
 * or one of its tags, and is also tried as a regular expression on the tool's ID. A matcher with
 * one of them is only that regular expression.
 */
function kiroMatches(matcher: string, tool: { id: string; tags: string[] }): boolean {
  const plain = !/[\\^$()[\]{}|+]/.test(matcher);
  if (plain && (tool.id === matcher || tool.tags.includes(matcher))) return true;
  return new RegExp(matcher).test(tool.id);
}

// Tags as Kiro IDE 1.6.42 declares them.
const memory = { id: "memory", tags: ["builtin", "context"] };
const addMemory = { id: "add_memory", tags: ["write", "builtin"] };
const fsWrite = { id: "fs_write", tags: ["write", "builtin"] };
const readFile = { id: "read_file", tags: ["read", "builtin"] };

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

  it("reports a tool's start before any gate hook runs for it (UNGATED relies on that order)", () => {
    const pre = file.hooks.filter((h) => h.trigger === "PreToolUse").map((h) => h.name);
    expect(pre[0]).toBe("ki-deck tool start");
    expect(pre.slice(1)).toEqual(["ki-deck gate shell", "ki-deck gate write", "ki-deck gate mcp", "ki-deck gate memory"]);
  });

  it("gates Kiro's memory tool, which the write matcher misses, with the write gate", () => {
    const write = byName("ki-deck gate write").matcher!;
    const gate = byName("ki-deck gate memory");
    expect(gate.action.command).toMatch(/kd-hook" gate write$/);
    expect(kiroMatches(write, memory)).toBe(false); // why the hook exists
    expect(kiroMatches(gate.matcher!, memory)).toBe(true);
    // Anchored: a plain `memory` would also run for add_memory, which the write gate already
    // holds, and ask the deck twice for one call.
    expect(kiroMatches(gate.matcher!, addMemory)).toBe(false);
    expect(kiroMatches("memory", addMemory)).toBe(true);
    expect(kiroMatches(gate.matcher!, fsWrite)).toBe(false);
    expect(kiroMatches(gate.matcher!, readFile)).toBe(false);
  });
});
