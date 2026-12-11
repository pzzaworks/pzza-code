<p align="center">
  <img src=".github/banner.webp" alt="PzzaCode" width="100%" />
</p>

<h3 align="center">Every terminal, every agent, one grid.</h3>

<p align="center">
  <a href="https://code.pzza.works/api/download/macos">Download</a> ·
  <a href="https://code.pzza.works/docs">Docs</a> ·
  <a href="https://code.pzza.works/changelogs">Changelog</a> ·
  <a href="https://github.com/pzzaworks/pzza-code/releases">Releases</a>
</p>

<p align="center">
  <a href="https://tauri.app/"><img src="https://img.shields.io/badge/Tauri-2-24C8DB?logo=tauri&logoColor=white" alt="Tauri" /></a>
  <a href="https://react.dev/"><img src="https://img.shields.io/badge/React-18-61DAFB?logo=react&logoColor=black" alt="React" /></a>
  <a href="https://www.typescriptlang.org/"><img src="https://img.shields.io/badge/TypeScript-5-3178C6?logo=typescript&logoColor=white" alt="TypeScript" /></a>
  <a href="https://www.rust-lang.org/"><img src="https://img.shields.io/badge/Rust-CE412B?logo=rust&logoColor=white" alt="Rust" /></a>
  <a href="https://github.com/tmux/tmux"><img src="https://img.shields.io/badge/tmux-1BB91F?logo=tmux&logoColor=white" alt="tmux" /></a>
  <a href="https://opensource.org/licenses/MIT"><img src="https://img.shields.io/badge/License-MIT-yellow.svg" alt="License: MIT" /></a>
</p>

PzzaCode is an open-source macOS app for running AI coding agents in a grid: Claude Code, Codex and the rest of its 29 coding agents side by side. Every tile is a live terminal - a shell or a coding agent - backed by a **tmux** session on the device. Closing the app just detaches: everything keeps running and comes back exactly where you left it.

**[Website](https://code.pzza.works)** · **[Download for macOS (Apple Silicon)](https://code.pzza.works/api/download/macos)**

[![PzzaCode demo](.github/demo.gif)](https://youtu.be/kcWcO2GuwiQ)

<p align="center"><a href="https://youtu.be/kcWcO2GuwiQ">Watch the full 4K demo on YouTube</a> (0:31)</p>

## Why PzzaCode

- **Every agent in one grid** - 29 coding agents or a plain shell, each in its own live terminal tile, instead of one app per vendor.
- **Nothing stops when you close the app** - sessions live in tmux on the device, so quitting only detaches and every agent keeps working.
- **Your machines, not a cloud** - Macs and Linux boxes join over SSH, with their ports forwarded to localhost and your projects kept in sync.
- **Sessions move with you** - move a running Claude Code or shell session to another device with its branch, unpushed commits and uncommitted files.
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
- **Remote devices** - a small agent serves each machine's terminals, ports and saved state; a setup wizard installs it on a Mac or Linux box over SSH. A remote device's listening ports are forwarded to localhost automatically, and its sessions come back with their agents after it restarts.
- **Move sessions between devices** - move a Claude Code or shell session to another device with its branch, unpushed commits and uncommitted files; Claude Code continues the same conversation there.
- **Devices hub** - live CPU, memory, disk and temperature for every device, plus processes, Docker, files and a remote desktop to a Linux (GNOME) device over an SSH-tunneled RDP session.
- **Project sync** - keep the same git repos on every device: clone what is missing, stash local edits, align to `development` or `main` and carry `.env` files across. Every project and device can opt out.
- **Agent usage and multi-account** - Claude and Codex 5-hour and weekly limits with reset times, cost for your other agents, and several Claude or Codex accounts tracked side by side.
- **Code editor** - read and edit files beside the terminal, local or remote.
- **Quick Chat** - ask an agent something from a dropdown without opening a tile.
- **Voice dictation** - speak into any tile with an on-device Whisper model; the audio never leaves your Mac.
- **MCP** - a built-in MCP server lets Claude Code, Codex, OpenCode, Cursor, Windsurf or Zed open sessions, arrange tiles and save snapshots.

## How it compares

Each row starts with how PzzaCode stands against the other tools: **✓** ahead of all of them · **=** on par with the best of them, or different with no clear winner · **–** at least one of them does more.

|  | PzzaCode | [Claude Squad](https://github.com/smtg-ai/claude-squad) | [cmux](https://cmux.com/) | [Emdash](https://emdash.com/) (Classic) | [Paradev](https://paradev.com/) (formerly Superset) | [Conductor](https://www.conductor.build/) |
| --- | --- | --- | --- | --- | --- | --- |
| = Interface | Desktop app, a grid of terminal tiles | Terminal UI (`cs`) | Native macOS terminal | Desktop app | Desktop app, CLI and mobile apps | Desktop app |
| – Agents supported | 29 CLI agents | Claude Code by default; Codex, Gemini, Aider and other local agents | Any terminal agent | 34 CLI agents | Built-in set plus any CLI agent | Claude Code, Codex, Cursor, OpenCode, Muse Code, Antigravity |
| = Git worktree tasks and Best of N | Worktree per session or task; Best of N races | Worktree per agent; Best of N not documented | Worktrees set up by you; Best of N not documented | Worktree per agent; Best of N not documented | Worktree per agent; Race agents recipe | Worktree per workspace; approaches compared by hand |
| ✓ Remote devices over SSH | Mac and Linux, with port forwarding and project sync | Not documented | `cmux ssh` workspaces | SSH/SFTP | Another host through Paradev Relay (Pro) | Not on your own machines |
| ✓ Move a running session to another device | Claude Code and shell sessions, with uncommitted work | Not documented | Stopped Claude Code sessions only (`cmux session move`) | Not documented | Not documented | Not documented |
| = Sessions survive closing the app | Yes, tmux on each device | Runs in tmux; tasks complete in the background | Restores layout and supported agents; no live process checkpoint | tmux keeps agent sessions alive across reconnects | Terminals keep running when you close or update the app | Local agents survive app restarts and updates |
| = Built-in MCP server | Yes: agents open sessions, arrange tiles and save snapshots | Not documented | `cmux mcp serve`, in the nightly docs | Manages the agents' MCP configs only | Yes | Hosted, for cloud workspaces |
| = On-device voice dictation | Yes, a local Whisper model | Not documented | macOS system dictation; on-device in the iOS beta | Not built in (Claude Code's own `/voice`) | Dictation in the mobile app; desktop not documented | Yes, Apple's on-device dictation (macOS 26) |
| – Platforms | macOS on Apple Silicon; remote devices on macOS and Linux | Release builds for macOS, Linux and Windows; needs tmux | macOS | macOS, Windows, Linux | macOS, experimental Linux; iOS and Android (Pro) | macOS; iOS app |
| = License | MIT | AGPL-3.0 | GPL-3.0-or-later (server parts BUSL-1.1) | Apache-2.0 | MIT | Proprietary |

Every fact about another tool comes from its own README, docs or changelog, read in December 2026; "Not documented" means its own pages do not say. Sources: [Claude Squad README](https://github.com/smtg-ai/claude-squad/blob/main/README.md) · cmux [README](https://github.com/manaflow-ai/cmux), [SSH](https://cmux.com/docs/ssh), [session restore](https://cmux.com/docs/session-restore), [MCP](https://cmux.com/docs/nightly/next/mcp), [changelog](https://cmux.com/docs/changelog) · Emdash [README](https://github.com/generalaction/emdash), [docs](https://emdash.com/docs), [remote development](https://emdash.com/docs/remote-development), [MCP](https://emdash.com/docs/library/mcp), [changelog](https://emdash.com/changelog) · Paradev [README](https://github.com/ParadevAI/Paradev), [install](https://docs.paradev.com/install), [remote access](https://docs.paradev.com/remote-access), [race agents](https://docs.paradev.com/recipes/race-agents), [MCP server](https://docs.paradev.com/mcp-server), [mobile](https://docs.paradev.com/mobile) · Conductor [docs](https://www.conductor.build/docs), [terms](https://www.conductor.build/terms), [parallel agents](https://www.conductor.build/docs/concepts/parallel-agents), [cloud FAQ](https://www.conductor.build/docs/cloud/faq), [MCP](https://www.conductor.build/docs/api/mcp), [changelog 0.103.0](https://www.conductor.build/changelog/0.103.0-antigravity-in-conductor). The full comparison, with a source for every cell, is at [code.pzza.works/compare/parallel-coding-agent-tools](https://code.pzza.works/compare/parallel-coding-agent-tools).

## Getting Started

**[Download PzzaCode for macOS (Apple Silicon)](https://code.pzza.works/api/download/macos)** and open it. A short [first-launch setup](https://code.pzza.works/docs/setup) installs Node.js and tmux with Homebrew and asks for the macOS permissions it needs. Older versions are on the [All releases](https://github.com/pzzaworks/pzza-code/releases) page.

### Build from source

Install the agent on a device (Node 18+ and tmux required):

```bash
./install.sh
```

Run the app:

```bash
npm install
npm run dev
```

Open the printed URL. From **Add a device** in the setup wizard you can install the agent on any other machine you can SSH into.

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

## License

[MIT](LICENSE) © Berke (pzzaworks)
