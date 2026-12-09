<p align="center">
  <img src=".github/banner.webp" alt="PzzaCode" width="100%" />
</p>

<p align="center">
  <b>Every terminal, every agent, one grid.</b><br />
  Run and watch Claude Code, Codex, OpenCode and plain shells across all your machines - in one grid of live, tmux-backed tiles that never die when you close the app.
</p>

<p align="center">
  <a href="https://github.com/pzzaworks/pzza-code/releases/latest"><b>Download for macOS</b></a> ·
  <a href="https://code.pzza.works">Website</a> ·
  <a href="https://code.pzza.works/docs">Docs</a>
</p>

<p align="center">
  <a href="https://tauri.app/"><img src="https://img.shields.io/badge/Tauri-2-24C8DB?logo=tauri&logoColor=white" alt="Tauri" /></a>
  <a href="https://react.dev/"><img src="https://img.shields.io/badge/React-18-61DAFB?logo=react&logoColor=black" alt="React" /></a>
  <a href="https://www.typescriptlang.org/"><img src="https://img.shields.io/badge/TypeScript-5-3178C6?logo=typescript&logoColor=white" alt="TypeScript" /></a>
  <a href="https://www.rust-lang.org/"><img src="https://img.shields.io/badge/Rust-CE412B?logo=rust&logoColor=white" alt="Rust" /></a>
  <a href="https://github.com/tmux/tmux"><img src="https://img.shields.io/badge/tmux-1BB91F?logo=tmux&logoColor=white" alt="tmux" /></a>
  <a href="https://opensource.org/licenses/MIT"><img src="https://img.shields.io/badge/License-MIT-yellow.svg" alt="License: MIT" /></a>
</p>

<p align="center">
  <img src=".github/screenshot.png" alt="PzzaCode grid with a Claude Code agent, a file manager, a shell and a dev server side by side" width="100%" />
</p>

Every tile is a live terminal - a shell or a coding agent (Claude Code, Codex, OpenCode) - backed by a **tmux** session on the device. Closing the app just detaches: everything keeps running and comes back exactly where you left it. Runs in the browser (talking to a small agent on the device) or as a native desktop app.

## Why

Running one coding agent is easy. Running five - on your laptop, a devbox and an SSH server - turns into a mess of hidden windows, lost sessions and forgotten ports. PzzaCode puts all of them in one view:

- **Nothing dies** - sessions live in tmux on the device, so app restarts and network drops only detach.
- **Every machine, one grid** - local, remote devboxes and SSH hosts side by side, with their ports forwarded to you.
- **Local-first** - your hardware, your accounts. No hosted agents, no lock-in, MIT licensed.

## Features

- **Grid of terminals** - see and drive every session at once; drag to reorder, maximize, or resize a tile.
- **Detached windows** - pop any session out into a window of its own, a separate app in the Dock and `⌘Tab` named after the session; drag it back onto the grid or a workspace tab when you are done.
- **Workspaces** - browser-style tabs group sessions, each with its own grid layout, icon and color.
- **Focus & dim** - spotlight one tile, dim the rest, or grey out everything but the one you clicked.
- **Keyboard-first** - `⌥1-9` switch workspaces, `⌘1-9` jump to a tile, `⌘K` opens the command palette, `⌘V` pastes an image straight to your agent (even over SSH).
- **Per-device agents** - a small agent serves each machine's terminals, ports and saved state; a setup wizard installs it on a new device over SSH.
- **Devices menu** - every device with live meters, plus sync, ports and remote desktop, in one menu bar button.
- **Auto port forwarding** - the device's listening ports mirrored to your machine automatically.
- **Project sync** - one click keeps the same git repos on every device: clone what is missing, stash local edits, fast-forward to the default branch and carry `.env` files across. Every project and device can opt out.
- **Remote desktop** - open a device's Linux desktop over an SSH-tunneled RDP session.
- **MCP** - expose your sessions and ports to Claude / Codex / Zed / Cursor / Windsurf.
- **Live agent usage** - Claude / Codex 5-hour and weekly windows, reset countdowns and plan, read from the accounts on the device.
- **Multi-account** - launch a session bound to a specific Claude or Codex account.

## Getting Started

### Desktop app

Download the latest signed and notarized build for macOS (Apple Silicon) from [Releases](https://github.com/pzzaworks/pzza-code/releases/latest). It updates itself in the background.

### From source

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

## Tech Stack

- **Framework**: React 18 + Vite 6
- **Desktop**: Tauri 2 (Rust, portable-pty)
- **Terminals**: xterm.js (WebGL) + tmux
- **Agent**: Node + node-pty + ws
- **State**: zustand
- **Animation**: Framer Motion

## Contributing

Bug reports and feature ideas are welcome in [Issues](https://github.com/pzzaworks/pzza-code/issues). If PzzaCode saves you some window juggling, a star helps other people find it.

## License

[MIT](LICENSE) © Berke (pzzaworks)
