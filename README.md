<p align="center">
  <img src=".github/banner.webp" alt="PzzaCode" width="100%" />
</p>

<h3 align="center">Every terminal, every agent, one grid.</h3>

<p align="center">
  <a href="https://code.pzza.works/api/download/macos">Download</a> ·
  <a href="https://code.pzza.works/docs">Docs</a> ·
  <a href="https://code.pzza.works/changelogs">Changelog</a> ·
  <a href="https://github.com/pzzaworks/pzza-code/releases">Releases</a> ·
  <a href="https://github.com/pzzaworks/pzza-code/discussions">Discussions</a>
</p>

<p align="center">
  <a href="https://github.com/pzzaworks/pzza-code/releases/latest"><img src="https://img.shields.io/github/v/release/pzzaworks/pzza-code?label=release" alt="Latest release" /></a>
  <a href="https://opensource.org/licenses/MIT"><img src="https://img.shields.io/badge/License-MIT-yellow.svg" alt="License: MIT" /></a>
  <a href="https://tauri.app/"><img src="https://img.shields.io/badge/Tauri-2-24C8DB?logo=tauri&logoColor=white" alt="Tauri" /></a>
  <a href="https://react.dev/"><img src="https://img.shields.io/badge/React-18-61DAFB?logo=react&logoColor=black" alt="React" /></a>
  <a href="https://www.typescriptlang.org/"><img src="https://img.shields.io/badge/TypeScript-5-3178C6?logo=typescript&logoColor=white" alt="TypeScript" /></a>
  <a href="https://www.rust-lang.org/"><img src="https://img.shields.io/badge/Rust-CE412B?logo=rust&logoColor=white" alt="Rust" /></a>
  <a href="https://github.com/tmux/tmux"><img src="https://img.shields.io/badge/tmux-1BB91F?logo=tmux&logoColor=white" alt="tmux" /></a>
</p>

PzzaCode is an open-source macOS app for running AI coding agents in a grid: Claude Code, Codex and the rest of its 29 coding agents side by side. Every tile is a live terminal - a shell or a coding agent - backed by a **tmux** session on the device. Closing the app just detaches: everything keeps running and comes back exactly where you left it.

**[Website](https://code.pzza.works)** · **[Download for macOS (Apple Silicon)](https://code.pzza.works/api/download/macos)**

[![PzzaCode demo](.github/demo.gif)](https://youtu.be/kcWcO2GuwiQ)

<p align="center"><a href="https://youtu.be/kcWcO2GuwiQ">Watch the full 4K demo on YouTube</a> (0:31)</p>

## Contents

- [Why PzzaCode](#why-pzzacode)
- [Features](#features)
- [Supported agents](#supported-agents)
- [Screenshot](#screenshot)
- [Getting started](#getting-started)
- [Build from source](#build-from-source)
- [Project structure](#project-structure)
- [Running tests](#running-tests)
- [Documentation](#documentation)
- [Community](#community)
- [License](#license)

## Why PzzaCode

- **Every agent in one grid** - 29 coding agents or a plain shell, each in its own live terminal tile, instead of one app per vendor.
- **Nothing stops when you close the app** - sessions live in tmux on the device, so quitting only detaches and every agent keeps working.
- **Your machines, not a cloud** - Macs and Linux boxes join over SSH, with their ports forwarded to localhost and your projects kept in sync.
- **Sessions move with you** - hand a running session to another device, another agent or another account with its branch, unpushed commits and uncommitted files; Claude Code and Codex keep the same conversation, every other agent picks up from a handoff brief.
- **Best of N built in** - race several agents on one prompt, each in its own git worktree, and land the best attempt as a pull request or a merge.
- **Free and MIT-licensed** - no paid tier and no cloud service of its own.

## Features

- **29 coding agents, one grid** - Claude Code, Codex, Gemini CLI, OpenCode, Cursor Agent, GitHub Copilot CLI and more, or a plain shell, each in its own tile; drag to reorder, maximize, or resize.
- **Tasks and Best of N** - start a prompt as a task in its own git worktree, or race several agents on it and land the best attempt as a pull request or a merge.
- **Broadcast** - select tiles and send one message, saved prompt or dictation to every selected session at once.
- **Notifications inbox** - approval prompts, finished agent turns, terminal exits and sync errors from every session in one place.
- **Review and CI** - comment on exact lines of a diff and send them as one review, open a pull request from a worktree, and hand failing CI logs back to the agent.
- **Workspaces** - browser-style tabs group sessions, each with its own grid layout, icon and color; snapshots bring a workspace back after a reboot.
- **Detached windows** - pop any session out into an app of its own, with its own Dock icon and place in `⌘Tab`, then drag it back onto the grid.
- **Keyboard-first** - `⌥1-9` switch workspaces, `⌘1-9` jump to a tile, `⌘K` opens the command palette, `⇧⌘F` searches every terminal, `⌘V` pastes an image straight to your agent (even over SSH).
- **Remote devices** - a small agent serves each machine's terminals, ports and saved state; a setup wizard installs it on an Apple Silicon Mac or Linux box over SSH. A remote device's listening ports are forwarded to localhost automatically, and its sessions come back with their agents after it restarts.
- **Session handoff** - hand a session to another device, agent or account, or all three: its branch, unpushed commits and uncommitted files move along, Claude Code and Codex continue the same conversation under the new account, and any of the 29 agents can pick up another's session from a handoff brief with the request, the conversation so far, the plan and the working tree.
- **Devices hub** - live CPU, GPU, memory, disk and temperature for every device, plus processes, Docker, files and a remote desktop to a Linux (GNOME) device over an SSH-tunneled RDP session.
- **Project sync** - keep the same git repos on every device: clone what is missing, stash local edits, align to `development` or `main` and carry `.env` files across. Every project and device can opt out.
- **Git protection** - for repositories you choose, commits, pushes and pull requests are scanned for secrets with [gitleaks](https://github.com/gitleaks/gitleaks) through pre-commit and pre-push hooks and the MCP tools, so credentials and environment files stay out of your remotes.
- **Agent usage and multi-account** - Claude and Codex 5-hour and weekly limits with reset times, cost for your other agents, and several Claude or Codex accounts tracked side by side.
- **Code editor** - read and edit files beside the terminal, local or remote.
- **Quick Chat** - ask an agent something from a dropdown without opening a tile.
- **Voice dictation** - speak into any tile with an on-device Whisper model; the audio never leaves your Mac.
- **MCP** - a built-in MCP server lets Claude Code, Codex, OpenCode, Gemini CLI, Cursor and more open sessions, arrange tiles and save snapshots.

More on how PzzaCode differs from other tools, with a source for every fact about them, is at [code.pzza.works/compare](https://code.pzza.works/compare).

## Supported agents

The agent catalog lives in [`server/lib/session-agents.js`](server/lib/session-agents.js). The app lists 20 agents first and marks the other 9 as limited support.

| | Agents |
| --- | --- |
| **Agents** | Claude Code, Codex, OpenCode, Gemini CLI, Cursor Agent, GitHub Copilot CLI, Pi, Cline, goose, Antigravity CLI, Qwen Code, Crush, Kilo Code, Grok Build, Amp, Factory Droid, Kiro CLI, CodeBuddy Code, Kimi Code, Devin CLI |
| **More agents** (limited support) | Mistral Vibe, Aider, Warp Agent, Auggie, Letta Code, Qoder CLI, ForgeCode, Rovo Dev, Junie |

PzzaCode runs each agent's own CLI in a terminal; install the agents you want to use on the device that runs them. The first-launch setup lists the agents it finds.

## Screenshot

![PzzaCode with four Claude Code sessions in a grid](.github/screenshot.png)

## Getting started

**[Download PzzaCode for macOS (Apple Silicon)](https://code.pzza.works/api/download/macos)** and open it, or install it with Homebrew:

```bash
brew install --cask pzzaworks/tap/pzzacode
```

A short [first-launch setup](https://code.pzza.works/docs/setup) installs Node.js and tmux with Homebrew and asks for the macOS permissions it needs. Older versions are on the [Releases](https://github.com/pzzaworks/pzza-code/releases) page.

The app updates itself from GitHub Releases. Release notes for each version are in [`release-notes/`](release-notes) and on the [changelog](https://code.pzza.works/changelogs).

To add another machine, open **Add a device** in the app: it installs the PzzaCode agent on any Apple Silicon Mac or Linux box you can SSH into. See [Devices](https://code.pzza.works/docs/devices).

## Build from source

### Requirements

- macOS on Apple Silicon for the desktop app
- Node.js 18 or newer and npm
- tmux
- A Rust toolchain, the Xcode Command Line Tools and CMake (the native side builds whisper.cpp for dictation)

### Device agent

The app talks to a PzzaCode agent on each device. [`install.sh`](install.sh) sets it up on the current machine, installs its prerequisites (Node.js 18+, tmux and, on Linux, the tools it needs) where it can, and registers it as a background service. It is safe to re-run:

```bash
./install.sh
```

It runs on macOS and on Linux with `apt-get`, `dnf`, `zypper`, `pacman` or `apk`. The agent listens on port 5190 unless you set `PORT`.

### Desktop app

```bash
npm install
npm run tauri dev
```

`tauri dev` fetches the pinned ONNX Runtime used by dictation, bundles the MCP server and starts the Vite dev server on `http://localhost:1420` before it opens the native window.

`npm run dev` on its own starts only the Vite dev server. Opened in a regular browser, the interface runs in a themed preview mode without the native features.

### Other scripts

| Command | What it does |
| --- | --- |
| `npm run build` | Type-checks with `tsc` and builds the web frontend into `dist/` |
| `npm run build:mcp` | Bundles the MCP server into `build/mcp/server.js` |
| `npm run build:local` | Builds a signed `PzzaCode.app` for this Mac only; needs a Developer ID Application certificate in the keychain (or `APPLE_SIGNING_IDENTITY`) |
| `npm run sync:help` | Regenerates the in-app Help pages from the website docs |

## Project structure

| Path | Contents |
| --- | --- |
| [`src/`](src) | React and TypeScript interface: grid, tiles, workspaces, panels, editor, Help |
| [`src-tauri/`](src-tauri) | Tauri 2 native shell in Rust: windows, local tmux, SSH, port forwarding, dictation, RDP |
| [`server/`](server) | Device agent in Node.js (`node-pty`, `ws`): terminals, ports, git, sync and saved state |
| [`mcp/`](mcp) | MCP server that exposes sessions, ports and app control to coding agents |
| [`scripts/`](scripts) | Build, release, Help sync and agent catalog scripts |
| [`release-notes/`](release-notes) | Notes for each release |
| [`install.sh`](install.sh) | Device agent installer for macOS and Linux |

## Running tests

The JavaScript tests use Node's built-in test runner. You need Node 18+, and `tmux` for the session tests. A few tests only run on macOS and are skipped elsewhere.

Install the dependencies once. The agent in `server/` has its own, such as `node-pty`:

```bash
npm install
npm install --prefix server
```

Run one agent test file, or the whole folder:

```bash
node --test server/test/schema-check.test.js
node --test server/test/*.test.js
```

Run the MCP server tests. This bundles the MCP server first:

```bash
npm run test:mcp
```

Run the native tests. They need a Rust toolchain:

```bash
cargo test --manifest-path src-tauri/Cargo.toml --locked --release --lib
```

`npm run test:native:full` runs the same tests plus the ignored ones, which need the installed speech models, the microphone or a macOS login session.

## Documentation

- [Docs](https://code.pzza.works/docs) - setup, tiles, workspaces, devices, sync, MCP, shortcuts and guides. The same pages ship inside the app under Help.
- [Changelog](https://code.pzza.works/changelogs) - what changed in each release.
- [Compare](https://code.pzza.works/compare) - how PzzaCode differs from other tools.

## Community

Questions, ideas and feedback are welcome in [GitHub Discussions](https://github.com/pzzaworks/pzza-code/discussions). Report bugs in [Issues](https://github.com/pzzaworks/pzza-code/issues). Report security vulnerabilities privately through [GitHub's vulnerability reporting](https://github.com/pzzaworks/pzza-code/security/advisories/new), never in public issues.

Before opening a pull request, read the [contributing guide](https://github.com/pzzaworks/.github/blob/main/CONTRIBUTING.md).

## License

[MIT](LICENSE) © Berke (pzzaworks)
