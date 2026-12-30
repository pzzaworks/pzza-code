import { GIT_PROTECTION_INSTRUCTIONS } from "./git-protection-policy.js";

// What an agent knows about PzzaCode before it looks at any tool: clients that
// load tools on demand show only the tool names and this text. The opening
// paragraph stands on its own within 512 characters, all that Codex is sure to
// read; the whole text stays under the 4,096 at which Claude Code cuts it.
export const MCP_INSTRUCTIONS = `PzzaCode is the app that shows this user's terminals. Each session is a tile in a workspace, on this or another device. When the user asks to open, list, read, message, move or end a session, terminal, tile or workspace, or to start another agent or a server in its own terminal, use these tools. Do not use plain tmux, a background shell or another terminal app for that: it opens no tile. Before any commit, push or pull request, call git_protect.

## Sessions

- current_session tells which session you run in, or that you run outside PzzaCode.
- app_get_state lists tiles, workspaces and devices with the IDs other tools take.
- app_create_session opens a new session as a tile. deviceId "this-mac" is the machine the app runs on. Set cwd, and agent { id, mode } to start a coding agent in it; use the mode the user asked for, otherwise one that asks before acting. It answers before it is done: read runtime.sessionCreation from app_get_state.
- app_open_session shows a session that already runs.
- To send a prompt or command to a tile: app_terminal_paste, then app_terminal_submit. Read the answer with app_terminal_read_output, and search every tile with app_search_terminals.
- app_hand_off_session moves a session to another device, agent or account. app_move_to_worktree starts its agent in a new Git worktree.
- Leave clientId out while one app window is open. A window with deviceHost in app_list_clients runs on another device and calls this device by that name.
- app_ tools need "Allow app window control" in PzzaCode's Settings > Connections. When no window is available, tell the user to turn it on instead of working around it. list_sessions and create_session work without it, but open no tile.

## Bots

- Bots are named coding agents of the user that work when asked and on a schedule, even while the app is closed. For work that repeats or comes later, offer one instead of a cron job.
- list_bots shows them, create_bot makes one, ask_bot gives it work now or with when on a schedule, get_bot reads its replies, its jobs and the question it waits with. bot_history lists what they did, this year and last. A bot's role and lasting rules go into its systemPrompt, not into every job; set_shared_system_prompt sets one for all bots.
- Make, change or delete bots only as the user asked. answer_bot passes on the user's decision; never approve a bot's request on your own.

${GIT_PROTECTION_INSTRUCTIONS}`;
