// Stream Deck companion for Kiro IDE. Runs in every Kiro window, and from 0.11.0 in VS Code too.
//
// It connects to the window's agent hub as an observer, so it sees every permission request
// Kiro shows with the full question. Each one is handed to the plugin's bridge over the private
// Unix socket; when a key on the deck decides, the companion answers that exact call with
// `_kiro/permission/respond`, as Kiro's own dialog would. If the bridge is unreachable, or the
// deck chooses "Decide in Kiro", it answers nothing and Kiro's dialog works exactly as before.
//
// It also reports how full each chat's context window is (context.ts), and holds a command
// stream from the bridge open, so pressing a Session key shows that chat (or the integrated
// terminal kiro-cli runs in) in this window.
//
// In an untrusted folder it does nothing but wait for trust (`untrustedWorkspaces: limited`).
// Kiro decides once, when a window's agent starts, whether that window runs hooks, so a folder
// trusted after its window opened runs none until the window reloads; the companion offers it.
//
// In VS Code it does one thing: it reads GitHub Copilot's limits for the Usage key with VS Code's
// own GitHub sign-in (copilot.ts), once the user allowed it, so the deck needs no gh for them. It
// opens the bridge's command stream for that alone; no agent hub, no context use, no trace.

import { execFile } from "node:child_process";
import { appendFile, mkdir, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import * as vscode from "vscode";
import { bridgeEndpoint, bridgeKeyFile } from "../bridge/endpoint";
import { optionOf, type PermissionAsk } from "./ask";
import { BridgeLink, NOT_OUR_BRIDGE, type CompanionCommand } from "./bridge-link";
import { ContextPoller } from "./context";
import { HubClient, pickEndpoint, type Endpoint, type HubEvents } from "./hub";
import { COPILOT_EXTENSIONS, GITHUB_SCOPES, readCopilotQuota } from "./copilot";
import { newerInstalled } from "./update";

/** Must equal extension/package.json "version" (a test checks). Traced at start for `doctor`. */
export const VERSION = "0.11.0";
const EXTENSION_ID = "sstreiner.ki-deck-companion";
/** Kiro's agent extension, which starts each window's agent (and decides then whether hooks run). */
const KIRO_AGENT_ID = "kiro.kiroAgent";
const BASE = process.env.KI_DECK_HOME || join(homedir(), ".ki-deck");
const TRACE = join(BASE, "run", `companion-${process.pid}.jsonl`);
const RETRY_MS = 5000;
/** How often the window looks for a newer installed companion (install.sh updates it in place). */
const UPDATE_CHECK_MS = 60_000;

/** A bridge without the command stream (plugin before 0.8.0) is asked again this rarely. */
const OLD_BRIDGE_RETRY_MS = 60_000;
/** globalState: the user said "Not now" to reading Copilot's limits with their GitHub sign-in. */
const COPILOT_DECLINED = "copilotUsage.declined";

const link = new BridgeLink(bridgeEndpoint(BASE), bridgeKeyFile(BASE));

let hub: HubClient | undefined;
let endpoint: Endpoint | undefined;
let retry: ReturnType<typeof setTimeout> | undefined;
let commandsRetry: ReturnType<typeof setTimeout> | undefined;
let closeCommands: (() => void) | undefined;
let commandsOpen = false;
/** The last stream attempt met a pipe that did not prove it is this user's bridge. */
let refusedForeign = false;
let updateTimer: ReturnType<typeof setInterval> | undefined;
let offeredReload: string | undefined;
let stopped = false;
let output: vscode.OutputChannel;
/** "vscode" in VS Code (and any editor but Kiro): it only reads Copilot's limits there. */
let app: "kiro" | "vscode" = "kiro";
let globalState: vscode.Memento | undefined;
/** The "Allow / Not now" question is open in this window. */
let askingCopilot = false;
/** VS Code was asked once to offer the sign-in in its Accounts menu. */
let accountsOffered = false;
/** The last Copilot failure, logged once until it changes or a read succeeds. */
let copilotError: string | undefined;

/** Context use over short-lived hub connections that ask and leave (see context.ts). */
const contexts = new ContextPoller({
  open: async () => {
    if (!endpoint) return undefined;
    const client = new HubClient(endpoint, { name: "ki-deck-context", version: VERSION }, QUIET);
    try {
      await client.connect();
      return client;
    } catch {
      client.close();
      return undefined;
    }
  },
  report: (sessionId, percent) => link.context(process.pid, sessionId, percent),
  active: () => commandsOpen, // no bridge (or one before 0.8.0): nobody to tell
});

/** Events of a short-lived connection: everything it receives meanwhile is ignored. */
const QUIET: HubEvents = { ask: () => undefined, resolved: () => undefined, sessions: () => undefined, message: () => undefined, closed: () => undefined };

export function activate(context: vscode.ExtensionContext): void {
  output = vscode.window.createOutputChannel("ki-deck");
  context.subscriptions.push(output, { dispose: () => stop() });
  if (!inKiro()) {
    app = "vscode";
    log(`companion ${VERSION} started in ${vscode.env.appName} (pid ${process.pid}): it reads Copilot's limits for the Stream Deck`);
    return startInVsCode(context);
  }
  log(`companion ${VERSION} started (pid ${process.pid}); trace: ${TRACE}`);
  void trace({ event: "started", version: VERSION, pid: process.pid, trusted: vscode.workspace.isTrusted });
  if (vscode.workspace.isTrusted) return start(context);

  // Kiro runs no hooks in an untrusted folder, and the companion stays out of it too.
  log("this folder is not trusted: waiting until it is (Kiro runs no hooks here)");
  let granted = false;
  context.subscriptions.push(
    vscode.workspace.onDidGrantWorkspaceTrust(() => {
      if (granted || stopped) return;
      granted = true;
      start(context);
      void offerTrustReload();
    }),
  );
}

/** Kiro: its own URI scheme, or its agent extension (a renamed build keeps that). */
function inKiro(): boolean {
  return vscode.env.uriScheme === "kiro" || vscode.extensions.getExtension(KIRO_AGENT_ID) !== undefined;
}

/** Everything the companion does in a trusted Kiro window. */
function start(context: vscode.ExtensionContext): void {
  void connect();
  openCommands();
  // The bridge routes Session keys by workspace folder, so it needs the current ones.
  context.subscriptions.push(vscode.workspace.onDidChangeWorkspaceFolders(() => reopenCommands()));
  watchForUpdates(context);
}

/**
 * VS Code: only the command stream, for `copilot-usage`. Trusted or not, as it reads no folder.
 * A sign-in allowed later (in the Accounts menu, say) reconnects, and the bridge reads at once.
 */
function startInVsCode(context: vscode.ExtensionContext): void {
  globalState = context.globalState;
  openCommands();
  context.subscriptions.push(
    vscode.authentication.onDidChangeSessions((e) => {
      // While the question is open, its own "Allow" reconnects once VS Code's dialog is done.
      if (e.provider.id === "github" && copilotError !== undefined && !askingCopilot) void signedInSince();
    }),
  );
  watchForUpdates(context);
}

function watchForUpdates(context: vscode.ExtensionContext): void {
  const extensionsDir = dirname(context.extensionPath);
  updateTimer = setInterval(() => void offerReload(extensionsDir), UPDATE_CHECK_MS);
  void offerReload(extensionsDir);
}

export function deactivate(): void {
  stop();
}

function stop(): void {
  stopped = true;
  clearTimeout(retry);
  clearTimeout(commandsRetry);
  clearInterval(updateTimer);
  contexts.stop();
  closeCommands?.();
  link.close();
  hub?.close();
}

/**
 * The bridge's command stream for this window. It reconnects whenever the bridge restarts (with
 * Stream Deck), and then reports every chat's context again, since the bridge forgot it.
 */
function openCommands(): void {
  if (stopped) return;
  // A VS Code window tells the bridge no folders: it never receives a session's commands.
  const folders = app === "kiro" ? (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath) : [];
  let opened = false;
  closeCommands = link.commands(
    app === "kiro"
      ? { pid: process.pid, version: VERSION, folders, features: ["usage", "claude-session"] }
      : { pid: process.pid, version: VERSION, folders, features: ["copilot-usage"], app: "vscode" },
    {
      onOpen: () => {
        opened = true;
        commandsOpen = true;
        log("connected to the Stream Deck bridge");
        if (app === "kiro") contexts.resend();
      },
      onCommand: (command) => void runCommand(command),
      onClose: (reason) => {
        closeCommands = undefined;
        commandsOpen = false;
        if (opened) log(`bridge stream ended: ${reason}`);
        // Another user's pipe, once per streak: the trace shows it, and the retries stay quiet.
        if (reason === NOT_OUR_BRIDGE && !refusedForeign) void trace({ event: "refused", reason });
        refusedForeign = reason === NOT_OUR_BRIDGE;
        if (!stopped) commandsRetry = setTimeout(openCommands, reason.startsWith("bridge answered 404") ? OLD_BRIDGE_RETRY_MS : RETRY_MS);
      },
    },
  );
}

/** Opens the stream again at once, with the window's current folders. */
function reopenCommands(): void {
  clearTimeout(commandsRetry);
  closeCommands?.(); // closing from our side reports nothing, so no retry is pending
  closeCommands = undefined;
  commandsOpen = false;
  openCommands();
}

/** A command from the Stream Deck bridge for this Kiro window. */
async function runCommand(command: CompanionCommand): Promise<void> {
  if (command.kind === "copilot-usage") return reportCopilotUsage(command.requestId, command.ask === true);
  if (app !== "kiro") return; // the bridge sends a VS Code window nothing else
  try {
    if (command.kind === "focus") {
      // Kiro's own command: switches the chat panel to that chat, as picking it from the history does.
      await vscode.commands.executeCommand("kiroAgent.viewSession", command.sessionId);
      log(`SHOW chat ${command.sessionId}`);
      contexts.refresh(command.sessionId); // a chat idle since this window loaded has no value yet
      return;
    }
    if (command.kind === "terminal") {
      const shown = await showTerminal(command.tty, command.pids ?? []);
      log(`SHOW terminal ${terminalLabel(command)}${shown ? "" : ": no terminal of this window runs it"}`);
      return;
    }
    if (command.kind === "usage") return await reportUsage(command.requestId);
    if (command.kind === "claude-session") return await showClaudeSession(command.sessionId);
    await setSessionConfig(command);
  } catch (err) {
    const target = command.kind === "terminal" ? terminalLabel(command) : command.kind === "usage" ? "the account" : command.sessionId;
    log(`could not run ${command.kind} for ${target}: ${String(err)}`);
  }
}

/**
 * Shows a Claude Code conversation in this window, through Claude Code's own link (its URI
 * handler, `/open?session=<id>`). asExternalUri makes the link out to this window, so with
 * several windows open it does not land in the one that happened to be active.
 */
async function showClaudeSession(sessionId: string): Promise<void> {
  const link = vscode.Uri.from({ scheme: vscode.env.uriScheme, authority: "anthropic.claude-code", path: "/open", query: `session=${encodeURIComponent(sessionId)}` });
  const opened = await vscode.env.openExternal(await vscode.env.asExternalUri(link));
  log(`SHOW Claude Code session ${sessionId}${opened ? "" : ": the link was not opened"}`);
}

/**
 * Asks this window's agent for the account's usage and hands Kiro's answer to the bridge as it
 * is (the bridge reads it as it reads kiro-cli's). Always answers, so the bridge can fall back to
 * kiro-cli at once. Successes are not logged: the bridge asks every 15 s while an agent works.
 */
async function reportUsage(requestId: string): Promise<void> {
  try {
    if (!hub) throw new Error("Kiro agent hub is not connected");
    await link.usageResult(process.pid, requestId, { ok: true, result: await hub.usage() });
  } catch (err) {
    const error = (err instanceof Error ? err.message : String(err)).slice(0, 500);
    await link.usageResult(process.pid, requestId, { ok: false, error });
    log(`USAGE failed: ${error}`);
  }
}

/**
 * Reads Copilot's quota with VS Code's GitHub sign-in and hands the bridge the parts the deck
 * shows. Always answers, at once, so the bridge can fall back to gh: while the user has not yet
 * allowed it, the answer says so and the question waits in the window.
 */
async function reportCopilotUsage(requestId: string, ask: boolean): Promise<void> {
  try {
    const session = await githubSession(ask);
    const result = await readCopilotQuota(session.accessToken, VERSION);
    result.login ??= session.account.label;
    await link.usageResult(process.pid, requestId, { ok: true, result });
    if (copilotError !== undefined) log(`Copilot's limits: read again as ${session.account.label}`);
    copilotError = undefined;
  } catch (err) {
    const error = (err instanceof Error ? err.message : String(err)).slice(0, 300);
    await link.usageResult(process.pid, requestId, { ok: false, error });
    if (error !== copilotError) log(`Copilot's limits: ${error}`);
    copilotError = error;
  }
}

/**
 * VS Code's GitHub session for Copilot's scopes, without asking (`silent`). When ki-deck may not
 * use it yet: ask once, in this window, if the bridge says the deck has seen Copilot (`ask`),
 * unless the user said "Not now" before (then VS Code's Accounts menu offers it) or Copilot is
 * not installed or turned off (then nobody is asked).
 */
async function githubSession(ask: boolean): Promise<vscode.AuthenticationSession> {
  const session = await vscode.authentication.getSession("github", GITHUB_SCOPES, { silent: true });
  if (session) {
    if (globalState?.get(COPILOT_DECLINED)) await globalState.update(COPILOT_DECLINED, undefined);
    return session;
  }
  // VS Code 1.150 ships Copilot Chat built in; `chat.disableAIFeatures` turns it off.
  const copilotOn = COPILOT_EXTENSIONS.some((id) => vscode.extensions.getExtension(id)) && vscode.workspace.getConfiguration("chat").get("disableAIFeatures") !== true;
  if (!copilotOn) throw new Error("GitHub Copilot is not installed in VS Code, or turned off");
  if (globalState?.get(COPILOT_DECLINED)) {
    offerInAccountsMenu();
    throw new Error("not allowed to use VS Code's GitHub sign-in: allow ki-deck in VS Code's Accounts menu");
  }
  if (!ask) throw new Error("not allowed yet to use VS Code's GitHub sign-in; VS Code asks once the deck has seen a Copilot chat");
  if (!askingCopilot) void askForCopilot();
  throw new Error("waiting for your OK in VS Code to read Copilot's limits with your GitHub sign-in");
}

/** The one question: "Allow" goes on to VS Code's own sign-in dialog; anything else is remembered. */
async function askForCopilot(): Promise<void> {
  askingCopilot = true;
  try {
    const choice = await vscode.window.showInformationMessage(
      "ki-deck can show GitHub Copilot's limits on your Stream Deck. It reads them from GitHub with your GitHub sign-in in VS Code; the token stays in VS Code.",
      "Allow",
      "Not now",
    );
    if (choice !== "Allow") {
      await globalState?.update(COPILOT_DECLINED, true);
      log("Copilot's limits: not now (VS Code's Accounts menu still offers it)");
      offerInAccountsMenu();
      return;
    }
    const session = await vscode.authentication.getSession("github", GITHUB_SCOPES, { createIfNone: true });
    log(`Copilot's limits: allowed, reading them as ${session.account.label}`);
    reopenCommands(); // the bridge reads at once when a window connects
  } catch (err) {
    // The user cancelled VS Code's dialog, or the sign-in failed.
    await globalState?.update(COPILOT_DECLINED, true);
    log(`Copilot's limits: no GitHub sign-in (${err instanceof Error ? err.message : String(err)})`);
    offerInAccountsMenu();
  } finally {
    askingCopilot = false;
  }
}

/** Neither silent nor createIfNone: VS Code lists "Sign in with GitHub to use ki-deck" in its Accounts menu. */
function offerInAccountsMenu(): void {
  if (accountsOffered) return;
  accountsOffered = true;
  vscode.authentication.getSession("github", GITHUB_SCOPES, {}).then(
    (session) => void (session && signedInSince()),
    () => undefined,
  );
}

/** GitHub's sessions changed after a failed read: if ki-deck may use one now, tell the bridge. */
async function signedInSince(): Promise<void> {
  try {
    if (!(await vscode.authentication.getSession("github", GITHUB_SCOPES, { silent: true }))) return;
  } catch {
    return;
  }
  await globalState?.update(COPILOT_DECLINED, undefined);
  copilotError = undefined;
  reopenCommands();
}

/** Sends a correlated result even when the hub is offline or rejects the setting. */
async function setSessionConfig(command: Extract<CompanionCommand, { kind: "set_config" }>): Promise<void> {
  try {
    if (!hub) throw new Error("Kiro agent hub is not connected");
    const result = await hub.setConfigOption(command.sessionId, command.configId, command.value);
    const record = typeof result === "object" && result !== null ? (result as Record<string, unknown>) : undefined;
    await link.configResult(process.pid, command.requestId, {
      ok: true,
      ...(Array.isArray(record?.configOptions) ? { configOptions: record.configOptions } : {}),
    });
    log(`SET ${command.configId}=${command.value} in ${command.sessionId}`);
  } catch (err) {
    const error = (err instanceof Error ? err.message : String(err)).slice(0, 500);
    await link.configResult(process.pid, command.requestId, { ok: false, error });
    log(`SET failed ${command.configId} in ${command.sessionId}: ${error}`);
  }
}

function terminalLabel(command: Extract<CompanionCommand, { kind: "terminal" }>): string {
  return command.tty || `of process ${command.pids?.[0] ?? "?"}`;
}

/**
 * Brings forward the integrated terminal kiro-cli runs in: the one whose shell is an ancestor of
 * kiro-cli's agent (`pids`, from kd-hook, on every OS), else the one whose shell runs on `tty`
 * (bridges before 0.14 send only that, and only on macOS).
 */
async function showTerminal(tty: string, pids: number[]): Promise<boolean> {
  const ancestors = new Set(pids);
  const shells: Array<{ terminal: vscode.Terminal; pid: number }> = [];
  for (const terminal of vscode.window.terminals) {
    const pid = await terminal.processId;
    if (pid === undefined) continue;
    if (ancestors.has(pid)) {
      terminal.show(false);
      return true;
    }
    shells.push({ terminal, pid });
  }
  if (!tty || process.platform === "win32") return false;
  for (const { terminal, pid } of shells) {
    if ((await ttyOf(pid)) === tty) {
      terminal.show(false);
      return true;
    }
  }
  return false;
}

function ttyOf(pid: number): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFile("/bin/ps", ["-o", "tty=", "-p", String(pid)], { timeout: 2000 }, (err, stdout) => resolve(err ? undefined : stdout.trim() || undefined));
  });
}

/**
 * A window keeps the companion it loaded until it reloads, so an update installed meanwhile
 * (by install.sh) would not reach it. Offer the reload once per newer version.
 */
async function offerReload(extensionsDir: string): Promise<void> {
  let newer: string | undefined;
  try {
    newer = newerInstalled(await readdir(extensionsDir), EXTENSION_ID, VERSION);
  } catch {
    return; // the folder is Kiro's; if it cannot be read, there is nothing to offer
  }
  if (!newer || newer === offeredReload) return;
  offeredReload = newer;
  log(`companion ${newer} is installed; this window still runs ${VERSION}`);
  const what = app === "kiro" ? "gets its approval prompts, context use and focus" : "reads Copilot's limits through it";
  const choice = await vscode.window.showInformationMessage(`ki-deck ${newer} is installed. Reload this window so the Stream Deck ${what}.`, "Reload Window");
  if (choice === "Reload Window") await vscode.commands.executeCommand("workbench.action.reloadWindow");
}

/**
 * The folder was trusted while this window was open. Kiro's agent reads the trust once, when it
 * starts the window's agent (Kiro IDE 1.6.8: `hooks.v2.executionDisabledUntrustedWorkspace` in its
 * log), so if it already runs, the window runs no hooks until it reloads. Its chats then reach the
 * deck only while Kiro asks for approval, and their Session keys come and go with each prompt.
 */
async function offerTrustReload(): Promise<void> {
  if (!vscode.extensions.getExtension(KIRO_AGENT_ID)?.isActive) return; // it will start trusted
  log("the folder was trusted after Kiro started this window: Kiro runs no hooks here until the window reloads");
  await trace({ event: "trusted-late" });
  const choice = await vscode.window.showWarningMessage(
    "Kiro started this window before the folder was trusted, so it runs no hooks here. The Stream Deck sees its chats only while Kiro asks for approval. Reload the window to turn the hooks on.",
    "Reload Window",
  );
  if (choice === "Reload Window") await vscode.commands.executeCommand("workbench.action.reloadWindow");
}

async function connect(): Promise<void> {
  if (stopped) return;
  const folders = (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath);
  let endpoints: Endpoint[] = [];
  try {
    endpoints = ((await vscode.commands.executeCommand("kiro.agentRegistry.getAgentEndpoints")) as Endpoint[] | undefined) ?? [];
  } catch (err) {
    log(`agent registry not available: ${String(err)}`);
  }
  const picked = pickEndpoint(endpoints, folders);
  await trace({
    event: "endpoints",
    folders,
    endpoints: endpoints.map((e) => ({ windowId: e.windowId, port: e.port, folders: e.folders.map((f) => f.path) })), // no tokens
    picked: picked?.windowId,
  });
  if (!picked) {
    log(`no agent endpoint for ${folders.join(", ") || "this window"} yet; retrying`);
    retry = setTimeout(() => void connect(), RETRY_MS);
    return;
  }
  endpoint = picked;

  const client = new HubClient(picked, { name: "ki-deck-companion", version: VERSION }, {
    ask: (ask) => {
      log(`ASK ${ask.title} in ${ask.sessionId}: ${ask.command ?? ask.paths.join(", ")} [${ask.options.map((o) => o.kind).join(", ")}]`);
      void trace({ event: "ask", ask });
      void answerAsk(client, ask);
    },
    resolved: (resolved) => {
      log(`RESOLVED ${resolved.toolCallId} in ${resolved.sessionId}`);
      void trace({ event: "resolved", resolved });
      link.cancel(resolved.toolCallId, resolved.consentRound);
    },
    sessions: (changed) => {
      for (const s of changed) {
        log(`SESSION ${s.sessionId} ${s.status}`);
        contexts.changed(s.sessionId, s.status);
      }
      void trace({ event: "sessions", changed });
    },
    message: (direction, message) => void trace({ event: "message", direction, message }),
    closed: (reason) => {
      log(`hub connection ${reason}`);
      void trace({ event: "closed", reason });
      link.close(); // pending posts belong to this connection; a reconnect resends the asks
      contexts.resetStatuses(); // updates missed while disconnected would leave chats "working"
      if (hub === client) hub = undefined;
      if (!stopped) retry = setTimeout(() => void connect(), RETRY_MS);
    },
  });
  try {
    const init = await client.connect();
    hub = client;
    log(`observing the agent hub of window ${picked.windowId} on port ${picked.port}`);
    await trace({ event: "initialized", windowId: picked.windowId, port: picked.port, result: init });
  } catch (err) {
    log(`connect failed: ${String(err)}`);
    client.close();
  }
}

/**
 * Asks the bridge how the deck decides this call, then answers Kiro's hub natively. On `allow`
 * it picks the "allow once" option, on `deny` the "reject once" option with the reason the agent
 * sees. On `ask`, no bridge, or a missing option, it answers nothing: Kiro's own dialog stands.
 */
async function answerAsk(client: HubClient, ask: PermissionAsk): Promise<void> {
  const decision = await link.ask(ask);
  if (!decision || decision.kind === "ask") return;
  const option = optionOf(ask, decision.kind === "allow" ? "allow_once" : "reject_once");
  if (!option) {
    log(`no ${decision.kind} option offered for ${ask.toolCallId}; leaving it to Kiro`);
    return;
  }
  try {
    await client.respond(ask.toolCallId, option.optionId, decision.kind === "deny" ? decision.reason : undefined);
    log(`ANSWERED ${ask.toolCallId} ${decision.kind}${decision.reason ? `: ${decision.reason}` : ""}`);
    await trace({ event: "answered", toolCallId: ask.toolCallId, decision });
  } catch (err) {
    // Kiro no longer waits for this call (answered elsewhere, or the turn ended).
    log(`answer failed for ${ask.toolCallId}: ${String(err)}`);
  }
}

function log(line: string): void {
  output.appendLine(`${new Date().toISOString()} ${line}`);
}

async function trace(entry: Record<string, unknown>): Promise<void> {
  try {
    // Not recursive: after `ki-deck uninstall --purge` a window still running the companion
    // must not create ~/.ki-deck again.
    await mkdir(join(BASE, "run"), { mode: 0o700 }).catch((err: NodeJS.ErrnoException) => {
      if (err.code !== "EEXIST") throw err;
    });
    await appendFile(TRACE, `${JSON.stringify({ ts: new Date().toISOString(), ...entry })}\n`, { mode: 0o600 });
  } catch {
    // the trace is best effort
  }
}
