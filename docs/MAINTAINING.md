# MAINTAINING.md: keeping ki-deck current, and repairing it after an update

A handbook for an agent that has to update ki-deck or repair it after something it depends on changed: a security advisory, a library release, Kiro IDE or kiro-cli, Stream Deck, the Go toolchain, a Node runtime, macOS or Windows. It assumes no context. It says what ki-deck depends on, how to check and update each piece, what breaks first and how that looks, and how to ship the result.

Written 2026-12-10 against plugin 0.14.0 and companion 0.9.0; it replaces `BREAKING_UPDATES.md` (2026-11-15). Code is named by file and symbol, not by line: search for the symbol. `CONTEXT.md` section 9 holds the verified facts about Kiro, section 10 those about Stream Deck.

## 1. Start here

**What kind of update is it?**

| Situation | Go to |
|---|---|
| A security advisory (npm, Go, GitHub), or the routine check before a release | 3 |
| A library or tool update (npm packages, Go modules, GitHub Actions) | 3 |
| Kiro IDE or kiro-cli was updated, or something on the deck stopped working after one | 4 to 7 |
| Stream Deck was updated | 8 |
| Kiro moved to a newer VS Code base (the companion is a VS Code extension) | 9 |
| VS Code with Copilot, or Claude Code (not supported yet) | `COPILOT.md`, `CLAUDE_CODE.md` |
| macOS or Windows was updated | 10 |
| The update is done: verify and release | 11 |

**Last verified versions.** Compare with what is installed; anything newer is a suspect. Update this table at the end of every update (section 11).

| Product | Last verified | Where | How to read the installed version |
|---|---|---|---|
| Kiro IDE | 1.7.2 (VS Code base 1.145.0, agent extension `kiro.kiro-agent` 1.1.1399), 2026-12-10 | macOS live with 0.14.0; Windows Server 2022 with the branch | macOS `/Applications/Kiro.app/Contents/Resources/app/product.json` (`version`, `vsCodeVersion`); Windows `%LOCALAPPDATA%\Programs\Kiro\resources\app\product.json`; the agent extension's `package.json` under `…/extensions/kiro.kiro-agent/` |
| kiro-cli | 3.10.0: installed, V3 engine (`doctor`). Hooks from kiro-cli last seen on 3.0.0, deck sessions on 3.0.0, Credits on 3.4.0 | macOS | `kiro-cli --version`; harness in `~/Library/Application Support/kiro-cli/kas/` |
| Stream Deck | 8.0.0 (Node 24.22.1 for plugins), with a Stream Deck MK.2, a Mini and Mobile | macOS; 8.0 on Windows | `ki-deck doctor` |
| Go | toolchain go1.27.5 (`go.mod`: `go 1.26.0`, `toolchain go1.27.5`), `golang.org/x/sys` v0.51.0 | build machine | `go version -m ~/.ki-deck/bin/kd-hook` |
| Node | 24 for the plugin (Stream Deck's), 26.14 on the build Mac, CI 24 | | `node --version`; `ls ~/Library/Application\ Support/com.elgato.StreamDeck/NodeJS/` |
| NSIS | makensis 3.13 | build machine | `makensis -VERSION` |
| VS Code | 1.150.0 with `copilot-chat` 0.78.0 (bundled), plugin 0.16.2; a colleague's Windows 11 with 1.151.0 and 0.15.1 | macOS | `/Applications/Visual Studio Code.app/Contents/Resources/app/product.json` |
| Claude Code | CLI 2.1.350 (live tests of 0.16.0 on 2.1.349), VS Code extension 2.1.348, Kiro extension 2.1.346 | macOS | `claude --version`; `~/.vscode/extensions/anthropic.claude-code-*`, `~/.kiro/extensions/anthropic.claude-code-*` |
| GitHub CLI (Copilot's quota) | gh 2.106.1 | macOS | `gh --version` |

**First ten minutes of a repair.**

On someone else's computer, ask for `ki-deck debug-report` first: one file with all of the below, the agents' versions and hook settings, kd-hook's trace and the install logs. In the trace, a hook call with `-> bridge 200` reached the deck; `not reachable` or `no answer` did not (Stream Deck closed, another `KI_DECK_HOME`); no line at all means the agent did not run the hook (not installed, a session from before the install, hooks off by policy). For Copilot, the section "Copilot's own record of its hooks" then tells which: no runtime session at all suggests VS Code's Local harness, whose chats do not run in the runtime (not seen yet; VS Code's log lines below it would show its `[HookExecutor]`), a session with prompts and no hook to hooks that were not loaded (the policies in "Apps and agents"), failed hooks to kd-hook itself (blocked by AppLocker, for one). Slow Copilot hooks: the same section lists the newest two chats' hook runs one by one against the trace. `before` is the wait from Copilot's `hook.start` to kd-hook's first line, split into `until created` (Copilot starting the program, and a check of the program file) and `launch` (from the process's creation: loading, checks of the new process); `kd-hook` is its own time with its steps; `after` runs until Copilot's `hook.end`. The install log's `[log]` lines say what the installer found and why it skipped an agent.

1. `ki-deck doctor`. It checks the OS, Stream Deck and Kiro versions, the bridge, kiro-cli and its engine, the companion per Kiro window, kd-hook (`kd-hook version`), the hook file and the programs it starts, whether the IDE and kiro-cli called the hooks lately, gates and lockdown.
2. `ki-deck status`. It prints the bridge's `/v1/health`: sessions, approvals, companions with their versions and features, the usage source (`deck`, `kiro` or `kiro-cli`), `noHooks`. On macOS also `curl -s --unix-socket ~/.ki-deck/run/bridge.sock http://localhost/v1/health`; on Windows the bridge is a named pipe and only `ki-deck status` reaches it.
3. Send one prompt in a **new** Kiro chat (hooks are read when a chat opens) and watch `tail -f ~/.ki-deck/data/events-$(date +%F).jsonl`. No lines: hooks do not arrive (6.1, 6.2). Odd or missing fields: the event format changed (6.1).
4. The plugin log: `<plugin folder>/logs/net.streiner.ki-deck.0.log`. The plugin folder is `~/Library/Application Support/com.elgato.StreamDeck/Plugins/net.streiner.ki-deck.sdPlugin` (macOS) or `%APPDATA%\Elgato\StreamDeck\Plugins\net.streiner.ki-deck.sdPlugin` (Windows); in a developer setup it links to `net.streiner.ki-deck.sdPlugin/` in the checkout.
5. For Kiro's own approval prompts, the context ring, Model, Effort and Autonomy of IDE chats, focus and Credits through a window: the companion's trace, `~/.ki-deck/run/companion-<extension host pid>.jsonl`. The installer removes the traces of closed windows: copy one you need before reinstalling.
6. `npm test`. The tests use recorded shapes of Kiro's messages. They pass even when Kiro has changed, so a green run only proves that ki-deck still does what it did. Use them after a fix, not as the diagnosis.

**Rules.** They are the project's safety line; do not trade them for a quick fix.

- A gate never answers "allow" because something is unclear. Unknown, unreadable or late means "ask", so Kiro shows its own prompt.
- ki-deck never writes Kiro's files (`session.json`, settings, the state database). It reads them, with size limits.
- The agent hub token stays inside the companion: never logged, traced or sent to the bridge. The same goes for the bridge's key (`run/bridge.key`) and any token found in another app's files.
- Restarting Stream Deck interrupts the user's deck. Batch changes, ask first, then run the installer once.
- When a private interface is gone, switch the feature off and say so. Do not replace it with UI scripting.
- Versions are pinned exactly (no `^` or `~`, actions by commit SHA). Never `npm update`, `npm audit fix --force`, or `go get -u ./...` across the board: one package at a time, with its changelog read.
- Keep dependency updates, repairs and features in separate commits, so a regression can be bisected and reverted alone.
- Record what you found: section 12 here, the version table above, `CONTEXT.md` section 9, and `TODO.md` for what stays open.

## 2. What ki-deck depends on

| Piece | Pinned in | Ships to users | Section |
|---|---|---|---|
| `@elgato/streamdeck` 3.0.7 and its tree (`@elgato/utils`, `zod`, `@streamdeck/core`, `@elgato/schemas`, `ws`) | `package.json`, `package-lock.json` | Yes: bundled into `plugin.js` | 3.3 |
| `ws` 8.23.1 | `overrides` in `package.json` | Yes, inside `plugin.js` | 3.3 |
| Build and test tools: `@elgato/cli`, `rollup` and its plugins, `typescript`, `tslib`, `vitest`, `marked`, `@tsconfig/node24`, `@types/node`, `@types/vscode` | `package.json` (devDependencies) | No | 3.3 |
| `fsevents` install script | `allowScripts` in `package.json` (denied) | No | 3.3 |
| Go toolchain and `golang.org/x/sys` | `hooks/kd-hook/go.mod`, `go.sum` | Yes: compiled into `kd-hook` for six targets (macOS, Windows, Linux; Intel and ARM) | 3.4 |
| Node for the plugin and the packaged setup | `manifest.json` `"Nodejs": {"Version": "24"}` | Stream Deck provides it | 3.5 |
| Node for the `ki-deck` command | none: the launchers take the PATH's, Stream Deck's, or Kiro's Electron as Node | The user's machine | 3.5 |
| The companion extension | `extension/package.json` (`engines.vscode ^1.100.0`), no npm dependencies | Yes: `ki-deck-companion-<version>.vsix` | 9 |
| GitHub Actions | `.github/workflows/*.yml`, by commit SHA | No | 3.6 |
| makensis, Chrome (handbook PDF), Xcode command line tools (`pkgbuild`, `productbuild`, `codesign`, `osacompile`) | not pinned | No | 3.7 |
| Kiro IDE, kiro-cli | the user's install | External | 4 to 7 |
| Stream Deck app | `manifest.json` `Software.MinimumVersion` 7.6, `SDKVersion` 3 | External | 8 |

What reaches users: `plugin.js` (the bridge, the keys and the npm production tree), `kd-hook`, the `ki-deck` command (`bin/ki-deck.mjs` with its launchers, Node built-ins only), the installer (`scripts/install*`, Node built-ins only), the companion `.vsix` (its own code plus `src/bridge/endpoint.ts` and `paths.ts`), the profiles and images. An advisory against anything else affects the build machine only.

## 3. Dependencies and vulnerabilities

### 3.1 The routine check

Before every release, and whenever an advisory names something in section 2:

```sh
npm audit                     # everything, including build tools
npm audit --omit=dev          # what ships in plugin.js
npm ls --omit=dev --all       # the production tree, to see where a package comes from
npm outdated
cd hooks/kd-hook && go list -m -u all && cd ../..
go version -m ~/.ki-deck/bin/kd-hook     # the Go version and modules inside a built kd-hook
```

For Go advisories, `govulncheck` reports only vulnerabilities in code kd-hook actually calls. It is not installed by default; run it without installing: `cd hooks/kd-hook && go run golang.org/x/vuln/cmd/govulncheck@<version> ./...` with a released version (check https://pkg.go.dev/golang.org/x/vuln/cmd/govulncheck), and once per target OS (`GOOS=windows`, `GOOS=linux`), since kd-hook has OS-specific files.

GitHub's Dependabot alerts, if enabled for the repository, list advisories too (`gh api repos/sstreiner/ki-deck/dependabot/alerts`); the local commands above are the reference.

State on 2026-12-10: `npm audit` 0 vulnerabilities (all and production). Available and not applied: `@elgato/cli` 1.10.7, `@elgato/streamdeck` 3.0.8, `rollup` 4.70.2, `@rollup/plugin-commonjs` 29.1.1, `@rollup/plugin-node-resolve` 16.1.0, `@rollup/plugin-typescript` 12.4.0 (patch and minor releases). Held back on purpose: see 3.3.

### 3.2 Judging an advisory

1. **Where is it?** `npm ls <package>` or `go version -m`. Production tree or kd-hook: users are affected, a release follows. Build tools only: fix it, no release needed unless the build output changes.
2. **Is the vulnerable code reachable?** For Go, `govulncheck` answers that. For npm, read the advisory's affected function and search for it in what we use. `ws` matters because the plugin talks to Stream Deck over a WebSocket; a parser or memory advisory in `ws` is in scope even though the peer is Stream Deck on localhost.
3. **Is a fixed version within our pin rules?** If the fix is a patch or minor release, update (3.3). If it needs a major release of a held-back package, weigh the major's work against an `overrides` entry for the vulnerable transitive package, as with `ws`.
4. **Node and Electron themselves** (Stream Deck's bundled Node, Kiro's Electron used as Node by the launchers) are updated by Elgato and AWS. ki-deck cannot patch them; if an advisory is serious, note it in the README's security section and prefer the user's own Node on the PATH, which the launchers try first.

### 3.3 npm packages

**How to update one package:**

1. Read its changelog between the pinned and the new version.
2. `npm install --save-exact <package>@<version>` (devDependencies: add `--save-dev`). Check that `package.json` has the exact version and look at the `package-lock.json` diff: only that package and its own tree should move.
3. `npm ci`, then the verification of section 11.
4. For anything that ends up in `plugin.js`, compare its size (`ls -l net.streiner.ki-deck.sdPlugin/bin/plugin.js` before and after) and run the plugin against the real Stream Deck: the tests do not drive Stream Deck.

**Package by package:**

| Package | What to watch |
|---|---|
| `@elgato/streamdeck` | The plugin's runtime: key actions, images, dials, profiles, app monitoring. Read Elgato's release notes for changes to `SDKVersion`, the WebSocket messages, `setImage` and `setFeedback`. Check whether it now requires `ws` 8.23.0 or later: `npm view @elgato/streamdeck@<version> dependencies` (3.0.8 still asks for `^8.19.0`). When it does, drop the `ws` override |
| `ws` (override) | Pinned to 8.23.1 because Elgato's range `^8.19.0` admits versions with a memory-exhaustion advisory (GHSA-37g9-w4hg-h9qr, fixed in 8.23.0). Raise the override for a newer advisory; remove it once Elgato's own range excludes the bad versions |
| `@elgato/cli` | `streamdeck pack`, `validate`, `link`, `restart`; `scripts/package.mjs` runs its `bin/streamdeck.mjs` directly. After an update: `npm run validate`, `npm run package`, and a look at the `.streamDeckPlugin`'s file list |
| `rollup` and plugins | The bundles `plugin.js` and `extension/dist/extension.js`. Rebuild and diff the sizes; the companion must stay one file with only `vscode` external. The build must print no warnings: `onwarn` in `rollup.config.mjs` drops exactly two harmless ones from zod 4.6.7 (`INVALID_ANNOTATION`, a comment before a `@__PURE__` hint; `CIRCULAR_DEPENDENCY` between its own `core.js` and `util.js`), and only for files in `node_modules/zod`. After a zod or `@elgato/streamdeck` update, remove the filter once to see whether they are gone |
| `typescript` | **Held at 5.9.** 6 and 7 are majors: check `@rollup/plugin-typescript` supports them first, then expect new type errors in `src/`, `test/` and the JSDoc-typed `.mjs` files |
| `@types/node` | **Held at 24.x**: the runtime is Stream Deck's Node 24. Raise it with the manifest's Node version (3.5), not before |
| `@types/vscode` | **Held at 1.100.0**: it must not be newer than `engines.vscode` of the companion, which must not be newer than Kiro's VS Code base (1.145.0 in Kiro 1.7.2). Raise all three together, and only to a base that every supported Kiro has |
| `@tsconfig/node24` | Moves with the Node version |
| `vitest` | Majors change configuration (`vitest.config.mjs`, `test/global-setup.ts`) and reporter output |
| `marked` | Only the handbook build (`scripts/make-handbook*.mjs`) |
| `fsevents` | Its install script stays denied (`allowScripts`); it ships a prebuilt binary and the build never watches files |

### 3.4 Go: the toolchain and `golang.org/x/sys`

kd-hook runs for every tool call of every Kiro session and decides gates, so it gets the most care.

- **What is pinned:** `hooks/kd-hook/go.mod` names the minimum language version (`go 1.26.0`) and the toolchain (`toolchain go1.27.5`). Go downloads that toolchain itself and checks it against the checksum database, so every machine builds with the same compiler. `go.sum` pins `x/sys`.
- **When to update the toolchain:** for every Go security release (they patch the standard library, which is compiled into kd-hook), and otherwise once in a while. `go get toolchain@go1.27.<n>` in `hooks/kd-hook`, then rebuild.
- **`x/sys`:** `go get golang.org/x/sys@<version> && go mod tidy` in `hooks/kd-hook`. It carries the Windows, macOS and Linux system calls kd-hook uses (named pipe and SID check, peer credentials, sysctl process lookups, Toolhelp snapshots, MessageBox and GetLastInputInfo).
- **Verify every target**, since much of kd-hook is behind build tags:

```sh
cd hooks/kd-hook
gofmt -l .                                   # prints nothing
go vet ./...
GOOS=windows go vet ./... && GOOS=windows GOARCH=arm64 go vet ./... && GOOS=linux go vet ./...
go test ./...
GOOS=windows go test -c -o /dev/null .       # the Windows tests compile
cd ../.. && node scripts/build-kd-hook.mjs --all && ls -l hooks/bin/*/
```

  Then the whole suite (`npm test`), which drives a test build of the real kd-hook against a real bridge. Builds are static (`CGO_ENABLED=0`), reproducible (`-trimpath`, no build ID) and stamped with the package version; keep `scripts/build-kd-hook.mjs` that way.
- **Speed:** kd-hook is on the agent's critical path. After a toolchain update, compare one call against the previous build (about 25 ms per call on the build Mac, of which about 14 ms is `sh -c` itself), for example 200 runs of `kd-hook gate shell` with an empty `gated` file in a temporary `KI_DECK_HOME`.
- **Signing:** on a Mac the package build signs the macOS builds ad hoc, or with `SIGN_APP_ID` (`scripts/package.mjs`, `signKdHooks`). After a toolchain update check `codesign -dv hooks/bin/darwin-arm64/kd-hook`: Apple silicon runs nothing unsigned.

### 3.5 Node runtimes

- **The plugin** runs on the Node that Stream Deck downloads for it, chosen by `manifest.json` (`"Nodejs": {"Version": "24"}`). The packaged setup runs the installer on the same Node. When Elgato offers a newer major and ki-deck should use it: change the manifest, `@tsconfig/node24`, `@types/node`, `engines` in `package.json` and `node-version` in both workflows together, then test against the real Stream Deck.
- **The `ki-deck` command** (`bin/ki-deck.mjs`) runs on whatever Node its launcher finds: the one on the PATH, Stream Deck's (from `~/.ki-deck/run/node-path`, else Stream Deck's `NodeJS` folder), else Kiro's Electron as Node (`ELECTRON_RUN_AS_NODE=1`). Stream Deck keeps older runtimes around (Node 20 on the build Mac), and Electron's Node lags. So `ki-deck.mjs` and the installer use Node built-ins only and no API newer than Node 20 (for example no `import.meta.main`). Keep it that way when touching them.

### 3.6 GitHub Actions

The workflows pin actions by commit SHA with the version as a comment (`actions/checkout@<sha> # v7.0.1`). To update: look up the new release's commit, replace the SHA and the comment in both `test.yml` and `release.yml`. The repository's free GitHub account has no reliable runners: `test.yml` may sit queued, and `release.yml` only runs by hand. The local verification and `make release` (section 11) are what count; treat a CI result as a bonus.

### 3.7 Build tools

| Tool | Used by | After an update |
|---|---|---|
| makensis (`brew install makensis`) | `make win`: the Windows installer; warnings fail the build | `make win`, then `test/win-installer.test.ts` |
| Chrome or Chromium | `npm run handbook:pdf` | `make handbook`, check the PDF's pages |
| Xcode command line tools | `make pkg` (`pkgbuild`, `productbuild`), `codesign`, `osacompile` (the uninstaller app) | `make pkg`, `test/pkg.test.ts` |

## 4. Kiro: what breaks first

Ranked by how likely a Kiro update is to break it. "Contract" says what ki-deck relies on: **documented** (Kiro's docs), **observed** (behavior seen in tests, not promised), **private** (read from Kiro's minified code).

| # | Part | Contract | Breaks | The user sees | Section |
|---|---|---|---|---|---|
| 1 | Companion: hub connection and Kiro's own approval prompts on the deck | Private | Any Kiro release | Kiro's prompts no longer appear on Allow and Deny; Kiro's own dialog still works | 6.3 |
| 2 | Companion: Model, Effort, Autonomy for IDE chats | Private | Any Kiro release | Those keys dim, or stuck on old values for IDE chats | 6.4 |
| 3 | Companion: context ring, showing a chat on a key press | Private | Any Kiro release | No CTX ring; a press raises the window but not the chat | 6.5 |
| 4 | Companion: Credits through a Kiro window (`_kiro/account/getUsage`) | Private | Any Kiro release | Credits come from kiro-cli instead (`usageSource` in `ki-deck status`), or not at all without kiro-cli | 6.7 |
| 5 | Deck sessions over `kiro-cli acp` | Private in the details | kiro-cli minor releases | Deck sessions do not start, or Stop, steering and model keys fail | 6.6 |
| 6 | Gate coverage: which tools the `shell`, `write`, `@mcp` and `memory` hooks catch | Observed | When Kiro adds or renames tools | **Nothing.** A new tool runs without a gate. See section 5 | 6.2 |
| 7 | Surface and process detection in kd-hook | Observed | When Kiro changes how it starts hooks, or kiro-cli its processes | Sessions marked CLI instead of IDE or the reverse; focus opens the wrong thing; sessions vanish early or linger | 6.8 |
| 8 | Hook events and the hook file | Documented | Rarely, with notice | No sessions at all, or sessions without tools | 6.1 |
| 9 | Paths and names: app bundle, bundle ID, `~/.kiro` layout, `kiro` launcher, Windows install folders | Observed | Rarely | Install fails, focus fails, companion not installed | 6.9 |
| 10 | kiro-cli chat engine setting | Documented | When V3 becomes the default, or the flag goes | `doctor` warns wrongly, or deck sessions and Credits fail to start | 6.6, 6.7 |

Rows 1 to 5 are tier 2 in `ENHANCEMENTS.md` section 2: they can fail without harming tracking and gates. Rows 6 to 8 are the core.

## 5. Kiro: breaks that make no noise

Most failures above are visible: a key goes dim, a session is missing. These are silent, and they weaken what the user relies on for safety. Check them after every Kiro update, even when everything looks fine.

1. **A tool in the wrong place of kd-hook's list.** The combined hook takes each tool's category from kd-hook's list (`hooks/kd-hook/agents.go`). A new tool the list does not know is held while any gate or Lockdown is on, which is safe but makes the user wait for harmless tools; a tool listed as `pass` that starts to write or run commands (a renamed or repurposed tool) is never gated. Section 6.2 has the check.
2. **`allow` from a hook.** Since the combined hook, the deck's Allow sends `permissionDecision: "allow"`, and Kiro (1.7.2) then skips its own prompt. If a Kiro update stops honoring it, Allow works as before the combined hook (Kiro's own rules continue and may ask again), which is not unsafe but annoying; if Kiro starts to reject the value, Allow fails as a deny. Test: `ki-deck gate shell on`, let the agent run a command that Kiro would ask about, press Allow: the command must run without a Kiro prompt. (Hook order no longer matters: one hook reports and gates.)
3. **`ask` from a hook.** When the bridge does not answer, kd-hook prints `{"hookSpecificOutput":{"permissionDecision":"ask",…}}` and Kiro shows its own prompt. If Kiro stops honoring that output, a gated call with Stream Deck closed runs under Kiro's normal rules, which may allow it. Test: quit Stream Deck, `ki-deck gate shell on`, let an agent run a command, confirm Kiro asks; then `ki-deck gate shell off`.
4. **Lockdown.** `ki-deck lockdown on`, let an agent run a command: kd-hook must deny it at once, without the bridge. Then `ki-deck lockdown off`. (Checked live with 0.14.0 on 2026-12-10.)

Also silent, but harmless: hooks starting to fire for `kiro-cli acp` sessions. Deck sessions would then be reported twice, once from the ACP stream and once from hooks. Test: start a deck session and check that `~/.ki-deck/run/seen-cli` does not change.

**A live check of the gate paths** (needs the user at the deck; reverse it at the end): `ki-deck gate shell on`, let the agent run a harmless command and press Allow (it runs without a Kiro prompt), another and press Deny (the agent must get the deny reason), then `ki-deck gate shell off`. The bridge logs each decision (`approval shell for <workspace>: allow (device-0)`) in the plugin log.

## 6. Kiro: part by part

Each part: what ki-deck relies on, where the code is, how it fails, how to confirm, how to repair.

### 6.1 Hook events and the hook file

**Relies on**

- The hook file format: `{"version":"v1","hooks":[{name, description, trigger, matcher, timeout, action:{type:"command", command}}]}` in `~/.kiro/hooks/*.json`. `name` is required; a file that fails Kiro's schema is dropped whole.
- Triggers: `SessionStart`, `UserPromptSubmit`, `PreToolUse`, `PostToolUse`, `Stop`, `PreCompact`, `PostCompact`, `PreTaskExec`, `PostTaskExec` (and `SessionEnd` from kiro-cli).
- Event fields on stdin: `session_id`, `hook_event_name`, `cwd`, `tool_name`, `tool_input`, `tool_response`, `prompt`.
- Exit codes: 0 passes, 2 blocks and sends stderr to the agent, anything else does not block. A blocked call sends no `PostToolUse`.
- How Kiro starts the command: through `sh -c` on macOS (the file names `"$HOME/.ki-deck/bin/kd-hook"`), through `cmd.exe` on Windows (the installer writes `"%USERPROFILE%\.ki-deck\bin\kd-hook.exe"`, `windowsHookFile` in `scripts/install/core.mjs`).
- Global hooks reach IDE chats, are read when a chat opens, and do not run in untrusted workspaces or windows without a folder. Since Kiro IDE 1.6.8 the trust is read once per window, when its agent starts: a folder trusted after its window opened runs no hooks until the window reloads (section 12).

**Code:** `hooks/ki-deck.json`, kd-hook's `run` in `hooks/kd-hook/main.go`, `SessionRegistry.ingest` in `src/bridge/sessions.ts` (the `switch` on `hook_event_name`), the `HookEvent` type there, `/v1/hook` in `src/bridge/server.ts`.

**Fails as**

- No Session keys at all, and `doctor` says the IDE has not called the hooks: the file is rejected or not read.
- A Session key appears with each of Kiro's own prompts and vanishes when it is answered ("removed: prompt-ended" in the plugin log, `doctor` warns "Kiro runs no hooks for chats in …"): hooks are off for that one window. Look for `hooks.v2.executionDisabledUntrustedWorkspace` in that window's `Kiro Logs.log`.
- Sessions appear but never show a tool, or stay "working" forever: an event was renamed or a field moved.
- Sessions for the wrong folder, or one key for several chats: `session_id` or `cwd` changed.

**Confirm**

- Kiro logs schema problems with the prefix `[hooks]` ("Hook file does not match", "Hook document failed schema validation", "Hook trigger is not a recognized name"). Look in Kiro's Output panel and in `~/Library/Application Support/Kiro/logs/<newest>/`.
- Capture a real event (macOS): move `~/.ki-deck/bin/kd-hook` to `kd-hook.real` and put an executable sh script in its place that writes stdin to a file with `tee` and pipes it on to `kd-hook.real "$@"`. Remove the wrapper afterwards, and do it while no gate is on: the wrapper adds a process to every tool call.
- In Kiro's code, the schema is near the string `name is required`, the trigger names near `SessionStart="SessionStart"`, the event builder near `hook_event_name:` (section 7).

**Repair:** adapt `hooks/ki-deck.json` and the `switch` in `sessions.ts`. Keep accepting the old names for one release: open chats keep the hooks they loaded. Tests: `test/sessions.test.ts`, `test/hooks.test.ts`, `test/bridge.test.ts`, `test/gates.test.ts` (the last two drive the real kd-hook).

### 6.2 Gate coverage

**Relies on:** kd-hook's tool lists (`kiroTools`, `claudeTools`, `copilotTools` in `hooks/kd-hook/agents.go`) naming every tool the agents have, as shell, write, mcp or pass; MCP tools by prefix (Kiro `mcp_`, Claude Code and Copilot `mcp__`); `memory`'s read-only commands `list` and `get` (`readOnlyCommands`). Hook events name the tool but carry no tags, so Kiro's tags are only the source the list is built from. A tool missing from the list is held while any gate or Lockdown is on.

**Code:** `toolCategory()` and the lists in `hooks/kd-hook/agents.go`; `GATE_COVERED`, `gateCategory()` and `READ_ONLY_COMMANDS` in `src/bridge/tools.ts` (display category, the UNGATED alert of older hook files, and the bridge's own check of `memory` reads), kept in step with kd-hook's Kiro list by `test/pretool.test.ts`; `companionCategory()` in `src/bridge/companion.ts` for Kiro's own prompts.

**Fails as:** a new tool makes the user wait on the deck while a gate is on (Session key red, the request banner shows the tool's name and the category "unknown"). A tool wrongly listed as pass: nothing visible (section 5).

**Confirm:** list the tools and their tags in the new Kiro build and compare with kd-hook's Kiro list (`kd-hook _tools` prints all lists as JSON).

- In `extension.js` (IDE) and `acp-server.js` (kiro-cli), tool definitions carry tags. Kiro 1.6.8 and later write them as constants: search for `_t.SHELL` and `_t.WRITE`, and for `{id:"` followed by `title:` to list the tools.
- The tools Kiro actually calls are in the ledger: `cat ~/.ki-deck/data/events-*.jsonl` and count the `tool` of `PreToolUse` lines; any name kd-hook's list lacks shows up there, and as an "unknown" request on the deck.
- Tools without tags that still write (seen: `smart_relocate`, `semantic_rename`) belong in the write list; note new ones in `CONTEXT.md` section 9.
- `memory`: check that the tool still has that ID and that its read-only `command` values are still `list` and `get`.
- Claude Code and Copilot: compare with their tool lists (`CLAUDE_CODE.md`, `COPILOT.md` section 11.1); Copilot's PascalCase hook events use Claude's names.

**Repair:** add the tool to the right list in `agents.go` (and, for a gated Kiro tool, to `GATE_COVERED`), then run `go test ./...` in `hooks/kd-hook` and `test/pretool.test.ts`. A new kd-hook reaches users with the next release; until then the tool waits on the deck while a gate is on, which is the safe side.

### 6.3 Companion: hub connection and approval prompts

**Relies on** (all private)

- The command `kiro.agentRegistry.getAgentEndpoints`, returning `[{windowId, port, token, folders}]`.
- A WebSocket at `ws://127.0.0.1:<port>?token=<token>`, a normal ACP `initialize`, and the hub treating the client as an observer that receives every `session/request_permission`.
- The request shape: `{sessionId, toolCall:{toolCallId, title}, options:[{optionId, name, kind}], _meta.kiro:{toolId, command, consent:{capability, resource}, consentRound}}`, with option kinds `allow_once` and `reject_once`.
- Answering with `_kiro/permission/respond {toolCallId, optionId, _meta.kiro.rejectionReason}`.
- A `session/update` with `_meta.kiro.kind = "interaction_resolved"` when an ask ends (since 1.6.8 with `selectedOption`), and `_kiro/sessions/changed` for the roster.
- The hub's `sessionId` being the same value as the hook's `session_id`.

**Code:** `src/companion/extension.ts` (`getAgentEndpoints`, `answerAsk`), `src/companion/hub.ts` (`HubClient`, `respond`, `pickEndpoint`), `src/companion/ask.ts` (`parsePermissionAsk`, `parseAskResolved`), `src/companion/bridge-link.ts`; on the bridge side `src/bridge/companion.ts` and `onCompanionAsk` in `src/bridge/index.ts`.

**Fails as**

- `ki-deck status` shows no companions: the extension did not load, found no endpoint, or the bridge did not prove itself (Windows; the trace then has an `event: refused` line). The trace has `started` but no connection.
- Companions connected, but Kiro's prompts do not reach the deck: the request shape changed and `parsePermissionAsk` returns nothing. Kiro's dialog keeps working, which is the intended fallback.
- A press on Allow does nothing in Kiro: the answer method or the option kinds changed.
- A prompt stays on the deck after it was answered in Kiro: `interaction_resolved` changed.

**Confirm:** the companion trace records every hub message without the token. Look at the newest `session/request_permission` line and compare it with the shape above. In Kiro's `extension.js`, search for `getAgentEndpoints`, `AgentMuxServer`, `_kiro/permission/respond`, `interaction_resolved`, `subscribeToSession`.

**Repair:** adjust the parsers in `ask.ts` and the methods in `hub.ts`. Keep the observer connection free of any request that names a session: such a request subscribes the client to that session, and subscribers change Kiro's behavior (`CONTEXT.md` section 7). Tests: `test/companion.test.ts` (parsers and `HubClient` against a fake socket), `test/companion-bridge.test.ts`. After the fix, bump the companion version (`extension/package.json`; a test compares it with `VERSION` in `extension.ts`) so open windows offer the reload.

### 6.4 Model, Effort and Autonomy for IDE chats

**Relies on** (private)

- Reading `~/.kiro/sessions/<key>/<sessionId>/session.json` with the fields `modelId`, `effortLevel`, `autopilot`, `agentMode`, `workspacePaths`. The key is the first 16 hex digits of sha256 of the workspace's real path; on Windows of the path written with `/` and in lowercase (`kiroWorkspaceKey` in `src/bridge/paths.ts`, verified on Kiro 1.7.2).
- `session/set_config_option {sessionId, configId, value}` through the hub, returning `configOptions` with `model`, `effortLevel`, `autopilot`.

**Code:** `src/bridge/ide-settings.ts` (the file read, its size limit), `kiroWorkspaceKey` in `src/bridge/paths.ts`, `setConfigOption` in `src/companion/hub.ts`, `requestConfig` in `src/bridge/companions.ts`, and `settingsTarget`, `applySetting`, `probeIdeSettings` in `src/bridge/index.ts`.

**Fails as:** the three keys are blank for IDE chats (file not found or fields renamed), dim (the probe failed, so they are read-only), or flash an error on press (the set call was refused). Deck sessions are unaffected.

**Confirm:** `ls ~/.kiro/sessions/` and open one `session.json`; compute the key for a workspace and see whether the folder exists. For the set call, the companion trace shows the request and Kiro's answer.

**Repair:** adjust the field names or the key rule, the option IDs in `companions.ts`. Never write the file to "fix" a value. Tests: `test/ide-settings.test.ts`, `test/endpoint.test.ts` (the key on Windows), the config tests in `test/companion-bridge.test.ts`.

### 6.5 Context ring and showing a chat

**Relies on** (private): `_kiro/session/context {sessionId, subcommand:"show"}` returning a `breakdown` whose parts carry `percent`; the command `kiroAgent.viewSession(sessionId)`; for kiro-cli in Kiro's own terminal, `Terminal.processId` among the agent's ancestors (the `pids` in the companion's `terminal` command).

**Code:** `contextFromShow` in `src/companion/ask.ts`, the context call in `hub.ts`, `src/companion/context.ts` (the poller, on short-lived connections), `viewSession` and the terminal lookup in `extension.ts`.

**Fails as:** no CTX ring on IDE Session keys; a Session key press brings the window forward but leaves another chat showing.

**Confirm:** the trace shows the context request and reply. For the command, search Kiro's `package.json` and `extension.js` for `kiroAgent.viewSession`; `CONTEXT.md` section 9 lists the other session commands seen.

**Repair:** adjust `contextFromShow`, or switch to another command. Both features are optional: if the interface is gone, remove the call and leave the rest.

**Claude Code's and Copilot's context ring** (private formats): the bridge reads the last part (256 KiB, then 4 MiB) of the log the hook event names in `transcript_path`, after PostToolUse, PostToolUseFailure, Stop and SessionStart (one read per session per 1.5 s). Claude Code (2.1.347): the transcript `~/.claude/projects/<folder>/<session>.jsonl`; the newest `type: "assistant"` line that is not `isSidechain` and not model `<synthetic>`; `message.usage.input_tokens + cache_creation_input_tokens + cache_read_input_tokens` of the hook payload's `context_window.context_window_size` (tool events and Stop carry it; without it, no ring). Copilot (copilot-agent 1.0.122): Stop names `~/.copilot/session-state/<session>/events.jsonl`, and tool events are read from that same folder; the newest `session.usage_record` has `data.usage.inputTokens` and `maxPromptTokens`. Only paths inside `~/.claude/projects` (or `CLAUDE_CONFIG_DIR`) and `~/.copilot/session-state` (or `COPILOT_HOME`) are read. **Code:** `src/bridge/transcript-context.ts`, called from `observe` in `src/bridge/index.ts`. **Fails as:** no CTX ring on a Claude Code or Copilot Session key. **Confirm:** `GET /v1/sessions` shows `contextPercent`; compare with Claude Code's `/context`. Seen live 2026-12-15: a VS Code chat at 35.5 % of a 1M window.

**Claude Code's panel in Kiro** (companion 0.10.0, feature `claude-session`): the bridge raises the window by its folder, waits `LINK_DELAY_MS`, then sends `{kind: "claude-session", sessionId}`; the companion opens Claude Code's documented link `<vscode.env.uriScheme>://anthropic.claude-code/open?session=<id>` after `vscode.env.asExternalUri`, which addresses the link to its own window. A companion without the feature gets nothing, and the focus plan opens `kiro://…` through the OS instead (`planVsCode` in `focus.ts`). Kiro's `focus` command (`viewSession`) goes to Kiro's own chats only. kd-hook marks Claude Code in Kiro by `__CFBundleIdentifier` on macOS and by `Kiro.exe` among the ancestors on Windows (`resolveAgentOrigin`). **Code:** `showClaudeSession` in `extension.ts`, `Bridge.focus` and `showInWindow` in `src/bridge/index.ts`. **Fails as:** the Kiro window comes forward but shows another conversation, or a second window gets it; the companion log says `SHOW Claude Code session …`.

### 6.6 Deck sessions

**Relies on** (ACP is public; these details are Kiro's)

- `kiro-cli acp --agent-engine=v3` over stdio.
- `session/new {cwd, mcpServers, _meta.kiro:{modelId, effortLevel}}` returning `configOptions`; `session/prompt` with the text under `prompt` (not `content`); `_session/steer {sessionId, message}`; `session/cancel`; `session/set_config_option`; `session/close`.
- `session/update` notifications with tool calls and `_meta.kiro` (credits per turn, failure reasons); `session/request_permission` with `_meta.kiro.type = "turn_approval"` for the review step.
- No global hooks firing for ACP sessions.
- On Windows: kiro-cli leaves its agent as a separate process, so stopping it ends the whole tree (`endProcessTree` in `src/bridge/system.ts`, `taskkill /T`).

**Code:** `src/bridge/deck.ts` (`DEFAULT_ARGS`, `DeckHost`, helpers `parseSettings`, `toolNameOf`, `turnCredits`), `src/bridge/acp.ts` for the transport.

**Fails as:** `ki-deck deck start` returns an error; a session starts but its key stays idle (updates changed); Stop or a prompt key flashes a refusal; approvals of deck sessions are answered "cancelled" (the safe default for an ask ki-deck cannot read).

**Confirm:** drive `kiro-cli acp` by hand with newline-delimited JSON on stdin (`initialize`, then `session/new`) and read the replies; the stderr tail of the child is in the plugin log. Use a cheap model: this spends credits. `README.md` section 13, question 16, has the shapes last seen.

**Repair:** adjust `deck.ts`. Tests: `test/deck.test.ts` runs the bridge against a fake `kiro-cli acp` script; change the fake to the new shape first, then the code.

### 6.7 Credits

**Relies on** (private): `_kiro/account/getUsage {}`, answered with `{success, data:{planName, billingCycleReset, usageBreakdowns:[{used, limit, percentage, …}]}}`. The bridge asks, in order: a running deck session's kiro-cli; an open Kiro window through its companion (0.9.0 or later: the window's own agent answers, so nothing is started); a kiro-cli started for it after `initialize`. `ki-deck status` names the source that answered (`usageSource`).

**Code:** `fetchAccountUsage` in `src/bridge/index.ts`, `requestUsage` in `src/bridge/companions.ts`, the usage call in `src/companion/hub.ts`, `parseUsage` and `UsageClient` in `src/bridge/usage.ts`.

**Fails as:** the Credits key shows no number or an error text; `usageSource` falls back from `kiro` to `kiro-cli`, or `usage` is missing from `ki-deck status`.

**Confirm:** the companion trace shows the window's `_kiro/account/getUsage` and its answer; for kiro-cli, the same hand-driven `kiro-cli acp` as in 6.6. A sample of the last known answer is in `test/usage.test.ts`.

**Repair:** adjust `parseUsage`. If the method is gone, the key should say "unavailable" and stop polling; do not fall back to parsing chat output or to private web endpoints.

**Claude Code's limits** (observed, Claude Code 2.1.346): `claude -p /usage --output-format stream-json --verbose --no-session-persistence`, run in `~/.ki-deck` with `KI_DECK_PROBE=1`, prints an `assistant` line with `usage_report.rate_limits.limits`: rows of `kind` (`session`, `weekly_all`, `weekly_scoped` with a `scope`), `percent`, `resets_at` (ISO with microseconds), `is_active`. No turn, no cost, but one request to Anthropic's `/api/oauth/usage`, which allows only a few per 5 minutes per login and then answers 429 (seen 2026-12-15, Claude Code 2.1.347: its debug log says "429 remembered for this bearer; not asking again for 300s", and the report then has `rate_limits.limits: null` and its last known text, from a window that may have reset). So the bridge reads Claude Code's limits at most once every 5 minutes, presses included (`CLAUDE_LIMITS_GAP_MS`, `floorMs` in `UsageMonitor`), and `limits: null` is reported as such, not as an API key. The binary: `claude` on the PATH, else `~/<editor>/extensions/anthropic.claude-code-<version>[-<platform>]/resources/native-binary/claude[.exe]` (`claudeInEditors`). **Code:** `parseClaudeUsage`, `ClaudeUsageClient`, `findClaude` in `src/bridge/agent-usage.ts`; the probe marker is `isProbe` in `hooks/kd-hook/main.go`. **Fails as:** the Limits key says "unavailable"; `limits.claude.error` in `ki-deck status` has Claude Code's words. If the report moves, adjust the parser; do not read Claude's OAuth token or call Anthropic's API with it (Anthropic does not allow third parties to handle Claude.ai credentials).

**Copilot's AI credits** (private): `gh api --hostname github.com /copilot_internal/user`, the endpoint Copilot's own clients read their quota from: `copilot_plan`, `quota_reset_date`, `quota_snapshots.premium_interactions` (`entitlement`, `credits_used`, `quota_remaining`, `overage_count`, `unlimited`). Where `token_based_billing` is true the units are AI credits in hundredths of what GitHub's billing page shows (seen 2026-12-15: `entitlement` 22000 and `credits_used` 33 for the page's "0.3267 of 220"), and `quota_remaining` did not move over a night of use, so `credits_used` is read; otherwise premium requests, entitlement less quota remaining, and for Copilot Free `monthly_quotas` with `limited_user_quotas`; `access_type_sku: "no_access"` for an account without a seat. With `usage.copilotAccount`, `gh auth token --user <login>` first, its output passed to `gh api` as `GH_TOKEN` only. Without it, the companion in VS Code (0.11.0) is asked first: it calls the same URL on `api.github.com` with VS Code's GitHub session for Copilot's scopes (`["user:email"]`) and posts back only what `parseCopilotUser` reads; gh is the fallback (README 7.4). **Code:** `parseCopilotUser`, `CopilotUsageClient` in `src/bridge/agent-usage.ts`; `requestCopilotUsage` in `src/bridge/companions.ts`; `src/companion/copilot.ts` and `reportCopilotUsage` in `extension.ts`. **Fails as:** the Premium key says "unavailable"; `limits.copilot.error` names VS Code's answer, gh's, or both; `copilotSource` in `/v1/health` says which answered last. If the endpoint goes, set `usage.copilot` to default `false` and say so in the release notes; the replacement to try is Copilot SDK's `account.getQuota`, once the SDK speaks the Copilot CLI's protocol (SDK 1.0.34 speaks v3, CLI 1.0.126 v4).

### 6.8 Surface and process detection

**Relies on** (observed)

- The hook's parent being the agent process, possibly with one shell between (`sh`, `bash`, `zsh`, or `cmd.exe` on Windows).
- macOS: IDE hooks running with `__CFBundleIdentifier=dev.kiro.desktop` and no terminal; the IDE agent being a "Kiro Helper (Plugin)" process that lives as long as the window.
- Windows (and Linux, to be confirmed): the IDE's agent running inside the Kiro executable itself (`Kiro.exe`), with no terminal.
- kiro-cli 3.x running its agent as a process whose path contains `/kiro-cli/`, below the process that owns the terminal (up to two levels).
- `TERM_PROGRAM`, `ITERM_SESSION_ID`, `TERM_SESSION_ID`, `WT_SESSION`, `TMUX_PANE` being passed through to hooks.

**Code:** `resolveOrigin`, `isShell`, `isKiroApp`, `isKiroCliAgent` in `hooks/kd-hook/origin.go`; the process lookups `procs_darwin.go` (sysctl, no `ps`), `procs_linux.go` (`/proc`), `procs_windows.go` (one Toolhelp snapshot); the `X-KD-*` headers read in `src/bridge/server.ts`; `harnessAlive` in `src/bridge/sessions.ts`; `planFocus` in `src/bridge/focus.ts`; `isKiroWindow` in `bin/ki-deck.mjs` (doctor's per-window check).

**Fails as:** IDE chats shown with the terminal icon in their badge or the reverse; a Session key press activates the app but not the right tab or terminal; sessions removed while still open ("process-exited" in the plugin log) or never removed.

**Confirm:** with the tracing wrapper from 6.1, add `ps -o pid=,ppid=,tty=,comm= -p $PPID` (and its parents) and `env` to what it records. Compare with `CONTEXT.md` section 9 ("kiro-cli 3.0.0", "IDE harness").

**Repair:** adjust the rules in `origin.go`. Keep it cheap: kd-hook starts no other process, and IDE hooks must not pay for kiro-cli's extra lookups. Tests: `hooks/kd-hook/origin_test.go`, and `test/bridge.test.ts`, which runs a test build of kd-hook (`-tags kdtest`) with staged process trees (`KD_HOOK_TEST_PROCS`) and another OS's rules (`KD_HOOK_TEST_GOOS`).

### 6.9 Paths and names

| Name | Used for | Code |
|---|---|---|
| Bundle ID `dev.kiro.desktop` | Focus (`open -b`), surface detection, the ID of Kiro's sessions on every OS | `KIRO_BUNDLE` in `src/bridge/focus.ts`, `kiroBundle` in `hooks/kd-hook/origin.go` |
| `ApplicationsToMonitor`: `dev.kiro.desktop` (macOS), `Kiro.exe` (Windows) | Stream Deck reports Kiro quitting | `manifest.json`, `applicationTerminated` in `src/bridge/index.ts` |
| `/Applications/Kiro.app` or `~/Applications/Kiro.app`, its `Contents/Resources/app/bin/code` | Versions, installing the companion when the `kiro` command is missing, `ki-deck config` and uninstall | `scripts/install/macos.mjs`, `KIRO_APPS` and `kiroCommand` in `bin/ki-deck.mjs` |
| `%LOCALAPPDATA%\Programs\Kiro\Kiro.exe` or `%ProgramFiles%\Kiro\Kiro.exe`, `bin\kiro.cmd`, `resources\app\out\cli.js` | The same on Windows; `Kiro.exe <folder>` for focus | `scripts/install/windows.mjs`, `findWindowsApp` in `src/bridge/system.ts`, `kiroCli` in `bin/ki-deck.mjs` |
| `%LOCALAPPDATA%\Programs\Microsoft VS Code\Code.exe` or `%ProgramFiles%\Microsoft VS Code\Code.exe`, else next to `bin\code.cmd` | Focus of Claude Code and Copilot chats in VS Code on Windows: `Code.exe <window folder>` | `findWindowsApp` in `src/bridge/system.ts`, `planEditorByPath` in `src/bridge/focus.ts` |
| `Contents/MacOS/Kiro` with `ELECTRON_RUN_AS_NODE=1` | The launcher's last Node | `bin/ki-deck` |
| `kiro --install-extension <vsix> --force`, `~/.kiro/extensions/` | Companion install, `doctor`, uninstall | `scripts/install/core.mjs`, `bin/ki-deck.mjs` |
| `~/.kiro/hooks/` | The hook file | `scripts/install/core.mjs` |
| `~/.kiro/sessions/<key>/` | IDE settings (6.4) | `src/bridge/ide-settings.ts` |
| `~/.kiro/workspace-roots/<key>/permissions.yaml` | `ki-deck permissions` | `cmdPermissions` in `bin/ki-deck.mjs` |
| kiro-cli: Homebrew's `bin`, `/Applications/Kiro CLI.app/Contents/MacOS/kiro-cli`, `%ProgramFiles%\Kiro-Cli` | Finding kiro-cli | `findExecutables` in `src/bridge/system.ts`, `doctor` |
| `kiro-cli settings chat.agentEngine` (JSON, else text) | `doctor`'s engine check | `agentEngine` in `bin/ki-deck.mjs` |
| Opening a folder a window already has raises that window | Focus | `planFocus` |

**Fails as:** the installer or `doctor` reports something missing that is there; focus opens a new window or nothing.

**Repair:** change the constant. Stream Deck reports "Kiro quit" for short-lived helper processes too, so `applicationTerminated` only drops sessions whose process is gone; keep that.

## 7. Reading Kiro's code

Kiro is not open source; the issue tracker is public (`github.com/kirodotdev/Kiro`). What ki-deck knows about the private interfaces was read from the installed, minified bundles.

| What | File (macOS; on Windows the same below `%LOCALAPPDATA%\Programs\Kiro\resources\app\`) |
|---|---|
| IDE agent: hooks, hub, tools, session files | `/Applications/Kiro.app/Contents/Resources/app/extensions/kiro.kiro-agent/dist/extension.js` (about 18 MB) |
| IDE chat UI: how prompts and hook cards are drawn | `…/kiro.kiro-agent/packages/kiro-ui-agent-chat/dist/assets/*.js` |
| IDE settings and commands the agent declares | `…/kiro.kiro-agent/package.json` |
| kiro-cli agent | `~/Library/Application Support/kiro-cli/kas/<version>-<hash>/node_modules/@kiro/agent/dist/server/acp-server.js` (about 15 MB) |

How to search them:

- The files are single lines of millions of characters. `grep -o` with long ranges fails. Read the file in Python and print a window around each match: `for m in re.finditer(pattern, s): print(s[m.start()-300 : m.start()+700])`.
- Search for strings that survive minification: method names (`_kiro/permission/respond`, `session/set_config_option`), log texts (`[hooks] Hook file`), error messages (`name is required`), event names (`ContextualHookInvoked`), command IDs (`kiro.agentRegistry.getAgentEndpoints`). Variable and function names change with every build.
- Many functions are tagged with their original name as a string, for example `Ht(HM,"emitHookInvoked")`. Searching for `"emitHookInvoked"` finds the tag, and the short name next to it finds the function.
- Schemas are written with a validation library and read almost like the source: `name:Lt().min(1,"name is required")`.
- Before changing ki-deck, confirm what you read with a live test. Code that exists is not always code that runs (feature flags, the V2 and V3 engines).

A note for agents: this work reads how a locally installed application behaves so that the user's own tool keeps working with it. It does not extract secrets or bypass anything. The hub token is obtained through a command Kiro offers to every extension and never leaves the companion. `CONTEXT.md` section 3 ("Note on the model change") records that one model refused to continue this kind of task and why that was a false alarm.

## 8. Stream Deck updates

After a Stream Deck update, check:

1. The plugin starts: the plugin log has a fresh start line, and `ki-deck status` answers.
2. The Node version for plugins: `manifest.json` asks for 24; see whether Stream Deck still provides it (`ls ~/Library/Application\ Support/com.elgato.StreamDeck/NodeJS/`).
3. `npm run validate` with the current `@elgato/cli`: Elgato's manifest rules move with the app.
4. Bundled profiles still install through `ki-deck profiles`, and `ki-deck profiles --replace` still swaps pages (it quits and restarts Stream Deck: ask first).
5. Keys draw (images are SVG data URLs, the working spinner at 8 frames a second), the dials and touch strips (`setFeedback`), the Neo infobar.
6. App monitoring still reports Kiro quitting (`ApplicationsToMonitor`).
7. On Windows: the plugin folder `%APPDATA%\Elgato\StreamDeck\Plugins\`, and the installers' quit and restart (`taskkill /IM StreamDeck.exe`, `StreamDeck.exe` from `%ProgramFiles%\Elgato\StreamDeck`).

Never delete or move profile folders; `CONTEXT.md` section 13 explains the data-loss dialog that follows. Facts about Stream Deck are in `CONTEXT.md` section 10.

## 9. The VS Code base and the companion

Kiro is built on VS Code (Kiro 1.7.2 on VS Code 1.145.0), and the companion is an ordinary VS Code extension. When Kiro moves to a newer base, this is what can break:

| Relies on | Code | Fails as |
|---|---|---|
| `engines.vscode: ^1.100.0` being accepted | `extension/package.json` | The companion does not load; no companion in `ki-deck status` |
| Activation on `onStartupFinished`; `untrustedWorkspaces: limited` (waits in untrusted folders, offers a reload once trusted) | `extension/package.json`, `extension.ts` | No companion, or none in folders trusted later |
| `vscode.commands.executeCommand`, `vscode.window.terminals` and `Terminal.processId`, `workspace.workspaceFolders` (`fsPath`, compared without case on Windows by `pathKey`) | `src/companion/extension.ts`, `hub.ts` | Terminal focus for kiro-cli in Kiro's terminal stops; the window's endpoint is not found |
| `--install-extension` and the extensions folder layout | `scripts/install/core.mjs` | The installer says the companion could not be installed |
| A global `WebSocket` in the extension host (Node) | `src/companion/hub.ts` | No hub connection |
| VS Code (companion 0.11.0): `vscode.authentication.getSession("github", ["user:email"], …)` with `silent`, `createIfNone` and neither (the Accounts menu entry); `onDidChangeSessions`; `globalState`; Copilot Chat's ID `GitHub.copilot-chat` (built in since VS Code 1.150) and `chat.disableAIFeatures`; a global `fetch` | `src/companion/extension.ts`, `copilot.ts` | Copilot's limits come only from gh; the companion's Output channel ("ki-deck") says why |
| VS Code's `code --install-extension`; on Windows its CLI at `<VS Code>\<build>\resources\app\out\cli.js` (VS Code 1.150 keeps its files in a folder named after the build) | `scripts/install/core.mjs`, `windows.mjs`; `codeCli` in `bin/ki-deck.mjs` | The installer warns that the companion could not go into VS Code; `uninstall` asks to remove it by hand |

Confirm with Kiro's "Developer: Show Running Extensions" and the extension host log. These are stable, public interfaces; a break here is unlikely and would affect many extensions, so look for a note in Kiro's changelog first.

Raising the companion's `engines.vscode` and `@types/vscode` (3.3) is allowed only up to the oldest VS Code base among the Kiro versions ki-deck supports.

In VS Code the companion (0.11.0) only reads Copilot's limits; Copilot's and Claude Code's chats reach the deck through their hooks. What else they would depend on, and what to re-check after their updates, is in `COPILOT.md` and `CLAUDE_CODE.md`. VS Code now ships weekly, and Claude Code several times a month.

## 10. Operating system updates

**macOS**

- `doctor` and the installer require macOS 13 or later (`sw_vers`).
- Gatekeeper: kd-hook is a binary; the package build signs it ad hoc. The installer writes it as a new file, so a downloaded package's quarantine flag does not carry over (checked 2026-12-10 with a simulated download). After a macOS update, check that an installed kd-hook still runs: `~/.ki-deck/bin/kd-hook version`. If macOS refuses it, Kiro sees a hook error: the call is not blocked and gates stop gating silently.
- Automation permissions: the bridge and the command quit Stream Deck and focus terminals with `osascript`; macOS asks once per app. The uninstaller app carries the Apple-events entitlement for this.
- The unsigned `.pkg` needs "Open Anyway" in System Settings, Privacy & Security; signing and notarizing are in `TODO.md`.

**Windows**

- Windows 10 or later. The installer `.exe` and `kd-hook.exe` are unsigned: SmartScreen asks once (More info, Run anyway), and company policy (Smart App Control, AppLocker, WDAC) may block an unsigned exe in the profile. If kd-hook is blocked, Kiro sees a hook error, as above.
- The setup question, the idle time and opening files and links (the report, Claude Code's chat link) come from `kd-hook.exe _dialog`, `_idle` and `_open`, so they work where PowerShell runs in Constrained Language Mode, and `_open` takes about 90 ms where PowerShell takes 0.4 to 1.5 s. The plugin uses its own kd-hook for them (`ownKdHook`: the package's, or the repository's build next to a linked plugin), never `~/.ki-deck/bin`'s, which may be older. Only toasts use Windows PowerShell 5.1, and opening files when the plugin has no kd-hook of its own.
- Copilot's hooks start kd-hook directly (`exec` plus `args`), with no shell: through `powershell` each hook cost 0.5 to 0.65 s for PowerShell's start. Claude Code's do the same with `command` plus `args`. Each Copilot event has a second entry for VS Code's older Local harness, which knows no `exec`: `bash` and `powershell` next to `exec: kd-hook _skip`. The Copilot runtime refuses an entry with both ("Specify either 'exec' ... or 'bash'/'powershell'/'command' (shell), but not both — hook will be skipped"), so each event runs once in either harness (`copilotHooks` in `scripts/install/core.mjs` has the details; checked with the runtime's `hooks.discover` against VS Code 1.151). Drop the second entry when the Local harness is gone (announced for February 2027).
- The bridge is a named pipe; the companion and the command check the bridge's proof (`run/bridge.key`) before they send anything, kd-hook the pipe server's account (`src/bridge/endpoint.ts`, `hooks/kd-hook/dial_windows.go`). After a Windows update, check that a companion still connects (`ki-deck status`) and that the trace has no `refused` line.
- The command's folder is on the user's PATH through `HKCU\Environment`.

## 11. Verify and release

**Verify** (all of it, also for a one-line dependency change):

```sh
npm ci
npm run typecheck
(cd hooks/kd-hook && gofmt -l . && go vet ./... && GOOS=windows go vet ./... && GOOS=linux go vet ./... && go test ./...)
npm run build && npm run companion
npm test                    # also once with TZ=UTC: the suite must not depend on the timezone
npm run validate
```

Then, after asking the user (it restarts Stream Deck): `scripts/install.sh --yes`, a new Kiro chat, the first-ten-minutes checks of section 1, and for a Kiro update the silent checks of section 5. The installer keeps the newest 3 backups of each file in `~/.ki-deck/backups/`; to roll back, check out the previous tag and install again.

**Version** (semantic versioning, `make version V=x.y.z`, which sets `package.json`, `package-lock.json`, the manifest and `src/plugin.ts`):

| Change | Bump |
|---|---|
| A repair, or a dependency patch or minor update | Patch (0.14.0 → 0.14.1) |
| Support for a new Kiro feature, product or system; a new key or command | Minor (0.14.0 → 0.15.0) |
| Something users must redo by hand (a hook file they edited, a removed command) | Minor while ki-deck is 0.x, and say so under "Update" in the release notes |

The companion has its own version (`extension/package.json` and `VERSION` in `extension.ts`): bump it only when `src/companion/` or the files it bundles change, because every open Kiro window then offers a reload. Never change a released tag; release a new version.

**Release** (on the Mac; CI is not required, see 3.6):

1. Write the release notes to `tag-msgs/v<version>.txt` (git-ignored) in the form of the earlier ones: a title line, then Fixed, Changed, New and Update sections; the Update section says whether the Kiro side, the companion or the profiles change.
2. `make version V=<version>`, commit "Release <version>", `git tag -a v<version> -F tag-msgs/v<version>.txt`.
3. `.github/scripts/release.sh --build-only v<version>` builds every file from a clean worktree of the tag into `dist/` (the `.streamDeckPlugin`, the `.pkg`, the `-setup.exe`, `HANDBOOK.pdf`, `SHA256SUMS`) and runs the checks on the way. Look inside before publishing: `shasum -a 256 -c SHA256SUMS`, the setup folder of the plugin package, the uninstaller app in the `.pkg`.
4. With the user's go: `git push origin main v<version>`, then `.github/scripts/release.sh v<version>` (builds again from the tag and creates the GitHub release with the tag's message). A beta: `release.sh --prerelease v<version>`, so the earlier release stays "Latest".

**Afterwards:** update the version table in section 1 and add an entry to section 12.

## 12. Update log

Newest first. One entry per update: what was installed, what broke or changed, what ki-deck changed, what was not checked.

### 2026-12-18: plugin 0.16.2 beta: turns that Esc or an API error ends; 0.16.1 hid every Claude Code session

**Released** as a GitHub pre-release (0.14.0 stays "Latest"), right after 0.16.1, whose release notes now say not to use it.

**Found:** 0.16.1 told a nested `claude -p` run by `CLAUDE_CODE_CHILD_SESSION`, which Claude Code also sets for every hook command (its env-vars reference), kd-hook included: every Claude Code session counted as unattended, none reached the deck and no prompt was held (gates and lockdown still worked). Found by reading Claude Code's reference while looking for more such cases, before anyone installed it; the tests had given kd-hook no Claude Code hook variables. Also from that reading: a turn that an API error or Esc ends sends `StopFailure` or `Interrupt` instead of `Stop` (Interrupt from Claude Code 2.1.335), and ki-deck's hook file had neither, so a held prompt and "Working" stayed until the next prompt.

**Changed:** nested runs are told only by a `claude` process above the harness; the tests give kd-hook `CLAUDECODE` and `CLAUDE_CODE_CHILD_SESSION` as Claude Code does. The hook file gains `StopFailure` and `Interrupt` (kd-hook `observe`), which end the turn as Stop does and take held prompts off the deck; Claude Code 2.1.350's `claude plugin validate` accepts the file. Not yet live: either event, and a nested run on 0.16.2.

**Still open, for after the colleague's test:** `claude -p` runs that no Claude Code started (a script in Terminal, cron or launchd, a git hook, Kiro's agent) are still shown and their prompts held (deciding it needs a way to tell print mode from the hook, to be tried live); with a gate on, every gated call of an unattended run waits up to 590 s on the deck (an immediate "ask" would deny it in a `-p` run at once); a prompt answered on the phone (Remote Control) leaves the deck only at Claude's next call, as a No in the panel.

### 2026-12-18: plugin 0.16.1 beta (do not use): a No in the VS Code panel stayed on the deck

**Released** as a GitHub pre-release the evening before the colleague's Windows test of 0.16.0; its notes now say not to use it (see 0.16.2 above).

**Found** on the maintainer's Mac (Claude Code in VS Code, the 0.16.0 code): a `git add` prompt answered No with a click in the panel stayed on the deck as "Needs you? Allow shell: git add …" for over ten minutes, first in the queue, so Allow and Deny aimed at it while newer prompts waited behind it. kd-hook's trace: the call's PreToolUse at 12:09:51, no PostToolUse or PostToolUseFailure, kd-hook `permission` still running (the panel does not end the hook after a No either), and Claude's next call (a Write) at 12:10:31; no Stop, since the turn went on. The terminal ends the hook on a No, so it never showed there.

**Found too, the same day:** "repo needs you" Session keys for a folder the maintainer never opened, and a press opened a new VS Code window on it. They were `claude -p` runs that an eval script (`run_evals.py`) started, which Claude Code's VS Code panel ran in `melp-ansible`. They inherit the panel's `CLAUDE_CODE_ENTRYPOINT=claude-vscode`, so kd-hook took them for VS Code chats, and with 0.16.0 their prompts were held on the deck. A `claude -p` with no prompt host denies such a call by itself, so holding it stalled the evals for up to 8 hours. The process list has the panel's `claude` above the script. (Their `CLAUDE_CODE_CHILD_SESSION=1` is no sign: Claude Code's env-vars reference says it sets it for hook commands too, kd-hook included. 0.16.1 used it and so hid every Claude Code session from the deck; 0.16.2 uses only the process list.)

**Changed:** a held prompt for a shell, file or plan tool leaves the deck at the next PreToolUse of the same conversation (the same `agent_id`, "" for the main one), also for the same command again: Claude Code runs those tools one at a time. Its pending call goes too (`toolDropped`). Not for other tools (reads, web, MCP), which Claude Code may run side by side, and not on another call's PostToolUse, which may be a call that ran alongside. Tests: a No then a Write, the same command retried, a subagent's call, a read beside a held WebFetch.
- A Claude Code session is `unattended` when a `claude` process runs above its harness (`claudeAbove` in `origin.go`; a terminal's `claude` has a shell above it). kd-hook then reports nothing (one trace line per event says so) and never holds its PermissionRequest; gates and lockdown still apply, as for ki-deck's own usage probe. Tests: the process tree seen here on macOS and Windows, the panel with the variables Claude Code gives every hook, a terminal on macOS and Windows, end to end with a gate and lockdown.

### 2026-12-16: plugin 0.16.0 beta (companion 0.11.1): a colleague's debug report on 0.15.1 (Windows 11 Enterprise), what ~/.ki-deck keeps, Claude Code's own prompts

**Released** as a GitHub pre-release (0.14.0 stays "Latest"), for the colleague's Windows test of the hook timing.

**Installed (his PC):** Windows 11 Enterprise 26200, Stream Deck 8.0.0 with Node 24.22.1, VS Code 1.151.0 with Copilot (runtime harness), companion 0.11.0 in VS Code; no Kiro IDE, no kiro-cli, no Claude Code.

**Found:**
- His Copilot chats reach the deck now (0.15.1's `exec` hook entries), and Copilot's limits come through VS Code. The Deck folder does nothing on his PC: every key in it needs a deck session (kiro-cli) or a Kiro IDE chat, and he has neither.
- Copilot's hooks took 0.4 to 1.6 s each, and the first chat after a VS Code start 5.3 s (a sessionStart timeout; kd-hook still delivered the event: the runtime stops waiting but does not end the hook, github/copilot-cli#2893). Lined up with kd-hook's trace, 70 to 80 % of each passed before kd-hook's first line (283 to 1278 ms), 75 to 279 ms in kd-hook, 18 to 91 ms after it. Starting kd-hook from PowerShell took 95 ms on average against 61 ms for `cmd.exe /c exit`, so a check of kd-hook at every start is not the cause. Open: whether the time before goes to the Copilot runtime or to starting a process from it.
- Once the bridge answered a SessionStart after more than 1 s (kd-hook: "no answer within 1s"); the plugin log has nothing that says why.
- On the maintainer's Mac, `~/.ki-deck` held 125 MB: 67 MB of companion traces (one Kiro window wrote 58 MB in 7 hours, 45,721 hub messages), and 240 KB of ledger a day with no end. The companion traced every hub message verbatim, chats and diffs included, and `debug-report` copied the last 60 lines of up to three traces unfiltered.

**Changed in ki-deck:**
- kd-hook's trace carries kd-hook's time and its steps (`launch` from the process's creation on Windows and macOS, `stdin`, `procs`, `seen`, `connect`, `answer`). `debug-report` lists the newest two Copilot chats run by run against the trace (before, split at the process's creation; kd-hook; after), measures 11 starts of kd-hook next to a system program, and fixes the median of an even count.
- The bridge logs each report it answered 250 ms or later, and every event-loop stall of 250 ms or more (a 100 ms timer's lateness; Node 26's `monitorEventLoopDelay` reported 21 ms for a 400 ms block); the newest 10 stalls are `stalls` in `/v1/health`.
- Companion 0.11.1: the trace keeps the companion's own events by IDs, kinds and statuses only (no hub message, command, path or text), stays under 512 KB plus one `.1`, and a window that starts removes the traces of closed ones. `debug-report` copies only such lines, also from older companions' traces.
- Retention: the ledger keeps 366 days (as many as `ki-deck report` reads), the setup logs the newest 5, activity reports 10, debug reports 5. kd-hook's trace was bounded already. A switch to turn the trace off was weighed and left out: it costs about 0.04 ms a hook here, about 4 ms on Windows, and a switch would cost each hook a file read.
- Claude Code's own prompts on the deck (found on the maintainer's Mac: Claude Code asked in VS Code and the deck showed nothing, because the shell gate was off and nothing else brought Claude Code's prompts to the deck). Its hook file gains `PermissionRequest` (`kd-hook permission --agent claude`, timeout 600 s), which Claude Code runs only when its own rules leave a call to the user; its docs say a host's prompt (the VS Code panel's) runs alongside the hook and whichever decides first applies. From the panel the bridge holds it as an approval with `source: "permission"`, as the companion does with Kiro's prompts: Allow, Deny (with the reason as Claude's `message`), Decide in Claude Code and the timeout (always back to the panel) answer it, lockdown denies it, and a gate going off leaves it. An answer in VS Code ends it: the hook's connection closes, or the call's PostToolUse or PostToolUseFailure (same tool and input), or Stop, a new prompt, the session's end (`by: "in-app"`). A call the deck handed to the panel through a gate (`handed`) is not held again. The terminal's prompts are held the same way (see below); only Claude's own questions are reported, never held: the call is `asking`, so its Session key shows "Needs you?" at once.
- First live test on the maintainer's Mac (Claude Code 2.1.346 in VS Code, 15:45 to 19:02 local), from kd-hook's trace, the ledger and `pmset -g log`: the panel shows its prompt while the hook waits; four Bash prompts were allowed on the deck within 2 to 30 s; one was allowed in the panel after 575 s and left the deck with its PostToolUse, while kd-hook still ran (so the panel does not end the hook). Two faults: (1) a prompt at 18:41 left the deck after the gate's 585 s while the Mac slept (Node's timers count the sleep), and at 19:02 the panel still asked with nothing on the deck; Claude Code would have ended the hook at its 600 s default anyway. Now the hook may run 8 hours (`PERMISSION_HOOK_SECONDS`), kd-hook and the bridge hold it that long, and it leaves with its session. (2) Claude's own multiple-choice question (`AskUserQuestion`) showed as a "tool" request and a Deny on the deck refused it; it and `ExitPlanMode` need the answer as the tool's input, which the deck cannot give, so they are reported (Needs you? at once), never held. Also: lockdown no longer denies a read's prompt, and the stall monitor takes a gap of 30 s or more for the system sleeping (it had logged each 15 to 17 min maintenance sleep as a stall).
- The terminal: a throwaway project hook (`PermissionRequest` with `sleep 20`) in Terminal with Claude Code 2.1.349 in `--permission-mode default`: the prompt showed at once while the hook ran, as in the VS Code panel. So the terminal's prompts are held for the deck too. A first try showed no prompt at all: that session ran in auto mode (`permissionMode: auto` in its transcript, apparently the account's default; `autoDefaultNoticeOnAccount` in `~/.claude.json`), whose own check approved `touch` and `curl`, so no `PermissionRequest` ran.
- Answered from the deck in the terminal (`--permission-mode default`) on the maintainer's Mac: works.
- Claude's own questions, chosen by the maintainer from four options (only "Needs you?"; plus what it asks; plan approval on the deck; picking options on new keys): the second and third. `ExitPlanMode` is held as category `plan`; Allow returns `behavior: allow` with the tool's input (the plan Claude Code put in) as `updatedInput`, which its hooks reference requires for this tool; Deny returns a message that sends Claude back to planning, with a deny-with-reason key's text as feedback. `AskUserQuestion` stays unheld; it counts as asking from its PreToolUse, its Session key shows its first question's label, and the request banner shows all its questions and options in amber while no approval waits (`waitingQuestion`), until the call ends or the session is pressed. A plan approved from the deck goes on in the session's current mode; Claude Code's own dialog also offers to switch to accepting edits, which the deck cannot.
- Live tests before the release (Claude Code 2.1.349, Terminal and VS Code 1.150.0, the maintainer's MK.2), followed in kd-hook's trace, the ledger and the plugin log: Allow and Deny on the deck in both (the terminal's prompt closes by itself); a No in the terminal ends the hook, so the request leaves the deck within the second (`cancelled`); a plan approved from the deck in both (Claude leaves plan mode and goes on; VS Code then accepts edits), and one sent back with "Keep the change minimal" (Claude revised it within 4 s and asked again); a multiple-choice question in both ("Needs you?", the amber banner in the Reasons folder, cleared after the answer). Found and fixed: the plan key read "plan: plan: …" (Claude titles plans "Plan: …"), and the question key "question: Nam…" (now "asks: …"). In a full-screen terminal at least 110 columns wide, Claude Code's plan sidebar (2.1.346 and later) takes Shift+Tab's plan mode, and a plan from the sidebar calls no `ExitPlanMode`: start with `claude --permission-mode plan`.
- Open: a No in the VS Code panel (no PostToolUse; the deck lets go at Stop or the next prompt, or a press on Decide in Claude Code clears it). Found and fixed on 2026-12-18, see there.

**Ran here (macOS):** `tsc`, vitest (529 tests, with an end-to-end test of `kd-hook permission` against a running bridge: allow, deny with a reason, answered in Claude Code, handed, gate off, lockdown, terminal, plans, questions), `go test` (also `-tags kdtest`), `go vet` for Windows, Linux and macOS, the build of every kd-hook target, the companion `.vsix`, `validate`, `debug-report` against a throwaway home, a real 400 ms block caught by the stall timer, and the live tests above. **Not checked:** `GetProcessTimes` on Windows (compiled and vetted only), the new trace and report on the colleague's PC, companion 0.11.1 in a Kiro window, Claude Code on Windows.

### 2026-12-15: 0.15.0 tried on Windows (fixes for 0.15.1)

**Installed:** Windows Server 2022, Stream Deck 8.0.0 with Node 24.22.1, Kiro IDE 1.7.2 with companion 0.10.0, VS Code with Claude Code's extension 2.1.347 and Copilot Chat; no Node.js, npm, Go or gh of its own.

**Found:**
- The installer next to a developer's link said only "update it with scripts\install.cmd". Its message now also says to run `ki-deck uninstall` first (it removes the link, not the checkout) to switch to the installer.
- A Claude Code session that was open while ki-deck installed reports nothing until `/reload-plugins`, as `doctor` says. The last page of both installers now says so (and to start new Copilot chats); the setup notification still does not.
- A press on a Claude Code or Copilot chat in VS Code said "could not focus": there was no focus plan for VS Code chats on Windows. A failed focus also left the finished turn unseen, so the Inbox stayed red and its next press went to the same chat again. Now a press marks the turn seen either way, and `Code.exe <window folder>` plus Claude Code's link raise the chat (`planEditorByPath`).
- Session keys and dials show the agent badge even with one agent (the user found the switch inconsistent).
- Open: a press on a VS Code chat takes 2 to 4 s until the window shows it (`Code.exe <folder>`, then the 400 ms link delay and a PowerShell start of about 1.5 s for the Claude Code link).
- Claude Code and Copilot sessions in VS Code showed no context-window gauge. Now the bridge reads it from the log their hooks name (6.5); seen live at 35.5 % for a Claude Code chat in VS Code.
- Claude Code's limits stopped: Anthropic's usage endpoint answered 429, after ki-deck had read `/usage` once a minute while an agent worked, after every turn and on every key press. Claude Code then reported `limits: null`, which ki-deck took for an API-key login. Now at most once every 5 minutes, presses included, and the key keeps the last reading meanwhile (6.7). Other Stream Deck plugins that read this endpoint poll every 2 minutes or more and back off on 429; one avoids it by taking `rate_limits` from Claude Code's status line (documented for the terminal; CLAUDE_CODE.md infers the VS Code panel runs none).
- Copilot's limits needed gh. Now the installer also puts the companion (0.11.0) into VS Code, which reads them with VS Code's own GitHub sign-in (`vscode.authentication.getSession("github", ["user:email"])`, the user allows it once), so the token stays in VS Code and Copilot users need no gh; gh stays the fallback and the only way for `usage.copilotAccount`. The window asks only once the deck has seen a Copilot chat (or a key is set to Copilot), and only the newest VS Code window is asked, so the question comes once. Open: whether `["user:email"]` matches Copilot Chat's own session in VS Code 1.150 (then VS Code's dialog only asks to allow ki-deck) or starts a second GitHub sign-in.

- Each Copilot hook took 0.5 to 0.65 s (Copilot's session log, `hook.start` to `hook.end`), against a few milliseconds on the Mac: Copilot started Windows PowerShell 5.1 for every `powershell` command, which alone takes about 0.49 s here (`pwsh.exe` is used when it is on the PATH). Copilot's hook format has `exec` plus `args` for a program without a shell (GitHub's reference says "Copilot CLI only"; the runtime that VS Code 1.150 and 1.151 bundle parses it too: `HookConfig` in `runtime.node`). The hook file now uses it: kd-hook started directly takes 51 ms, of which about 40 ms is this PC starting any program (`cmd.exe /c exit` takes 37 ms).
- An `exec`-only hook file left VS Code's Local harness without hooks: its parser reads `command`, `bash`, `powershell`, `windows`, `linux` and `osx`, and skips an entry with none of them. The Copilot harness is VS Code's default (`chat.defaultToCopilotHarness`, since 1.134), but an organization can make Local the default by policy (`ChatTemporaryDefaultToLocalHarness`, 1.142 and later) and anyone can pick it for a chat. The Copilot runtime in turn refuses `exec` next to any shell field (also `windows`) and runs shell-only entries through PowerShell, so no single entry serves both. Now each event has two: `exec` for the runtime, and `bash`/`powershell` plus `exec: kd-hook _skip` for the Local harness, which the runtime skips with one log line (VS Code writes it to `agenthost.log`, not the chat). Checked by starting the runtime of VS Code 1.151 with a throwaway `COPILOT_HOME` and asking `hooks.discover` which entries load.
- A press on the Today key (or a hold on Credits) showed nothing for seconds: the key flashed only after PowerShell's `Start-Process` had exited (0.4 s warm, more cold), and the browser then took its own time. The report itself takes about 10 ms. Now the key flashes at the press, and files and links open through `kd-hook _open` (ShellExecuteW, about 90 ms), which also speeds up Claude Code's chat link on a press.
- A colleague's session did not show up; the cause is not known. Two gaps that can do it: a setup run with Stream Deck's PATH (older than a VS Code installed since, or no `code` on it) and no `~/.copilot` skipped Copilot's hooks, and Claude Code's VS Code extension before its first run (no `~/.claude`) skipped Claude Code's; and nothing offered them later, because the plugin checked only Kiro's hook file. Now VS Code found by its install folder or `~/.vscode`, and Claude Code's extension, count; and the plugin offers "Update" when an agent is there without hooks.
- For the next such report: `ki-deck debug-report`, kd-hook's trace (`logs/kd-hook.log`) and the install log (`logs/install-<time>.log`). The installer's texts and pages now name Claude Code and Copilot.
- What that report shows for a Copilot user whose chats do not appear: whether Copilot ran ki-deck's hooks at all, how long they took and how they failed (from the runtime's `session-state/*/events.jsonl`: hook types, counts, times and error messages, never a hook's input or output; a session with prompts and no hook means the hooks were not loaded); VS Code's log lines about hooks and harnesses (`agenthost.log` names the Copilot harness's sessions, the Copilot extension's log the Local harness's `[HookExecutor]`); VS Code's policies (registry or managed preferences) and the runtime's `C:\ProgramData\GitHub\Copilot\policy.d`. The install log also notes what finding the agents was based on (the PATH setup.exe's run had, `code`, `claude`, `copilot`, `~/.copilot`, `~/.vscode`, `~/.claude`), and the plugin log says when a session appears ("session … added by UserPromptSubmit"), next to when it went.
- Cost: kd-hook's trace line adds about 4 ms to a hook (median of 40 runs each, 0.15.0's kd-hook against the new one: 92.8 and 96.5 ms including the process start here); the report takes about 2 s and runs only when asked.

**Ran here:** `tsc`, the tests (vitest and `go test`, vet for macOS and Linux too), the build, `ki-deck debug-report`, kd-hook's trace and `_open`, and the runtime's `hooks.discover` on the new hook file. **Not checked:** whether `Code.exe <folder>` started by the plugin brings the window forward or only flashes it in the taskbar; a real Copilot chat with the new hook file, in the Copilot harness (its timing, no console window per hook) and in the Local harness; a press on the Today key with the new build; the installer pages (no makensis here); the setup's "Update" offer for a new agent.

### 2026-12-15: plugin 0.15.0 beta (companion 0.10.0), with Claude Code 2.1.346, VS Code 1.150.0, gh 2.106.1

**Released** as a GitHub pre-release (0.14.0 stays "Latest"); four users. Built from a clean worktree of the tag by `release.sh --build-only` (463 tests, validate, the `.pkg`, the `-setup.exe`, `HANDBOOK.pdf`), checksums checked, then published with `gh release create --prerelease` from those files. Published twice the same night: the first tag's commits (since 0.14.0) carried an AI `Co-Authored-By` trailer, which the user did not want, so the release and tag were deleted, the commits rewritten without it (same trees and dates; main force-pushed) and 0.15.0 tagged and published again, with the fix below in it.

**Changed in ki-deck:** Claude Code and Copilot hooks and sessions, agent badges, plan limits per agent on the Usage key and the report (sections 6.7), Claude Code in Kiro through companion 0.10.0 (6.5), the Inbox's "Needs you?" fix, the OKLCH palette.

**Checked live on macOS:** the Usage key's cycling and Copilot's cat on the Mini; Kiro's, Claude Code's and Copilot's limits read by the bridge (`limits` in `/v1/health`); Copilot's units against GitHub's billing page.

**Not checked:** Windows (any of it), several VS Code windows, Claude Code in Kiro with companion 0.10.0, the Inbox fix on the deck.

**Found while releasing:** `release.sh v<version>` exports the owner's GH_TOKEN before the tests run, and a test that compared the probe's whole environment failed on it, printing part of the token (the probe copied the plugin's environment into its options). Fixed in the republished 0.15.0: the probe adds only the PATH and gh's switches, and the test checks just those names. Rotate a token a failed run has printed.

### 2026-12-10: plugin 0.14.0 (companion 0.9.0) on Kiro IDE 1.7.2, kiro-cli 3.10.0, Stream Deck 8.0.0

**Installed:** Kiro IDE 1.7.2 (VS Code 1.145.0, `kiro.kiro-agent` 1.1.1399), kiro-cli 3.10.0 (V3 engine), Stream Deck 8.0.0 with Node 24.22.1, macOS 26.7.3; on Windows Server 2022, Kiro IDE 1.7.2 and Stream Deck 8.0.

**Checked live on macOS with 0.14.0:** a new IDE chat on a Session key with its context use; a key press brings that chat forward; a gated shell command waits for the deck, runs on Allow, is refused with the deck's reason on Deny; lockdown denies at once without the bridge; Credits through the Kiro window (`usageSource: kiro`).

**Changed in ki-deck:** kd-hook is a Go program on every system (it was sh with `ps` and `curl`); the `ki-deck` command is `bin/ki-deck.mjs` on macOS too, with `bin/ki-deck` as its launcher; Windows support (named pipe with the bridge's proof, `kd-hook.exe` helpers, NSIS installer); the installer cleans up old backups and traces.

**Dependencies:** `npm audit` 0; Go toolchain 1.27.5, `x/sys` 0.51.0. Patch and minor updates available but not applied (section 3.1).

**Not checked:** hooks from kiro-cli 3.10.0 (`doctor`: no event from kiro-cli yet), deck sessions on kiro-cli 3.10.0, `ask` with Stream Deck closed (section 5, check 3), hook order with a gate on (check 2), a Windows 10 or 11 desktop, the 0.14.0 package installed on a Mac without the repository link.

### 2026-12-01: Kiro IDE 1.6.8 and kiro-cli 3.4.0 (plugin 0.12.0, companion 0.6.0 → 0.7.0)

Symptom reported: sessions disappear from the deck (Stream Deck Mobile).

**Cause.** Kiro's agent reads the folder's trust once per window, when it starts the window's agent, and builds the hooks from it. A folder opened for the first time starts untrusted; trusting it in the dialog a second later does not turn the hooks on. Such a window runs no hooks at all until it reloads. The companion activated on the trust grant and kept bringing Kiro's prompts to the deck, so the bridge knew the chat only from those prompts: it created the Session key with every prompt and removed it after the answer ("prompt-ended", 129 times in two hours). Quitting and restarting Kiro fixed it for that window.

**Changed in ki-deck**

- Companion 0.7.0: `untrustedWorkspaces: limited`. In an untrusted folder it only waits. When the folder is trusted while Kiro's agent already runs, it offers "Reload Window" and then starts as usual.
- Bridge: remembers chats seen only through Kiro's prompts, logs a warning once per chat, and lists their workspaces as `noHooks` in `/v1/health` until a hook event arrives (at most 12 hours). `doctor` warns with the workspace names.
- `GATE_COVERED`: `list_processes` (shell, checked live) and `edit_code` (write, from its tag).

**Other differences found** (details in `CONTEXT.md` section 9)

- New hook triggers: `PermissionRequest`, `SubagentStop`, `SessionEnd` and `Manual` in the IDE. `PermissionRequest` runs exactly when Kiro would show its own prompt and can allow or deny it: a documented-looking route to the native prompts that would not need the companion; worth a spike (`ENHANCEMENTS.md` section 2, tier 1).
- `interaction_resolved` now says which option was picked (`selectedOption`). The deck could record "allowed in Kiro" or "denied in Kiro" instead of "handed".
- Tool tags are constants in the bundle (`_t.SHELL`); new tools `tool_load` and `tool_call` (deferred MCP tools). `tool_call` hands its hooks to the inner tool, so the `@mcp` gate should still apply; not checked live.
- Kiro logs a warning for each hook without a matcher. Harmless; option A in `ENHANCEMENTS.md` section 1 would remove one of the two.

**Not checked then:** deck sessions on kiro-cli 3.4.0, hooks from kiro-cli 3.4.0, the silent checks of section 5, and whether Developer: Reload Window (rather than restarting Kiro) turns the hooks back on.
