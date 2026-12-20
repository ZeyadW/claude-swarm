<div align="center">

# Claude Swarm IDE

### Run a whole team of AI coding agents on one screen.

A desktop IDE built on VS Code for developers who run many [Claude Code](https://claude.com/claude-code) and Codex agents at once. Give each agent its own tile, see which ones need you, and never lose a conversation.

**[⬇ Download for macOS](https://github.com/ZeyadW/claude-swarm-updates/releases/latest)** · [Feature tour](#feature-tour) · [Build from source](#build-from-source) · [Contribute](#contributing)

![macOS](https://img.shields.io/badge/macOS-fully%20supported-success)
![Windows](https://img.shields.io/badge/Windows-needs%20work-orange)
![Linux](https://img.shields.io/badge/Linux-untested-lightgrey)
![License: MIT](https://img.shields.io/badge/license-MIT-blue)
![PRs welcome](https://img.shields.io/badge/PRs-welcome-brightgreen)

![Claude Swarm in action: four named agents take new tasks and work in parallel](docs/screenshots/swarm-demo.gif)

*Four agents, four tasks, one screen. Each tile shows whether its agent is working, done or waiting for you.*

</div>

---

## The problem

AI coding agents are fast. The slow part is **you**:

- 9 terminal tabs, and you can't remember which one asked you a question 10 minutes ago.
- An agent finished long ago, but you didn't notice.
- You closed a window and lost a good conversation.
- Every tab is called `claude`.

## The fix

Claude Swarm puts every agent on **one screen**, as a grid of named tiles. Each tile shows a **live status** and sends you a **notification** when an agent needs you. Every conversation is **saved and searchable**, so you can close agents freely and bring them back later.

> Made by a developer who runs a dozen agents a day, for developers who do the same.

## Try it in 60 seconds

1. Install [Claude Code](https://claude.com/claude-code) and run `claude` once in a terminal to sign in.
2. [Download the `.dmg`](https://github.com/ZeyadW/claude-swarm-updates/releases/latest) and drag **Claude Swarm IDE** into Applications.
3. Open it, choose a project folder with the 📁 button, and press **`Cmd+L`** three times.
4. Give each agent a different task. Then watch them all work at once.

The app updates itself, so you install it once.

---

## Feature tour

### 🧩 The grid: every agent in one view

![Four named agents working in parallel: tests, a pricing page, API validation and a weather CLI](docs/screenshots/swarm-grid.png)

- Each agent is a real terminal tile running `claude` or `codex`.
- Choose **1 to 6 columns** (the `cols` selector), **drag tiles** to reorder them, and resize the grid both ways.
- The bar above the grid lists every agent as a chip. Click one to jump to it, or drag it to reorder.
- **Your layout is saved.** Quit, crash or restart, and the same agents come back in the same places, still on their conversations.

### 🏷️ Name your agents: `/rename`

Every tab being called `claude` is the problem. Naming fixes it.

<img src="docs/screenshots/swarm-rename.png" align="right" width="320" alt="A tile renamed with /rename">

- **Type `/rename pricing-page`** inside any Claude agent. Claude Code renames the chat, and Swarm **renames the tile right away**.
- **Type `/rename` with no name** and Claude picks one from the conversation (for example `add-weather-forecast-flag`).
- Or **right-click the tile's name** → *Rename…*
- **The name stays with the chat.** History, restore and favourites all show it, and a chat you reopen weeks later comes back with the same name.

<br clear="right">

![Named agents in the chip bar and tile headers](docs/screenshots/swarm-named-agents.png)

### 🚦 Live status: know who needs you

Each tile has a status dot and label, read live from the agent's terminal:

| | Status | Meaning |
|---|---|---|
| 🟠 | **working** | The agent is busy. Leave it alone |
| 🟢 | **active** | Done, or waiting for your next message |
| 🟡 | **needs input** | It asked you a question or wants permission |
| 🔴 | **error** | Something failed |
| ⚪ | **idle** | Nothing has happened for a while |

- A **badge** counts new output you haven't seen yet.
- A **macOS notification** fires when an agent needs you, so you can work in another app meanwhile. Turn notifications on or off per agent with the dot in the tile header.
- The top bar sums it up: `4 agents · all running`.

### 🚀 Launch modes

Click **+ new_agent** (or press `Cmd+L`). Use the ▾ arrow to choose how the agent starts:

| Mode | What it runs |
|---|---|
| **Normal** | `claude` |
| **Ultracode** | `claude` with `/effort ultracode` |
| **Normal · skip-perms** | `claude --dangerously-skip-permissions` |
| **Ultracode · skip-perms** | Both of the above |
| **Codex** | `codex` |
| **Codex · full access** | `codex --dangerously-bypass-approvals-and-sandbox` |
| **Rovo CLI** | `rovo run` |

Swarm remembers your last mode, so `Cmd+L` starts the next agent the same way. On supported engines, the tile's **⚡ button** turns auto-accept on or off for that agent only, mid-conversation, without a restart.

For [Rovo CLI](https://community.atlassian.com/forums/discussion/3315222/introducing-rovo-cli-beta), [choose Rovo CLI from the menu](docs/screenshots/swarm-rovo-menu.png) after you install the standalone `rovo` command and sign in from a terminal. Rovo uses its own model and permission settings.

Open **History** to read or resume a saved Rovo chat with `rovo run --restore <id>`. Swarm reads the default `~/.rovo/sessions/<id>/session_context.json` snapshots up to 16 MiB. A new tile has no verified session ID, so choose the saved chat in History to link it to a tile. This avoids guessing which conversation belongs to which terminal in a shared folder.

### 🔍 Focus and side-by-side

- **Double-click a tile's header** to make that agent full screen. Double-click again, or use **Back to grid**, to return.
- The **side-by-side button** fills the screen with one agent, then lets you add others next to it from the chip bar. It's good for comparing two agents' work.
- `Cmd+1` / `Cmd+2` move to the previous / next agent.

### 🕘 History: every conversation, searchable

![History panel with live and past chats](docs/screenshots/swarm-history.png)

Open it with **`Cmd+I`** or the **history** button.

- **Live now:** every open agent, with its last message and status.
- **All:** every past chat, grouped by Today, Yesterday, This week and Older.
- **Starred:** your favourite chats, which you can sort into folders. Star a chat with the ☆ on its tile, or drag it onto the Starred tab.
- **Codex:** your Codex sessions.
- **Search** across them all. Click any chat to reopen it as a live agent where you left off.

Swarm reads the agents' own transcripts (`~/.claude/projects`, Codex's session folder). There's no separate database and nothing to lock you in.

### ♻️ Restore and undo-close

- **`Cmd+Shift+T`** reopens the agent you just closed, like a browser tab. Press it again for the one before.
- The **restore** button brings back a saved grid, or reopens chats from the last 24 hours with their names.

### 🔀 Switch models and engines mid-chat

**Right-click a tile's header** to:

- switch the **model** in the same chat
- carry the conversation into **Codex** or **Claude** as a new agent, with a summary of the chat so far

### 📖 Read, copy, search

- The **Read chat** button shows the conversation as clean text. It's easier to read than terminal output, and right-to-left languages such as Arabic display properly.
- **Copy** a whole chat or a terminal's output with one click.
- **`Cmd+F`** searches the output of every agent at once.

### 🔗 Links and files that just work

- **Cmd-click** any file path or URL in agent output to open it, even when it wraps across lines. **⌥-click** shows the file in Finder.
- **Drag files or folders** onto a tile to paste their paths into the agent.
- **`Cmd+V`** pastes into the agent, including in Codex.

### 📡 Remote Control auto-reconnect

If you use Claude Code's `/remote-control` to steer agents from your phone, Swarm notices when it disconnects (say, your Wi-Fi drops) and runs `/remote-control` again once you're back online. It only does that when the input box is empty, so it never types over your message.

### 🎨 Made for long sessions

The **Claude Swarm Dark** theme, a monospace layout and a VS Code base: the editor, Git and extensions are all still there when you need them.

---

## Keyboard shortcuts

| Shortcut | Action |
|---|---|
| `Cmd+Shift+S` | Open the Claude Swarm dashboard |
| `Cmd+L` | New agent (last used mode) |
| `Cmd+1` / `Cmd+2` | Previous / next agent |
| `Cmd+Shift+T` | Reopen the last closed agent |
| `Cmd+I` | Show / hide History |
| `Cmd+F` | Search across all agents |
| Double-click header | Full screen ↔ grid |
| Right-click header | Switch model or engine, rename, read chat |
| `/rename <name>` (in Claude) | Rename the chat and its tile |

## Platform support

| Platform | Status |
|---|---|
| **macOS (Apple Silicon)** | ✅ **Fully working.** Used every day, with signed and notarized builds and auto-update |
| **Windows** | 🚧 **Needs work.** It builds, but terminals, notifications, paths and the updater were written for macOS first. **This is the most valuable thing to contribute.** See [Contributing](#contributing) |
| **Linux** | ❔ Untested. It may well build (it's VS Code underneath), but nobody has tried it yet |

## Build from source

This repository is the **complete app**: the VS Code source with Claude Swarm built in. Clone it and build it. You don't need to patch anything.

**Prerequisites:** Node `22.22.1` (see `.nvmrc`), Python 3, Git, and Xcode Command Line Tools on macOS. See VS Code's [build prerequisites](https://github.com/microsoft/vscode/wiki/How-to-Contribute#prerequisites).

```bash
git clone https://github.com/ZeyadW/claude-swarm.git
cd claude-swarm
npm ci
npm run compile          # or `npm run watch` while developing
./scripts/code.sh        # launch in development mode
```

Package a macOS app:

```bash
npx gulp vscode-darwin-arm64
open "../VSCode-darwin-arm64/Claude Swarm IDE.app"
```

A local build isn't signed. If macOS blocks it, run `xattr -dr com.apple.quarantine` on the app. Notes on signing your own builds are in [`swarm/SIGNING.md`](swarm/SIGNING.md).

### Publishing your own fork

Official builds are signed and notarized by the maintainer, and **auto-update only installs builds signed by the maintainer's Apple Developer team**. Out of the box, a build made from this repo updates itself to the official release the first time it checks.

To ship your own fork with its own updates:

1. In `src/vs/workbench/contrib/claudeSwarm/browser/claudeSwarmAutoUpdate.ts`, point `UPDATE_MANIFEST_URL` at **your** releases repo.
2. In `src/vs/workbench/contrib/claudeSwarm/browser/claudeSwarmUpdateScript.ts`, set `SIGNING_TEAM_ID` to **your** Apple Developer Team ID.
3. Sign and notarize with your own Developer ID (see [`swarm/SIGNING.md`](swarm/SIGNING.md)). Also change the app name and bundle id in `product.json`, so your fork and the official app can be installed side by side.

## How it works

Claude Swarm is a **workbench contribution** inside VS Code, not an extension, so it can use the editor area, the integrated terminal and the native window.

- **Agents** are real VS Code integrated terminals (xterm.js + node-pty) running `claude` or `codex`, hosted in a custom editor pane.
- **Status** comes from matching patterns in each terminal's output and timing, smoothed so the dot doesn't flicker.
- **Names** come from Claude Code's transcript: every `/rename` adds a `custom-title` entry, and Swarm reads the latest one.
- **History and restore** read the agents' own transcript files, so nothing is duplicated.
- **Layout** is saved to VS Code's storage on every change.

## Project structure

```
src/vs/workbench/contrib/claudeSwarm/
├── browser/
│   ├── claudeSwarm.contribution.ts     # registers the dashboard, commands and keybindings
│   ├── claudeSwarmEditor.ts            # the dashboard: grid, agents, status, history, restore
│   ├── claudeSwarmEngines.ts           # Claude Code / Codex launch args, models, transcript parsing
│   ├── claudeSwarmWrappedLinks.ts      # clickable paths and URLs across wrapped terminal lines
│   ├── claudeSwarmAutoUpdate.ts        # self-update from GitHub releases
│   ├── claudeSwarmLauncherPane.ts      # sidebar launcher
│   ├── notchBridge.ts                  # optional bridge to a macOS notch companion app
│   └── ...
└── common/claudeSwarm.ts               # shared ids and types
extensions/theme-claude-swarm/          # Claude Swarm Dark theme
product.json                            # app name, bundle id, defaults
swarm/                                  # signing notes and small macOS tools
```

Upstream VS Code files with small Swarm edits: `workbench.common.main.ts`, `workbenchThemeService.ts`, `editorDropTarget.ts`, `extensionManagementService.ts`, `titlebarpart.css`, `build/gulpfile.vscode.ts`.

## Contributing

**Fork it, change it, ship it.** Contributions of any size are welcome, from a typo fix to a whole Windows port.

1. **Fork** the repo and create a branch: `git checkout -b feature/my-idea`.
2. Make the change. Nearly all Swarm code is in `src/vs/workbench/contrib/claudeSwarm/`.
3. Run it with `./scripts/code.sh`, and check the grid, a new agent and History still work.
4. Open a **pull request** that explains what changed and why. Add a screenshot or GIF for anything visual.

### Wanted: good first contributions

| | Idea | Where to start |
|---|---|---|
| 🪟 | **Windows support:** shells, paths, notifications, updater | `claudeSwarmEditor.ts`, `claudeSwarmAutoUpdate.ts` |
| 🐧 | **Linux:** try a build and report what breaks | `npm ci && npm run compile` |
| 🤖 | **More agents:** Gemini CLI, Aider, OpenCode and others | `claudeSwarmEngines.ts` |
| 🧪 | **Tests:** for status detection and transcript parsing | `claudeSwarmEngines.ts` |
| 🎬 | **A longer demo video** (restore, History, `/rename`) | `docs/screenshots/` |

Found a bug or have an idea? [Open an issue](https://github.com/ZeyadW/claude-swarm/issues).

## License

The Claude Swarm code is released under the [MIT License](swarm/LICENSE). It's built on [Visual Studio Code - Open Source ("Code - OSS")](https://github.com/microsoft/vscode), which Microsoft also licenses under MIT (see [`LICENSE.txt`](LICENSE.txt)).

*Claude Swarm IDE is an independent project. It is not affiliated with or endorsed by Anthropic or Microsoft. Claude and Claude Code are trademarks of Anthropic. Visual Studio Code is a trademark of Microsoft.*

<div align="center">

---

**If Claude Swarm saves you time, ⭐ star the repo and share it with a developer who runs too many agents.**

[⬇ Download for macOS](https://github.com/ZeyadW/claude-swarm-updates/releases/latest) · [Report a bug](https://github.com/ZeyadW/claude-swarm/issues) · [Fork it](https://github.com/ZeyadW/claude-swarm/fork)

</div>
