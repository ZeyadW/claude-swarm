# Claude Swarm IDE

A multi-agent terminal dashboard for [Claude Code](https://claude.com/claude-code), built as a fork of [VS Code](https://github.com/microsoft/vscode).

This repository is the **complete app source**: VS Code (pinned to commit `6c3a461a8b`) with the Claude Swarm changes already applied. Clone it and build. No patching step needed.

## Build & run

Requires the Node version in `.nvmrc`, Python 3, and the usual [VS Code build prerequisites](https://github.com/microsoft/vscode/wiki/How-to-Contribute#prerequisites).

```bash
git clone https://github.com/ZeyadW/claude-swarm.git
cd claude-swarm
npm ci
npm run compile
./scripts/code.sh            # run in dev mode
```

Production build (macOS, Apple Silicon):

```bash
npx gulp vscode-darwin-arm64
open "../VSCode-darwin-arm64/Claude Swarm IDE.app"
```

Unsigned local builds may need `xattr -dr com.apple.quarantine` on the app before macOS will open them.

## Where the Swarm code lives

- `src/vs/workbench/contrib/claudeSwarm/`: the swarm dashboard (editor pane, terminal grid, agent management, auto-update)
- `extensions/theme-claude-swarm/`: the Claude Swarm Dark theme
- `product.json`: app name, bundle id and defaults
- `resources/`: app icons
- `swarm/`: extras (signing notes, the Universal Clipboard fix tool)
- Small edits to VS Code files: `workbench.common.main.ts` (registers the contribution), `workbenchThemeService.ts` (default theme), `editorDropTarget.ts`, `extensionManagementService.ts`, `titlebarpart.css`, `build/gulpfile.vscode.ts`

## Features

- Multi-agent terminal grid with configurable columns (1-6), resizable both ways
- Auto status detection (active / working / needs input / error) with macOS notifications
- Auto-accept mode (⚡) to approve Claude prompts automatically
- Double-click to zoom any agent; drag-and-drop reorder
- Agent grouping, piping, and search across all agents
- Minimap overview and timeline view
- Working-directory picker and persistent layout across restarts
- Keyboard shortcuts: Cmd+1/2 (prev/next agent), Cmd+L (new agent), Cmd+F (search)

## License

VS Code is MIT-licensed by Microsoft (see `LICENSE.txt`). The Claude Swarm additions are MIT-licensed, Copyright (c) 2026 Zeyad (see `swarm/LICENSE`). Microsoft's VS Code trademarks and the Visual Studio Code product branding are not covered.
