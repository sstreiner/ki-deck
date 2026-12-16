import { homedir } from "node:os";
import { describe, expect, it } from "vitest";
import { categorize, describe as describeCall, gateCategory, readsOnly, redact, summarize } from "../src/bridge/tools";

describe("gateCategory (which tools Kiro's gate hooks run for)", () => {
  it.each([
    ["execute_bash", "shell"],
    ["control_bash_process", "shell"],
    ["get_process_output", "shell"],
    ["list_processes", "shell"], // tagged `shell` since Kiro IDE 1.6.8 (checked live)
    ["fs_write", "write"],
    ["str_replace", "write"],
    ["delete_file", "write"],
    ["edit_code", "write"], // new in Kiro IDE 1.6.8, tagged `write`
    ["create_artifact", "write"],
    ["add_memory", "write"],
    ["memory", "write"], // no write tag; kd-hook's list gates it (hooks/kd-hook/agents.go), list and get pass
    ["mcp_postgres_query", "mcp"],
    ["smart_relocate", undefined], // checked live: Kiro runs no gate hook for these
    ["semantic_rename", undefined],
    ["semantic_rename", undefined],
    ["read_file", undefined],
    ["web_fetch", undefined],
  ])("%s -> %s", (name, gate) => {
    expect(gateCategory(name)).toBe(gate);
  });
});

describe("readsOnly (gated calls that pass to Kiro's own rules)", () => {
  it.each([
    ["memory", { command: "list" }, true],
    ["memory", { command: "get", title: "release-rules" }, true],
    ["memory", { command: "add" }, false],
    ["memory", { command: "update" }, false],
    ["memory", { command: "delete" }, false],
    ["memory", { command: "purge" }, false], // unknown: held like a write
    ["memory", {}, false],
    ["memory", "list", false],
    ["execute_bash", { command: "list" }, false], // only the tools in the table
  ])("%s %j -> %s", (name, input, expected) => {
    expect(readsOnly(name, input)).toBe(expected);
  });
});

describe("describe (the whole request, for the banner)", () => {
  it("keeps every line of a command, redacted", () => {
    expect(describeCall("execute_bash", { command: "cd app &&\n  TOKEN=abc123 npm   publish" })).toBe("cd app && ⏎ TOKEN=••• npm publish");
  });

  it("shows the full path, with ~ for home", () => {
    expect(describeCall("fs_write", { path: `${homedir()}/code/shop/src/index.ts`, text: "x" })).toBe("~/code/shop/src/index.ts");
  });

  it("shows other tools with their input, and clips long text", () => {
    expect(describeCall("mcp_db_query", { sql: "select 1" })).toBe('mcp_db_query {"sql":"select 1"}');
    const long = describeCall("execute_bash", { command: "echo hi ".repeat(100) }, 20);
    expect(long).toHaveLength(20);
    expect(long.endsWith("…")).toBe(true);
  });
});

describe("categorize", () => {
  it.each([
    ["execute_bash", "shell"],
    ["shell", "shell"],
    ["control_bash_process", "shell"],
    ["fs_write", "write"],
    ["str_replace", "write"],
    ["fs_append", "write"],
    ["delete_file", "write"],
    ["smart_relocate", "write"],
    ["read_file", "read"],
    ["grep_search", "read"],
    ["file_search", "read"],
    ["list_directory", "read"],
    ["web_fetch", "web"],
    ["remote_web_search", "web"],
    ["mcp_postgres_query", "mcp"],
    ["invoke_sub_agent", "other"],
  ])("%s is %s", (name, category) => {
    expect(categorize(name)).toBe(category);
  });
});

describe("Claude's own questions and plans", () => {
  const questions = {
    questions: [
      { question: "Which framework?", header: "Framework", options: [{ label: "React" }, { label: "Vue" }], multiSelect: false },
      { question: "Which database?", header: "Database", options: [{ label: "Postgres" }, { label: "SQLite" }] },
    ],
  };

  it("names what Claude asks: the first question's label on keys, every question and its options in the banner", () => {
    expect(categorize("AskUserQuestion")).toBe("question");
    expect(summarize("AskUserQuestion", questions)).toBe("Framework +1");
    expect(describeCall("AskUserQuestion", questions)).toBe("Which framework? React / Vue ⏎ Which database? Postgres / SQLite");
    expect(summarize("AskUserQuestion", { questions: [{ question: "Ship it?" }] })).toBe("Ship it?");
    expect(summarize("AskUserQuestion", {})).toBe("AskUserQuestion");
  });

  it("names a plan by its heading, and shows its lines without Markdown, credentials masked", () => {
    const plan = { plan: "Some intro\n\n## Rotate the **API** key\n- set token=abc123secretvalue in `.env`\n- restart", planFilePath: "/x/plan.md" };
    expect(categorize("ExitPlanMode")).toBe("plan");
    expect(summarize("ExitPlanMode", plan)).toBe("Rotate the API key");
    expect(describeCall("ExitPlanMode", plan)).toBe("Some intro ⏎ Rotate the API key ⏎ set token=••• in .env ⏎ restart");
    expect(summarize("ExitPlanMode", { plan: "Just do it" })).toBe("Just do it");
    // Seen live: Claude titles its plan "Plan: …", and the keys put "plan:" in front already.
    expect(summarize("ExitPlanMode", { plan: "# Plan: Optional name argument for greet.sh\n1. Read $1" })).toBe("Optional name argument for greet.sh");
    expect(summarize("ExitPlanMode", { plan: "## Plan\n1. Read $1" })).toBe("Plan");
    expect(summarize("ExitPlanMode", {})).toBe("ExitPlanMode");
  });
});

describe("summarize", () => {
  it("uses the first line of a command", () => {
    expect(summarize("execute_bash", { command: "npm test\necho done" })).toBe("npm test");
  });

  it("shortens paths to parent/name", () => {
    expect(summarize("fs_write", { path: "/Users/me/project/src/index.ts", text: "..." })).toBe("src/index.ts");
  });

  it("falls back to the tool name", () => {
    expect(summarize("invoke_sub_agent", { prompt: "x" })).toBe("invoke_sub_agent");
    expect(summarize("tool", "not an object")).toBe("tool");
  });
});

describe("redact", () => {
  it("masks credential shapes", () => {
    expect(redact("curl -H 'Authorization: Bearer abc.def' x")).toBe("curl -H 'Authorization: Bearer •••' x");
    expect(redact("export API_KEY=supersecret")).toBe("export API_KEY=•••");
    expect(redact("gh auth login --with-token ghp_abcdefghijklmnop1234")).toBe("gh auth login --with-token •••");
    expect(redact("echo AKIAABCDEFGHIJKLMNOP")).toBe("echo •••");
  });

  it("leaves ordinary commands alone", () => {
    expect(redact("git status --short")).toBe("git status --short");
  });
});

describe("Copilot's file edits (the patch text is the whole input)", () => {
  const patch = "*** Begin Patch\n*** Add File: src/notes/c1-probe.txt\n+probe\n*** Update File: README.md\n@@\n-a\n+b\n*** End Patch\n";

  it("summarizes the first file and how many more", () => {
    expect(summarize("Edit", patch)).toBe("notes/c1-probe.txt +1");
    expect(summarize("Edit", "*** Begin Patch\n*** Delete File: old.txt\n*** End Patch\n")).toBe("old.txt");
  });

  it("describes every file for the request banner", () => {
    expect(describeCall("Edit", patch)).toBe("src/notes/c1-probe.txt ⏎ README.md");
  });

  it("falls back to the tool name for other text", () => {
    expect(summarize("Edit", "no patch here")).toBe("Edit");
  });
});
