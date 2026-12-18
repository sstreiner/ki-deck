# ki-deck: the handbook

See what every Kiro session is doing, approve or deny what it wants to run, and steer the sessions the deck runs itself, from a Stream Deck, the Stream Deck Mobile app, or both.

This handbook is for using the plugin. The design, the internals and every verified detail about Kiro are in the [README](../README.md).

Every picture here is drawn by the plugin's own rendering code, so the keys on your device look the same. `scripts/make-handbook.sh` (or `make handbook`) draws them and prints this handbook to `dist/HANDBOOK.pdf`.

<img src="handbook/img/devices/kiro-stream-deck/main.svg" alt="The Kiro profile on a 15-key Stream Deck" width="560">

## Contents

1. [Install](#1-install)
2. [Your device](#2-your-device)
3. [Sessions and the Inbox](#3-sessions-and-the-inbox)
4. [Approving and denying](#4-approving-and-denying)
5. [Safety: gates and lockdown](#5-safety-gates-and-lockdown)
6. [Session settings and deck sessions](#6-session-settings-and-deck-sessions)
7. [Credits and today](#7-credits-and-today)
8. [What a press tells you](#8-what-a-press-tells-you)
9. [Settings](#9-settings)
10. [Troubleshooting](#10-troubleshooting)

## 1. Install

You need macOS 13 or later, or Windows 10 or 11, the [Stream Deck app](https://www.elgato.com/downloads) 7.6 or later, and Kiro IDE or kiro-cli (or both). The steps below are for a Mac; Windows works the same way with its own files, and the README's sections 10.10 and 10.11 list what differs:

- **Windows installer:** run `ki-deck-<version>-setup.exe`. It installs for your user only (no administrator rights), restarts Stream Deck, and the plugin sets up the Kiro side by itself. If Windows says it protected your PC (the installer is not signed yet), choose **More info**, then **Run anyway**. To remove it: Settings, Apps, ki-deck, or `ki-deck uninstall` in a new terminal.
- **Plugin package:** double-click `net.streiner.ki-deck.streamDeckPlugin`, as on a Mac.
- **From the repository:** `scripts\install.cmd`.

**From the installer** (no Node.js needed): double-click `ki-deck-<version>.pkg` and click **Install**. It installs for your user only, so it asks for no administrator password. Stream Deck quits for a moment and starts again; the plugin then sets up the Kiro side by itself, without another dialog, and a notification says when it is done. Then Stream Deck asks, once per device, whether to install the Kiro profile: confirm. An update gives Kiro profiles you already have the new layouts by itself (backups in `~/.ki-deck/backups/`). Then do steps 2 and 3 below: a new chat in Kiro and a reload of open Kiro windows. If macOS says it cannot check the package for malicious software (an unsigned test build), open System Settings, Privacy & Security, and click **Open Anyway**.

**From the plugin package** (no Node.js needed): double-click `net.streiner.ki-deck.streamDeckPlugin`. Stream Deck installs the plugin, then a dialog on the Mac lists what the plugin sets up for Kiro: click **Set up**. A notification says when it is done; then open a new chat in Kiro, reload Kiro windows that were already open, and put the keys on your devices (step 4 below). If you click "Not now", the Inbox key shows **Set up** until you press it. A newer package offers **Update** in the same dialog when Stream Deck starts. The setup puts the `ki-deck` command into a folder your Terminal already searches (such as `~/.local/bin` or Homebrew's `/opt/homebrew/bin`). If there is none, the notification shows the command's full path; to type just `ki-deck`, add `export PATH="$HOME/.ki-deck/bin:$PATH"` to `~/.zshrc`.

**From the repository** (needs Node.js 24: the installer runs on it and builds the plugin):

1. From the repository folder, run the installer. It shows its plan and asks once:

   ```sh
   scripts/install.sh
   ```

   It installs the hook client, the `ki-deck` command and Kiro's global hooks, builds the plugin, links it into Stream Deck, restarts Stream Deck to load it, and installs the companion extension into Kiro.

2. Open a new chat in Kiro (hooks load when a session starts) and send one prompt. If you use kiro-cli, turn on its V3 engine once with `kiro-cli settings chat.agentEngine v3`. Then check:

   ```sh
   ki-deck doctor
   ```

3. Reload any Kiro window that was already open (Command Palette, "Developer: Reload Window"), so it loads the companion extension. Without the reload, that window's own approval prompts do not reach the deck.

4. Put the keys on your devices. Pair the phone first if you use Stream Deck Mobile (Stream Deck app, device menu, "Add Mobile Device"), and open the Mobile app. Then:

   ```sh
   ki-deck profiles
   ```

   Stream Deck asks once per device whether to install the Kiro profile; after you confirm, the device switches to it within a few seconds.

**After an update** with new layouts, run `ki-deck profiles --replace`. Stream Deck never changes a profile it already installed, so this command backs up your Kiro profiles to `~/.ki-deck/backups/`, updates them with the new layouts and restarts Stream Deck. Keys you changed by hand in those profiles are replaced too (the backup keeps them). If Stream Deck ever says it "detected an error restoring the last session" and offers a backup, choose **Cancel**.

**To remove it**, open **Uninstall ki-deck**: the installer put it into the Applications folder in your home folder (Finder: Go, Home, Applications; or search for it in Spotlight). Or run `ki-deck uninstall` in Terminal; both do the same. They remove the hooks, the scripts, the command, the companion extension and the uninstaller app, and the plugin if the installer put it there (Stream Deck quits for a moment and starts again). They keep your `config.json`, the activity log and backups (`ki-deck uninstall --purge` deletes them too). A plugin you installed by double-clicking the `.streamDeckPlugin` stays in Stream Deck until you remove it there (Preferences, Plugins). Kiro keys on your profiles stay until you delete them, and Kiro sessions that are already running keep their hooks until they end.

## 2. Your device

Every layout has the same three zones, and the same folders:

- **Watch:** Session keys and the Inbox. Sessions fill in the order of what needs you.
- **Answer:** Allow and Deny are always on the first page, and Stop for deck sessions.
- **Account and safety:** Credits and Lockdown.
- **Folders:** *Reasons* (deny with a reason, next to the full request), *Deck* (everything for deck sessions), *Safety* (the gate switches), and *More* on small devices.

### Stream Deck and Stream Deck Mobile (5 x 3)

<img src="handbook/img/devices/kiro-mobile/main.svg" alt="Stream Deck Mobile, main page" width="520">

| Reasons | Deck | More |
|---|---|---|
| <img src="handbook/img/devices/kiro-mobile/reasons.svg" alt="Reasons folder" width="300"> | <img src="handbook/img/devices/kiro-mobile/deck.svg" alt="Deck folder" width="300"> | <img src="handbook/img/devices/kiro-mobile/more.svg" alt="More folder" width="300"> |
| Four reasons, the waiting request in full, Allow and Deny | Model, effort, autonomy, Stop, five model keys, three prompts, and Allow and Deny again | Sessions 5 to 8, the gates and Lockdown, and a 4-key request banner |

### Stream Deck Mini and Stream Deck Mobile on the free tier (3 x 2)

<img src="handbook/img/devices/kiro-mini/main.svg" alt="Stream Deck Mini, main page" width="300">

More leads to every folder, so nothing is more than two presses away:

| More | Sessions | Deck | Reasons | Safety |
|---|---|---|---|---|
| <img src="handbook/img/devices/kiro-mini/more.svg" alt="More" width="170"> | <img src="handbook/img/devices/kiro-mini/sessions.svg" alt="Sessions" width="170"> | <img src="handbook/img/devices/kiro-mini/deck.svg" alt="Deck" width="170"> | <img src="handbook/img/devices/kiro-mini/reasons.svg" alt="Reasons" width="170"> | <img src="handbook/img/devices/kiro-mini/safety.svg" alt="Safety" width="170"> |

### Stream Deck XL (8 x 4)

Row 2 reads and answers the waiting call: the Inbox, a 4-key banner with the whole request, Allow, Deny and Decide in Kiro. Row 3 denies with a reason or stops a deck turn.

<img src="handbook/img/devices/kiro-xl/main.svg" alt="Stream Deck XL" width="720">

### Stream Deck + (4 x 2 and four dials)

The dials pick a session, choose the model, set the effort, and show credits.

<img src="handbook/img/devices/kiro-plus/main.svg" alt="Stream Deck +" width="460">

### Stream Deck + XL (9 x 4 and six dials)

Everything on one page. Two session dials watch two sessions side by side.

<img src="handbook/img/devices/kiro-plus-xl/main.svg" alt="Stream Deck + XL" width="760">

### Stream Deck Neo (4 x 2 and the infobar)

The infobar shows what waits on you and the credits used.

<img src="handbook/img/devices/kiro-neo/main.svg" alt="Stream Deck Neo" width="440">

### Stream Deck Pedal

Allow, Inbox, Deny: approve hands-free.

## 3. Sessions and the Inbox

A Session key shows one Kiro session: its workspace, where it runs (IDE, CLI, or DECK for a session the deck runs itself), its state as an icon and a word, what it does, and for how long. Color is never the only signal.

| | | | | |
|---|---|---|---|---|
| <img src="handbook/img/keys/session/session-needs-you.svg" width="110" alt="Needs you"> | <img src="handbook/img/keys/session/session-working.svg" width="110" alt="Working"> | <img src="handbook/img/keys/session/session-done.svg" width="110" alt="Done"> | <img src="handbook/img/keys/session/session-may-need-you.svg" width="110" alt="Needs you?"> | <img src="handbook/img/keys/session/session-ungated.svg" width="110" alt="Ungated"> |
| **Needs you:** a call waits for Allow or Deny | **Working:** the current tool, the turn's time, and the context window in use | **Done:** finished, and you have not looked yet | **Needs you?:** a command or write has run for a while; Kiro may be asking | **Ungated:** a call ran without its gate asking the deck |
| <img src="handbook/img/keys/session/session-deck.svg" width="110" alt="Deck session done"> | <img src="handbook/img/keys/session/session-deck-idle.svg" width="110" alt="Deck session idle"> | <img src="handbook/img/keys/session/session-stale.svg" width="110" alt="Stale"> | <img src="handbook/img/keys/session/session-idle.svg" width="110" alt="Idle"> | <img src="handbook/img/keys/session/session-empty.svg" width="110" alt="No session"> |
| A deck session's turn: time and credits | An idle deck session shows its model | **Stale:** working, but quiet for 10 minutes | **Idle:** seen, nothing running | No session for this key |

- **Press:** bring the session's window, terminal tab or tmux pane forward. In Kiro the window then shows that chat, or the integrated terminal kiro-cli runs in. A Claude Code conversation in VS Code or in Kiro's Claude Code panel opens in its own window (in Kiro through the companion, 0.10.0 or later). The pressed IDE or deck session also becomes the target of Model, Effort and Autonomy (needs companion 0.5.0 for IDE controls). A deck session opens its transcript and is also the target of Stop and Prompt.
- **Hold (half a second):** mark a finished turn as seen. Hold again to remove the key's session until it is active again (a deck session closes). A working session stays.
- **CTX** in the top-left corner: how full the chat's context window is. The ring fills up as the conversation grows; when it is nearly full, Kiro will soon summarize (compact) the chat. Shown for Kiro IDE chats and deck sessions; kiro-cli does not report it.
- While a session works, its spinner turns eight steps a second. While it needs you, a white frame at the key's edge breathes once a second; nothing else moves at the edge, so a moving edge always means "act now". `animations: false` in `config.json` holds both still.

Keys are ordered: sessions that need you first, then working ones, then the rest, newest turn first.

The **Inbox** counts sessions that wait on you, approvals first. Press it to jump to the first one, which then counts as seen, so the next press takes you to the next one. A call waiting for Allow or Deny stays until you answer it. A long command that shows **Needs you?** stops showing it once you have looked (it keeps running), and one you allowed on the deck never shows it. Hold the Inbox to mark everything as seen.

| | | | |
|---|---|---|---|
| <img src="handbook/img/keys/inbox/inbox-approvals.svg" width="110" alt="Approvals waiting"> | <img src="handbook/img/keys/inbox/inbox-done.svg" width="110" alt="Sessions waiting"> | <img src="handbook/img/keys/inbox/inbox-ungated.svg" width="110" alt="Ungated alert"> | <img src="handbook/img/keys/inbox/inbox-clear.svg" width="110" alt="All clear"> |
| Approvals waiting | Finished turns waiting | Only an ungated alert | All clear |

On Stream Deck +, the **session dial** shows one session on the touch strip: rotate to pick another, push or tap to focus it, touch and hold to clear it.

<img src="handbook/img/strips/dial-session.svg" width="220" alt="Session dial">

### Several agents

Every Session key shows the **agent badge**: the agent's glyph and an icon for where it runs (an app window, a terminal prompt, the deck's own grid) on the agent's color: violet with a ghost for Kiro, orange with a burst of rays for Claude Code, cyan with a cat's head and whiskers for Copilot. The same glyph sits large in the key's bottom-right corner, darker than the key under white text and lighter under dark text, so the text over it stays easy to read. The key's own color keeps meaning state, so a Copilot chat that needs you is red like a Kiro one.

The glyphs are ki-deck's own drawings. To use other ones, point `agentIcons` in `config.json` (section 9) at one-color SVG files of your own.

| | | | |
|---|---|---|---|
| <img src="handbook/img/keys/agents/session-kiro.svg" width="110" alt="Kiro IDE session with the Ki mark"> | <img src="handbook/img/keys/agents/session-copilot.svg" width="110" alt="Copilot session with the Co mark"> | <img src="handbook/img/keys/agents/session-claude.svg" width="110" alt="Claude Code terminal session with the Cl mark"> | <img src="handbook/img/keys/agents/session-deck.svg" width="110" alt="Deck session with the Ki mark"> |
| Kiro in its IDE window | Copilot in VS Code needs you | Claude Code in a terminal is done | A deck session (Kiro) |

## 4. Approving and denying

Approvals reach the deck four ways, and all of them use the same keys:

- **Kiro's own prompt in the IDE**, through the companion extension: nothing to set up beyond the install.
- **Claude Code's own prompt**, in VS Code, in Kiro's Claude Code panel or in a terminal, through ki-deck's Claude Code hooks: the deck shows the same question as Claude Code, and you answer on either. Nothing to set up beyond the install; in a Claude Code session that was open during it, run `/reload-plugins`. In auto mode Claude Code rarely asks, so there is rarely anything to answer.
- **Claude's plan** in plan mode: the keys show its heading, the banner its steps. **Allow** approves it, **Deny** sends Claude back to planning, **Deny with a reason** tells it why. Claude then goes on in the session's current mode (its own plan dialog also lets you pick another).

When Claude asks you to pick an option (its multiple choice), the deck cannot answer: the session shows **Needs you?** with what it asks ("asks: Framework"), the banner shows the questions and options in amber with where to answer, and a press brings the window forward.
- **Gated calls**: turn on a gate (section 5) and shell, write or MCP calls in every session wait for the deck.
- **Deck sessions** in Supervised mode (section 6).

Allow, Deny and Decide in Kiro always act on the oldest waiting call and show it: category, the command or file, the workspace, and "1/2" when more wait. A press acts at once.

| | | | | |
|---|---|---|---|---|
| <img src="handbook/img/keys/decisions/allow.svg" width="110" alt="Allow"> | <img src="handbook/img/keys/decisions/deny.svg" width="110" alt="Deny"> | <img src="handbook/img/keys/decisions/reason.svg" width="110" alt="Deny with a reason"> | <img src="handbook/img/keys/decisions/in-kiro.svg" width="110" alt="Decide in Kiro"> | <img src="handbook/img/keys/decisions/allow-idle.svg" width="110" alt="Nothing waiting"> |
| **Allow** | **Deny:** the agent is told not to retry | **Deny with a reason** the agent reads ("Find the root cause first") | **Decide in Kiro:** hand it to Kiro's prompt and bring the window forward | Nothing waiting |

With more than one agent, these keys and the banner's first key show the agent badge of the call they answer (the decision keys the glyph behind too), so a Mini, which has no Session key on its main page, still says whose request it is. Decide-in names the agent's own app: "In Kiro", "In Claude", or "In VS Code" for Copilot, whose prompt is VS Code's; with nothing waiting it says "In app".

| | | | | |
|---|---|---|---|---|
| <img src="handbook/img/keys/agents/allow.svg" width="110" alt="Allow with the Co mark"> | <img src="handbook/img/keys/agents/in-claude.svg" width="110" alt="Decide in Claude"> | <img src="handbook/img/keys/agents/in-claude-pressed.svg" width="110" alt="After the press: In Claude"> | <img src="handbook/img/keys/agents/in-app.svg" width="110" alt="In app, nothing waiting"> | <img src="handbook/img/keys/agents/request.svg" width="110" alt="Banner header with the Co mark"> |
| Allow for a Copilot call | Decide in Claude | After the press | Nothing waiting | The banner's first key |

The **request banner** shows the whole request across a row of keys, read left to right:

<img src="handbook/img/keys/request/request-1.svg" width="110" alt="Banner header"><img src="handbook/img/keys/request/request-2.svg" width="110" alt="Banner part 2"><img src="handbook/img/keys/request/request-3.svg" width="110" alt="Banner part 3"><img src="handbook/img/keys/request/request-4.svg" width="110" alt="Banner part 4">

The four reasons that come with it work for any language or tool: *Explain your plan first*, *Find the root cause first*, *Keep the change minimal*, *Do a dry run first* (a `terraform plan`, an Ansible `--check`, a diff before applying). Change them in `config.json` (`denyReasons`, section 9), for example to your project's own rules.

## 5. Safety: gates and lockdown

| | | | |
|---|---|---|---|
| <img src="handbook/img/keys/safety/gate-on.svg" width="110" alt="Gate on"> | <img src="handbook/img/keys/safety/gate-off.svg" width="110" alt="Gate off"> | <img src="handbook/img/keys/safety/lockdown-off.svg" width="110" alt="Lockdown off"> | <img src="handbook/img/keys/safety/lockdown-on.svg" width="110" alt="Lockdown on"> |
| **Gate on:** calls of this kind wait for the deck | **Gate off:** Kiro decides as usual | **Lockdown off** | **Lockdown on:** shell, writes and MCP are blocked in every session |

- **Gates** (Shell, Write, MCP): each press turns one on or off. With a gate on, Allow on the deck approves the call, so Kiro does not ask a second time (its deny rules still win). Same as `ki-deck gate shell on`. While any gate is on, a tool ki-deck does not know yet (from a newer Kiro) waits on the deck as well, marked "unknown".
- **Lockdown** is the panic button. It denies everything waiting, blocks shell, writes, MCP and unknown tools everywhere (reading and searching still work), stops every running deck turn, and stays on even if Stream Deck quits, until you press it again (or `ki-deck lockdown off`).

## 6. Session settings and deck sessions

Press an IDE or DECK Session key to make that chat the target of **Model**, **Effort**, and **Autonomy**. For an IDE chat, the values come from Kiro's local session metadata. They appear dimmed and do nothing while the companion is offline or before Kiro confirms that the chat accepts setting changes; if metadata is unavailable, they stay blank. With companion 0.5.0 connected, the first selection confirms the choices with Kiro, then the same keys and dials change that exact live IDE session.

A deck session is a Kiro session the plugin runs itself, so the deck additionally controls stop, steering, prompts and every approval. Kiro CLI sessions remain read-only and have no setting values.

Start one from a terminal in your project:

```sh
ki-deck deck start "Add a health check endpoint with a test"
ki-deck deck start --model claude-sonnet-5.5 --effort high --autopilot "Fix the flaky test"
```

Its Session key appears with the deck's grid in its agent badge. Press it to read the transcript (the replies live there) and select it for every control below. For an IDE chat, press its ordinary Session key first; Model, Effort and Autonomy then target it, while Stop and Prompt still target only deck sessions.

| | | | | |
|---|---|---|---|---|
| <img src="handbook/img/keys/deck/model.svg" width="110" alt="Model"> | <img src="handbook/img/keys/deck/model-slot-current.svg" width="110" alt="Model key in use"> | <img src="handbook/img/keys/deck/model-slot.svg" width="110" alt="Model key"> | <img src="handbook/img/keys/deck/model-budget.svg" width="110" alt="Over budget"> | <img src="handbook/img/keys/deck/effort.svg" width="110" alt="Effort"> |
| **Model:** press for the next model | A model key in use | A model key: press to switch to it | Credits are low: pricier models are marked | **Effort:** press for the next level |
| <img src="handbook/img/keys/deck/supervised.svg" width="110" alt="Supervised"> | <img src="handbook/img/keys/deck/autopilot.svg" width="110" alt="Autopilot"> | <img src="handbook/img/keys/deck/stop.svg" width="110" alt="Stop"> | <img src="handbook/img/keys/deck/prompt.svg" width="110" alt="Prompt"> | <img src="handbook/img/keys/deck/steer.svg" width="110" alt="Steer"> |
| **Supervised:** writes and commands wait for Allow (the default) | **Autopilot:** runs tools on its own | **Stop** the running turn | **Prompt:** send a canned prompt | The same key **steers** a running turn |

- Model and effort choices and credit rates come from Kiro's advertised options. Pick which models the keys offer, and in which order, with `deck.models` in `config.json`.
- A dim value is visible but read-only; a blank tile means Kiro's local metadata was unavailable. Press the Session key again after reconnecting or reloading the companion to retry.
- At the end of a deck session turn that changed files, Supervised mode asks to keep the changes: Allow keeps them, Deny undoes them.
- On Stream Deck + the **model dial** chooses a model as you turn it ("push to apply"), and the **effort dial** changes the level as you turn it.

<img src="handbook/img/strips/dial-model.svg" width="220" alt="Model dial"> <img src="handbook/img/strips/dial-effort.svg" width="220" alt="Effort dial">

From the terminal, deck-owned sessions have the same controls: `ki-deck deck say "Also update the README"` (a new turn, or steering while it works), `deck model ID`, `deck effort LEVEL`, `deck autopilot on|off`, `deck stop`, `deck open`, `deck close`, `deck list`, `deck models`. The CLI does not target IDE chats.

## 7. Credits and today

| | | | | |
|---|---|---|---|---|
| <img src="handbook/img/keys/usage/credits.svg" width="110" alt="Credits"> | <img src="handbook/img/keys/usage/credits-high.svg" width="110" alt="Credits close to the limit"> | <img src="handbook/img/keys/usage/limits-claude.svg" width="110" alt="Claude Code limits"> | <img src="handbook/img/keys/usage/limits-copilot.svg" width="110" alt="Copilot AI credits"> | <img src="handbook/img/keys/usage/today.svg" width="110" alt="Today"> |
| **Credits:** Kiro credits used this billing cycle | Amber from 70 %, red from 90 % | **Limits:** Claude Code's 5-hour and weekly limits; the ring shows the fuller one | **AI credits:** Copilot's AI credits this month | **Today:** turns, tool calls, time worked, allowed and denied. Press for the report |

The Usage key shows the plan of every agent the deck has seen: Kiro's credits, Claude Code's limits, Copilot's AI credits. When you press a Session key (or the Inbox), it shows that session's agent: limits belong to your account with that agent, so every session of one agent shares them. Before you have pressed one, it shows the agent closest to its limit. Once you use more than one agent, the key carries the agent's badge where the plan name was, and a press shows the next agent. Only agents whose numbers could be read take part: with Copilot alone you only ever see Copilot's, and an agent that cannot be read (say, the GitHub CLI is missing) is skipped until it can. With one agent a press reads the numbers again. Each agent's own program reports the numbers: Kiro (a Kiro window, or kiro-cli), Claude Code (`claude`, or the copy inside its VS Code or Kiro extension), and for Copilot the ki-deck extension in VS Code, which the installer puts there: it reads them with VS Code's own GitHub sign-in. VS Code asks you once, after the deck has seen a Copilot chat: choose Allow, then allow ki-deck in VS Code's dialog. With no VS Code window open, the GitHub CLI (`gh`, signed in with the account that has your Copilot seat) reads them instead, if you have it. A key can stick to one agent with its `agent` setting (`kiro`, `claude`, `copilot`) in a profile of your own.

Kiro's credits refresh every 15 seconds while Kiro works, Copilot's at most once a minute, Claude Code's at most once every 5 minutes (Anthropic refuses more frequent reads); all of them every 10 minutes otherwise. Reading them costs nothing: no model is asked. Copilot's AI credits are shown as GitHub's billing page shows them ("0.33 / 220").

**The activity report:** press the Today key (or hold the Credits key, or touch and hold the usage dial) and your browser opens a page about the last 30 days: every agent's plan limits, agent time per day, each agent and every workspace with its sessions, turns, time and tool calls, the kinds of tool calls, when you prompt, and how approvals went. It is built on your computer from the deck's own log and sent nowhere; it shows no commands or file names. From a terminal: `ki-deck report` (`--days 7` for a week).

<img src="handbook/img/strips/dial-usage.svg" width="220" alt="Usage dial"> <img src="handbook/img/strips/dial-usage-claude.svg" width="220" alt="Usage dial with Claude Code's limits"> <img src="handbook/img/strips/infobar.svg" width="250" alt="Neo infobar">

## 8. What a press tells you

After every press the key shows what just happened for about a second, then its live view returns. If nothing could be done, it says why.

| | | | | | |
|---|---|---|---|---|---|
| <img src="handbook/img/keys/feedback/feedback-allowed.svg" width="96" alt="Allowed"> | <img src="handbook/img/keys/feedback/feedback-denied.svg" width="96" alt="Denied"> | <img src="handbook/img/keys/feedback/feedback-handed.svg" width="96" alt="In Kiro"> | <img src="handbook/img/keys/feedback/feedback-seen.svg" width="96" alt="Seen"> | <img src="handbook/img/keys/feedback/feedback-removed.svg" width="96" alt="Removed"> | <img src="handbook/img/keys/feedback/feedback-locked.svg" width="96" alt="Locked"> |
| <img src="handbook/img/keys/feedback/feedback-gate-on.svg" width="96" alt="Gate on"> | <img src="handbook/img/keys/feedback/feedback-model.svg" width="96" alt="Model"> | <img src="handbook/img/keys/feedback/feedback-steered.svg" width="96" alt="Steering"> | <img src="handbook/img/keys/feedback/feedback-stopped.svg" width="96" alt="Stopped"> | <img src="handbook/img/keys/feedback/feedback-refreshed.svg" width="96" alt="Updated"> | <img src="handbook/img/keys/feedback/feedback-nope.svg" width="96" alt="Nothing waiting"> |

## 9. Settings

Settings live in `~/.ki-deck/config.json` (open it with `ki-deck config`); the plugin picks up changes within two seconds. The ones you are most likely to change:

| Setting | Default | What it does |
|---|---|---|
| `denyReasons` | four general ones (section 4) | The texts of the deny-with-reason keys |
| `cannedPrompts` | "Continue", "Check your work and fix issues", "Summarize what you changed" | The texts of the Prompt keys |
| `deck.autopilot` | `false` | Deck sessions start Supervised (`false`) or in Autopilot (`true`) |
| `deck.models` | `[]` | Model IDs for the model keys, in order (`ki-deck deck models` lists them); empty: Kiro's order |
| `budget.warnPercent` | `85` | From this share of your credits, model keys mark models above 1x (`0` turns it off) |
| `notifications.macos` | `true` | Notifications on the Mac; `false` turns them off (the deck and pushes to the phone keep working) |
| `notifications.quietHours` | `"22:00-07:00"` | No macOS notifications in this window, except approvals |
| `presentationMode` | `false` | Hide workspace names and commands on every key, for screen sharing |
| `animations` | `true` | The Working spinner turns and Needs you breathes; `false` holds both still |
| `agentIcons` | all `""` | A one-color SVG file per agent (`"claude": "~/icons/claude.svg"`) drawn instead of ki-deck's glyph; only its filled paths are used |
| `usage.claude`, `usage.copilot` | `true` | Show Claude Code's and Copilot's plan limits on the Usage key once the deck has seen them; `false` turns one off |
| `usage.copilotAccount` | `""` | Which gh login has your Copilot seat, when it is not gh's active one (then only gh reads Copilot's numbers, not VS Code) |
| `idleExpiryHours` | `8` | Idle sessions leave the deck after this long |
| `notifications.push` | `null` | Push notifications to your phone (below) |

The full list is in the README, section 7.3.

**Push notifications to your phone** (optional, off by default). Stream Deck Mobile only updates while its app is open, so for when you are away from the Mac, the plugin can send a push through [ntfy](https://ntfy.sh) or [Pushover](https://pushover.net):

1. Install the ntfy app on the phone (App Store or Google Play); nothing is needed on the Mac. Make a topic nobody can guess, because anyone who knows it can read it: `echo "kiro-$(openssl rand -hex 12)"`. In the app, tap **+** and subscribe to it on the default server. (Or use your own ntfy server with an access token, or Pushover.)
2. Open `config.json` with `ki-deck config` and, under `notifications`, replace `"push": null` with:

   ```json
   "push": { "provider": "ntfy", "url": "https://ntfy.sh/kiro-7f3a9c2e51" }
   ```

   Pushover: `{ "provider": "pushover", "token": "<application token>", "user": "<user key>" }`.

   A waiting approval reaches the phone only after 5 minutes, and only if nobody answered it meanwhile, so the ones you handle at the Mac never buzz the phone. Change that with `"approvalDelaySeconds"` (`0` sends at once). Add `"events": ["approval"]` for approvals only, or `"awayMinutes": 5` to push only while the Mac has had no keyboard or mouse input for 5 minutes.
3. Run `ki-deck push test`. The phone should show "Test from ki-deck".

A push says which workspace needs you and why ("Wants to run shell", "Finished after 4m"), never the command, a file or code. Approvals come through during quiet hours with high priority; the rest waits. You still answer on the deck.

## 10. Troubleshooting

When something does not work and the table below does not help, run `ki-deck debug-report`. It writes one text file and shows it in Explorer or Finder: the checks of `ki-deck doctor`, which agents and versions it found, which hooks ran and what Stream Deck answered, and the logs of the plugin and of every install (the Windows setup and the macOS package write one too, in `~/.ki-deck/logs`). It holds no prompts, commands, code or credentials. Look it over, then send it to whoever helps you.

| Symptom | What to do |
|---|---|
| A key shows the old design, or a key is missing | Run `ki-deck profiles --replace` (section 1), or drag the key in from the "ki-deck" category |
| No sessions appear | `ki-deck doctor`; open a *new* chat (hooks load when a session starts; in an open Claude Code session run `/reload-plugins`). Still nothing: run `ki-deck debug-report` and send the file it writes |
| The Windows setup or the macOS package finished, but nothing works | `ki-deck debug-report`: it includes the install log, which says what the setup found and did |
| Claude Code or Copilot came after ki-deck | The Inbox key offers "Update": it adds their hooks |
| Claude Code asks in VS Code, but the deck shows nothing | That session loaded ki-deck's hooks before the update that brought its own prompts to the deck: run `/reload-plugins` in it, or start a new session. Claude's multiple choice (pick an option) is answered in Claude Code only; the deck marks the session "Needs you?" and shows the question in the banner |
| A Session key for a folder you never opened needs you, and a press opens a new VS Code window | A script that Claude Code ran started more Claude Code runs there (`claude -p`). From 0.16.1 the deck leaves such runs out; an older kd-hook shows them |
| The deck still shows a Claude Code request you answered in VS Code | After a No in VS Code it leaves the deck when Claude goes on to its next step, or at the turn's end. Press Decide in Claude Code to clear it at once |
| A chat's Session key shows up only while Kiro asks for approval, and disappears after each answer | Kiro runs no hooks in that window. Since Kiro 1.6.8 this happens when you trusted the folder after its window opened (the trust question on a first open). Reload the window (Command Palette, "Developer: Reload Window"); companion 0.7.0 offers this itself. `ki-deck doctor` names the folder |
| Kiro's own approval prompt does not show on the deck, a press does not open the chat, or no CTX shows | That window still runs an older companion extension: reload it (Command Palette, "Developer: Reload Window"). `ki-deck doctor` lists such windows and counts the ones linked to the bridge, and from companion 0.3.0 on each window offers the reload itself after an update. A chat idle since the window loaded shows CTX after its next turn or a press on its key |
| A kiro-cli session does not appear | `kiro-cli settings chat.agentEngine v3`, then start a new chat |
| Model, Effort or Autonomy is blank or dim after selecting an IDE chat | Blank means Kiro's local session metadata was unavailable. Dim means read-only: install/reload companion 0.5.0, then press that chat's Session key again. `ki-deck doctor` shows the companion version. CLI sessions have no setting controls |
| Credits say "unavailable" | Open a Kiro window and sign in there (the companion asks it; reload windows after an update), or install kiro-cli and log in (`kiro-cli login`); press the key to retry |
| Limits (Claude Code) say "unavailable" | Sign in to Claude Code (`claude`, then `/login`), on a Pro or Max plan: an API key has no plan limits. `ki-deck status` shows the reason under `limits` |
| AI credits (Copilot) say "unavailable" | Open VS Code and allow ki-deck to use your GitHub sign-in (if you chose "Not now": VS Code's Accounts menu, bottom left, offers it). Reload VS Code windows opened before the install. Or install the GitHub CLI and run `gh auth login` with the account that has your Copilot seat, or name that login in `usage.copilotAccount`. `usage.copilot: false` hides Copilot's numbers |
| The phone shows nothing new | Open the Stream Deck Mobile app before running `ki-deck profiles` |
| No push arrives | `ki-deck push` shows the setting (or why it is invalid); `ki-deck push test` sends one now. An approval is pushed only after it has waited `approvalDelaySeconds` (default 5 minutes) unanswered. With `awayMinutes`, nothing is pushed while you are at the Mac |
| The Inbox key says "Set up" | The plugin came as a package and the Kiro side is not installed yet: press it, and click "Set up" in the dialog on the Mac |
| Terminal says `ki-deck: command not found` | No folder on your `PATH` could take the command. Run it as `~/.ki-deck/bin/ki-deck`, or add `export PATH="$HOME/.ki-deck/bin:$PATH"` to `~/.zshrc` and open a new Terminal window |
| macOS will not open the installer package | A test build is not signed yet: open System Settings, Privacy & Security, and click **Open Anyway** next to the package's name |
| The installer package says the installation failed | On a Mac whose plugin is linked from the repository, it refuses on purpose: update with `scripts/install.sh` there. Otherwise `/var/log/install.log` has the reason (search for "ki-deck") |
