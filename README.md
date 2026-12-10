<p align="center">
  <img src=".github/banner.webp" alt="PzzaCode" width="100%" />
</p>

<p align="center">
  Every terminal, every agent, one grid. A grid terminal manager for agentic coding - run and watch many terminals and AI coding agents across your machines.
</p>

<p align="center">
  <a href="https://tauri.app/"><img src="https://img.shields.io/badge/Tauri-2-24C8DB?logo=tauri&logoColor=white" alt="Tauri" /></a>
  <a href="https://react.dev/"><img src="https://img.shields.io/badge/React-18-61DAFB?logo=react&logoColor=black" alt="React" /></a>
  <a href="https://www.typescriptlang.org/"><img src="https://img.shields.io/badge/TypeScript-5-3178C6?logo=typescript&logoColor=white" alt="TypeScript" /></a>
  <a href="https://www.rust-lang.org/"><img src="https://img.shields.io/badge/Rust-CE412B?logo=rust&logoColor=white" alt="Rust" /></a>
  <a href="https://github.com/tmux/tmux"><img src="https://img.shields.io/badge/tmux-1BB91F?logo=tmux&logoColor=white" alt="tmux" /></a>
  <a href="https://opensource.org/licenses/MIT"><img src="https://img.shields.io/badge/License-MIT-yellow.svg" alt="License: MIT" /></a>
</p>

Every tile is a live terminal - a shell or a coding agent (Claude Code, Codex and more) - backed by a **tmux** session on the device. Closing the app just detaches: everything keeps running and comes back exactly where you left it.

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

## Getting Started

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

## License

[MIT](LICENSE) © Berke (pzzaworks)
