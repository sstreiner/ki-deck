package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"strings"
)

// The agents kd-hook speaks for (`--agent`). The same keys mean the same on every agent:
// Allow approves the call, Deny blocks it with the deck's reason, "decide in the app" shows
// the agent's own prompt, and Lockdown blocks everything that is not known to be harmless.
const (
	agentKiro    = "kiro"
	agentClaude  = "claude"
	agentCopilot = "copilot"
)

// parseAgent maps an `--agent` value to a known agent; anything else is Kiro, which is what
// every hook file before Claude Code and Copilot support meant.
func parseAgent(value string) string {
	switch value {
	case agentClaude, agentCopilot:
		return value
	}
	return agentKiro
}

// appName is what the agent's own prompt is called in "Decide in ..." reasons.
func appName(agent string) string {
	switch agent {
	case agentClaude:
		return "Claude Code"
	case agentCopilot:
		return "Copilot"
	}
	return "Kiro"
}

// Tool categories. shell, write and mcp are the gate switches; pass is a tool known to be
// harmless (reads, the agent's own bookkeeping), which no gate and no lockdown holds; unknown
// is a tool not in these lists (a newer agent version), held while any gate or lockdown is on.
const (
	catShell   = "shell"
	catWrite   = "write"
	catMCP     = "mcp"
	catPass    = "pass"
	catUnknown = "unknown"
)

// kiroTools: Kiro IDE 1.7.2 and kiro-cli 3.x, from the tool tags in Kiro's code and the tools
// seen in the ledger. shell and write follow Kiro's own `shell` and `write` tags; smart_relocate
// and semantic_rename write files without a tag and are gated as write since the combined hook.
// `memory` is write except its read-only commands (readOnlyCommands). Keep GATE_COVERED in
// src/bridge/tools.ts in step (test/tools-sync.test.ts compares them).
var kiroTools = map[string]string{
	"execute_bash": catShell, "execute_pwsh": catShell, "control_bash_process": catShell, "control_pwsh_process": catShell,
	"get_process_output": catShell, "list_processes": catShell,

	"fs_write": catWrite, "fs_append": catWrite, "str_replace": catWrite, "delete_file": catWrite, "edit_code": catWrite,
	"code": catWrite, "create_artifact": catWrite, "create_task": catWrite, "add_memory": catWrite, "update_memory": catWrite,
	"delete_memory": catWrite, "memory": catWrite, "smart_relocate": catWrite, "semantic_rename": catWrite,
	"open_browser_page": catWrite, "close_browser_page": catWrite, "navigate_page": catWrite, "click_element": catWrite,
	"hover_element": catWrite, "type_in_page": catWrite, "handle_dialog": catWrite,

	"tool_call": catMCP, // calls a deferred MCP tool

	"read_file": catPass, "read_multiple_files": catPass, "read_code": catPass, "grep_search": catPass, "file_search": catPass,
	"list_directory": catPass, "code_index_explore": catPass, "get_diagnostics": catPass, "web_fetch": catPass,
	"remote_web_search": catPass, "disclose_context": catPass, "report_progress": catPass, "update_session_information": catPass,
	"invoke_sub_agent": catPass, "subagent_response": catPass, "tool_load": catPass, "knowledge": catPass, "list_memories": catPass,
	"user_input": catPass, "prework": catPass, "analyze_requirements": catPass, "verify_requirements": catPass,
	"validate_spec_format": catPass, "update_pbt_status": catPass, "switch_to_execution": catPass, "task_get": catPass,
	"task_list": catPass, "task_update": catPass, "c2s_show_component_diagram": catPass, "c2s_show_system_overview": catPass,
	"capture_screenshot": catPass, "screenshot_page": catPass, "read_page": catPass, "list_browser_pages": catPass,
}

// claudeTools: Claude Code 2.1.346 (terminal and VS Code panel), and Copilot's PascalCase hook
// events, which name tools as Claude does (CLAUDE_CODE.md, COPILOT.md section 11.1).
var claudeTools = map[string]string{
	"Bash": catShell, "PowerShell": catShell, "BashOutput": catShell, "KillShell": catShell, "KillBash": catShell,
	"Monitor": catShell, "TaskOutput": catShell, "TaskStop": catShell,

	"Edit": catWrite, "Write": catWrite, "MultiEdit": catWrite, "NotebookEdit": catWrite, "EnterWorktree": catWrite,
	"ExitWorktree": catWrite,

	"ListMcpResourcesTool": catMCP, "ReadMcpResourceTool": catMCP,

	"Read": catPass, "Grep": catPass, "Glob": catPass, "LS": catPass, "NotebookRead": catPass, "WebFetch": catPass,
	"WebSearch": catPass, "TodoWrite": catPass, "TodoRead": catPass, "Task": catPass, "Agent": catPass, "TaskCreate": catPass,
	"TaskGet": catPass, "TaskUpdate": catPass, "TaskList": catPass, "AskUserQuestion": catPass, "ExitPlanMode": catPass,
	"EnterPlanMode": catPass, "ToolSearch": catPass, "Skill": catPass, "SlashCommand": catPass, "ListAgents": catPass,
	"SendMessage": catPass, "PushNotification": catPass, "ScheduleWakeup": catPass, "McpTaskCheck": catPass,
	"ReportFindings": catPass,
}

// copilotTools: Copilot's own tool names, for tools its PascalCase events do not map to Claude's
// names (seen: tool_search_tool), and in case a hook file uses the camelCase events.
var copilotTools = map[string]string{
	"bash": catShell, "powershell": catShell, "read_bash": catShell, "write_bash": catShell, "stop_bash": catShell,
	"list_bash": catShell,

	"create": catWrite, "edit": catWrite, "str_replace_editor": catWrite, "apply_patch": catWrite,

	"view": catPass, "grep": catPass, "glob": catPass, "web_fetch": catPass, "web_search": catPass,
	"tool_search_tool": catPass, "report_intent": catPass, "think": catPass,
}

// claudeAsksItself: Claude Code tools whose prompt is a question rather than a permission: Claude's
// own multiple choice (AskUserQuestion). Its answer goes back as the tool's input (the option
// picked), which the deck cannot give (an Allow without it fails, a Deny refuses the question),
// so its PermissionRequest is reported, never held. Keep CLAUDE_ASKS_ITSELF in
// src/bridge/gates.ts in step. Claude's plan (ExitPlanMode) is held: Allow approves it by
// handing the plan back unchanged (echoesInput).
var claudeAsksItself = map[string]bool{"AskUserQuestion": true}

// echoesInput: Claude Code tools whose Allow from a PermissionRequest hook must carry the tool's
// input as updatedInput (Claude Code's hooks reference: ExitPlanMode "needs this field"). The
// input is handed back as it came, with the plan Claude Code put into it.
var echoesInput = map[string]bool{"ExitPlanMode": true}

// readOnlyCommands: operations of a gated tool that only read, so no gate holds them.
var readOnlyCommands = map[string]map[string]bool{
	"memory": {"list": true, "get": true},
}

// toolCategory says how the gates treat one tool call of this agent.
func toolCategory(agent, tool string, input json.RawMessage) string {
	var cat string
	var ok bool
	switch agent {
	case agentClaude:
		if strings.HasPrefix(tool, "mcp__") {
			return catMCP
		}
		cat, ok = claudeTools[tool]
	case agentCopilot:
		if strings.HasPrefix(tool, "mcp__") {
			return catMCP
		}
		if cat, ok = claudeTools[tool]; !ok {
			cat, ok = copilotTools[tool]
		}
	default:
		if strings.HasPrefix(tool, "mcp_") {
			return catMCP
		}
		cat, ok = kiroTools[tool]
	}
	if !ok {
		return catUnknown
	}
	if reads := readOnlyCommands[tool]; reads != nil {
		var in struct {
			Command string `json:"command"`
		}
		if json.Unmarshal(input, &in) == nil && reads[in.Command] {
			return catPass
		}
	}
	return cat
}

// A decision for the agent. "none" leaves the call to the agent's own rules.
type decision struct {
	kind   string // "allow", "deny", "ask" or "none"
	reason string
}

// answer writes the decision in the agent's own hook format and returns the exit code.
//
//	Kiro:    allow and ask as hookSpecificOutput JSON, deny as exit 2 with the reason on stderr
//	Claude:  hookSpecificOutput JSON with hookEventName for all three, exit 0
//	Copilot: top-level JSON for all three, exit 0: any other exit code or a crash denies the call
func answer(out, errOut io.Writer, agent string, d decision) int {
	if d.kind == "none" {
		return 0
	}
	if agent == agentKiro && d.kind == "deny" {
		fmt.Fprintln(errOut, d.reason)
		return 2
	}
	fields := map[string]string{"permissionDecision": d.kind}
	if d.reason != "" {
		fields["permissionDecisionReason"] = d.reason
	}
	var doc any = fields
	switch agent {
	case agentClaude:
		fields["hookEventName"] = "PreToolUse"
		doc = map[string]any{"hookSpecificOutput": fields}
	case agentKiro:
		doc = map[string]any{"hookSpecificOutput": fields}
	}
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	enc.Encode(doc)
	out.Write(buf.Bytes())
	return 0
}

// answerPermission writes a decision for Claude Code's PermissionRequest hook, which has its own
// format: hookSpecificOutput.decision.behavior "allow", or "deny" with the reason as its
// message. Anything else prints nothing, so Claude Code's own prompt decides. Always exit 0:
// Claude Code reads no exit code as a decision on this event.
func answerPermission(out io.Writer, d decision, updatedInput json.RawMessage) int {
	if d.kind != "allow" && d.kind != "deny" {
		return 0
	}
	verdict := map[string]any{"behavior": d.kind}
	if d.kind == "deny" && d.reason != "" {
		verdict["message"] = d.reason
	}
	if d.kind == "allow" && len(updatedInput) > 0 && json.Valid(updatedInput) {
		verdict["updatedInput"] = updatedInput
	}
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	enc.Encode(map[string]any{"hookSpecificOutput": map[string]any{"hookEventName": "PermissionRequest", "decision": verdict}})
	out.Write(buf.Bytes())
	return 0
}

// bridgeDecision reads the bridge's answer to a gate request: 200 without a body allows, 200
// with Kiro's "ask" document asks, 403 denies with the body as the reason. Anything else, or an
// answer it cannot read, asks: unclear never means allow.
func bridgeDecision(status int, body []byte, agent string) decision {
	switch status {
	case 200:
		if len(bytes.TrimSpace(body)) == 0 {
			return decision{kind: "allow"}
		}
		var doc struct {
			HookSpecificOutput struct {
				PermissionDecision       string `json:"permissionDecision"`
				PermissionDecisionReason string `json:"permissionDecisionReason"`
			} `json:"hookSpecificOutput"`
		}
		reason := "Stream Deck answered something unexpected. Decide in " + appName(agent) + "."
		if json.Unmarshal(body, &doc) == nil && doc.HookSpecificOutput.PermissionDecisionReason != "" {
			reason = doc.HookSpecificOutput.PermissionDecisionReason
		}
		return decision{kind: "ask", reason: reason}
	case 403:
		reason := strings.TrimSpace(string(body))
		if reason == "" {
			reason = "Denied on Stream Deck." // Copilot requires a reason with every deny
		}
		return decision{kind: "deny", reason: reason}
	}
	return decision{kind: "ask", reason: fmt.Sprintf("Stream Deck did not answer (HTTP %03d). Decide in %s.", status, appName(agent))}
}
