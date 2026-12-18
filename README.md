<div align="center">

# Claude Swarm IDE

**Run a whole team of AI coding agents on one screen.**

A desktop IDE built on VS Code for developers who work with many [Claude Code](https://claude.com/claude-code) and Codex agents at once: start them side by side, see which ones need you, and jump between them without losing track.

[Download for macOS](https://github.com/ZeyadW/claude-swarm-updates/releases/latest) · [Build from source](#build-from-source) · [Contribute](#contributing)

![macOS](https://img.shields.io/badge/macOS-fully%20supported-success)
![Windows](https://img.shields.io/badge/Windows-needs%20work-orange)
![Linux](https://img.shields.io/badge/Linux-untested-lightgrey)
![License: MIT](https://img.shields.io/badge/license-MIT-blue)

![Four agents working in parallel in Claude Swarm](docs/screenshots/swarm-grid.png)

</div>

---

## Why Claude Swarm?

Coding agents are fast. The slow part is you, switching between terminal tabs, forgetting which one asked a question ten minutes ago, and losing a good chat because the window closed.

Claude Swarm turns that into one dashboard:

- **Every agent in its own tile**, in a grid you can resize from 1 to 6 columns.
- **A status dot on each agent:** active, working, needs input or error. You only look when an agent needs you.
- **A macOS notification** when an agent is waiting for your answer, so you can work elsewhere in the meantime.
- **Every conversation is kept.** Close an agent, reopen it later, restore yesterday's whole grid, or star the chats that matter.

It was made by a developer who runs a dozen agents a day, for other developers who do the same.

## Features

| | |
|---|---|
| **Multi-agent grid** | 1 to 6 columns, drag-and-drop reorder, resize in both directions, layout kept across restarts |
| **Side-by-side focus** | Double-click any agent to give it the full screen, add more next to it, and return to the grid with *Back to grid* |
| **Status detection** | Reads each agent's terminal to tell whether it is working, done, waiting on you or failing, and shows an unread-output badge |
| **Launch modes** | Normal, Ultracode (`/effort ultracode`), skip-permissions and Codex, from the **new_agent** menu. Swarm remembers the last one you used |
| **Claude Code + Codex** | Both engines in the same grid. Right-click an agent's header to switch model, or carry the conversation into the other engine |
| **History** | Every chat by day (Today, Yesterday, This week, Older), plus Live and Starred tabs, search, and starred folders |
| **Restore** | Bring back a saved grid, or reopen recently closed agents (`Cmd+Shift+T`, like browser tabs) |
| **Read chat** | Show the conversation as clean text, including right-to-left languages such as Arabic |
| **Smart links** | Cmd-click file paths and URLs in terminal output, even when they wrap across lines. ⌥-click shows a file in Finder |
| **Search** | Search across the output of all agents at once |
| **Swarm Dark theme** | A dark theme made for long terminal sessions |
| **Auto-update** | Signed, notarized macOS builds that update themselves |

![History panel with live and past sessions](docs/screenshots/swarm-history.png)

## Getting started

1. **Install Claude Code** (and Codex, if you want it) and sign in once in a normal terminal: `claude`.
2. **Download** the latest `.dmg` from the [releases page](https://github.com/ZeyadW/claude-swarm-updates/releases/latest) and drag *Claude Swarm IDE* into Applications.
3. **Open it.** The dashboard opens with one agent. Choose its folder with the folder button in the top bar.
4. **Add agents** with **+ new_agent** or `Cmd+L`. Use the ▾ arrow to pick a launch mode.
5. **Give each agent a task** and let them work in parallel. Follow the status dots and notifications, and step in where you're needed.

### Keyboard shortcuts

| Shortcut | Action |
|---|---|
| `Cmd+Shift+S` | Open the Claude Swarm dashboard |
| `Cmd+L` | New agent (last used launch mode) |
| `Cmd+1` / `Cmd+2` | Previous / next agent |
| `Cmd+Shift+T` | Reopen the last closed agent |
| `Cmd+I` | Show or hide History |
| `Cmd+F` | Search across all agents |
| Double-click a header | Zoom an agent to full screen, or return to the grid |
| Right-click a header | Switch model or engine, rename, read chat |

## Platform support

| Platform | Status |
|---|---|
| **macOS (Apple Silicon)** | ✅ Fully working. This is the version used every day, with signed and notarized builds and auto-update |
| **Windows** | 🚧 **Needs work.** It builds, but terminal handling, notifications, paths and the updater were written for macOS first. Help is very welcome: see [Contributing](#contributing) |
| **Linux** | ❔ Untested. It may build, since it's VS Code underneath, but nobody has tried it yet |

## Build from source

This repository is the **complete app**: the VS Code source, with Claude Swarm already applied. You don't need to patch anything.

**Prerequisites:** Node `22.22.1` (see `.nvmrc`), Python 3, Git, and Xcode Command Line Tools on macOS. The full list is in VS Code's [build prerequisites](https://github.com/microsoft/vscode/wiki/How-to-Contribute#prerequisites).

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

A local build isn't signed. If macOS blocks it, run `xattr -dr com.apple.quarantine` on the app. Notes on signing and notarizing your own builds are in [`swarm/SIGNING.md`](swarm/SIGNING.md).

## How it works

Claude Swarm is a **workbench contribution** inside VS Code, not an extension, so it gets the editor area, the integrated terminal and the native window.

- Each agent is a real **VS Code integrated terminal** (xterm.js + node-pty) running `claude` or `codex`, hosted inside a custom editor pane.
- **Status** comes from pattern-matching each terminal's output and timing (working, needs input, done or error), smoothed so it doesn't flicker.
- **History and restore** read the agents' own transcripts (`~/.claude/projects` for Claude Code, Codex's session store for Codex), so nothing is copied or locked in.
- **Layout** is saved to VS Code's storage on every change, so a crash or restart brings back the same grid.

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

Upstream VS Code files with small Swarm edits: `workbench.common.main.ts` (registers the contribution), `workbenchThemeService.ts` (default theme), `editorDropTarget.ts`, `extensionManagementService.ts`, `titlebarpart.css`, `build/gulpfile.vscode.ts`.

## Contributing

Contributions are welcome, from a typo fix to a whole Windows port.

1. **Fork** the repo and create a branch: `git checkout -b feature/my-idea`.
2. Make the change. Nearly all Swarm code is in `src/vs/workbench/contrib/claudeSwarm/`.
3. Run it with `./scripts/code.sh`, and check the grid, a new agent and History still work.
4. Open a **pull request** that explains what changed and why. Add a screenshot or GIF for anything visual.

**Good places to start:**

- 🪟 **Windows support:** shells, path handling, notifications and the updater.
- 🐧 **Linux:** try a build and report what breaks.
- 🤖 **More engines:** other CLI agents (Gemini CLI, Aider and so on) through `claudeSwarmEngines.ts`.
- 🧪 **Tests:** for status detection and transcript parsing.
- 📖 **Docs:** GIFs and guides.

Found a bug or have an idea? [Open an issue](https://github.com/ZeyadW/claude-swarm/issues).

## License

The Claude Swarm code is released under the [MIT License](swarm/LICENSE). It's built on [Visual Studio Code - Open Source ("Code - OSS")](https://github.com/microsoft/vscode), which Microsoft also licenses under MIT (see [`LICENSE.txt`](LICENSE.txt)).

*Claude Swarm IDE is an independent project. It is not affiliated with or endorsed by Anthropic or Microsoft. Claude and Claude Code are trademarks of Anthropic. Visual Studio Code is a trademark of Microsoft.*

<div align="center">

**If Claude Swarm saves you time, give it a ⭐ and share it with a developer who runs too many agents.**

</div>
