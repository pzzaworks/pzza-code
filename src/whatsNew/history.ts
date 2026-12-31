import type { Picture, Written } from "./releases";

// Every release from the first one up to 0.3.27, told after the fact from its
// commits, newest first. New releases are written in releases.ts.

/** A scene of the app itself, the same ones Help shows (src/help/generated/scenes.tsx). */
const scene = (name: string, focus?: "middle" | "bottom"): Picture => ({ kind: "scene", scene: name, focus });

export const HISTORY: readonly Written[] = [
  {
    version: "0.3.27", date: "2026-12-30", stories: [], small: [
      ["update", "Restart looks for a newer version first and installs it, so you always land on the latest one"],
      ["shield", "When that check fails or stalls, the update that is already installed goes on"],
    ],
  },
  {
    version: "0.3.26", date: "2026-12-29", stories: [], small: [
      ["device", "Snapshots remember the agents of sessions on other devices, with their mode and folder"],
      ["layout", "Restoring opens a tile for every session that still runs without one"],
      ["shield", "Built-in packages updated to versions without known vulnerabilities"],
    ],
  },
  {
    version: "0.3.25", date: "2026-12-29",
    stories: [
      { title: "Snapshots bring sessions home", text: "Restoring a snapshot now moves sessions that are open in another workspace into its own, without restarting them. Before, there was nothing to restore while they were open somewhere else.", picture: scene("RestoreDemo", "bottom") },
    ],
    small: [
      ["editor", "Editors with unsaved changes stay as they are during a restore"],
      ["bot", "An agent starts again only after its terminal is connected"],
      ["fix", "Terminals open on Macs where the server was installed with npm"],
    ],
  },
  {
    version: "0.3.24", date: "2026-12-29", stories: [], small: [
      ["git", "Checkpoints catch an edit made in the same second that kept the file's size"],
      ["layout", "Closed tiles stay closed on the next start"],
      ["bell", "Notifications in other workspaces stay unread when you close a tile"],
      ["gauge", "Live icons and glass use less processor time"],
    ],
  },
  {
    version: "0.3.23", date: "2026-12-29", stories: [], small: [
      ["layout", "The workspace menu says where a missing session is: behind a maximized one, in its own window, hidden or on a device that is off"],
      ["sparkle", "Click it there to bring it up"],
      ["device", "Sessions of a device you turned off leave the grid"],
    ],
  },
  {
    version: "0.3.22", date: "2026-12-28",
    stories: [
      { title: "Answer right from the notification", text: "Claude Code's option questions can be answered on the notification itself, one by one or several ticked at once. When an agent ends its turn with a yes or no question, both buttons are there too.", picture: scene("NotificationsDemo") },
    ],
    small: [
      ["bell", "Each notification shows its agent's logo, moving while it works and asleep while idle"],
      ["layout", "Questions in hidden tiles and other workspaces are noticed as well"],
      ["sparkle", "Click anywhere on a notification to open what it is about"],
      ["terminal", "A new terminal icon, everywhere"],
    ],
  },
  {
    version: "0.3.21", date: "2026-12-28",
    stories: [
      { title: "An MCP server agents find their way in", text: "Agents that load every tool now get a short list and search for the rest, so less of their context goes to tools. Settings sets the server up for ten more agents.", picture: scene("McpDemo") },
    ],
    small: [
      ["shield", "PzzaCode notices terminals that lost their macOS permissions after an update and offers to refresh them"],
      ["bot", "An agent can ask which session it runs in"],
      ["palette", "16 workspace colors"],
      ["gauge", "New sessions show only the context in the status bar"],
    ],
  },
  {
    version: "0.3.20", date: "2026-12-28",
    stories: [
      { title: "Workspaces, all yours", text: "Delete any workspace but the last one, and hide the ones you do not need right now, All included. A new Settings page puts them in order, keeps every snapshot, and exports or imports workspaces through a file or the clipboard.", picture: scene("WorkspaceTabsDemo") },
    ],
    small: [
      ["layout", "A maximized tile stays maximized when you switch workspaces"],
      ["gauge", "Every session keeps its own choice of cost and context in the status bar"],
      ["sparkle", "Double-click the title bar of a dragged dialog to put it back"],
    ],
  },
  {
    version: "0.3.19", date: "2026-12-25", stories: [], small: [
      ["gauge", "GPU usage in the Devices menu, the Devices hub and each device's settings"],
      ["bot", "New sessions start with the agent and account you picked"],
      ["shield", "A handoff stops the original session only after the new agent has taken over"],
      ["device", "Forwarded ports stay up for as long as the app is open"],
      ["update", "Install PzzaCode with Homebrew"],
    ],
  },
  {
    version: "0.3.18", date: "2026-12-23", stories: [], small: [
      ["fix", "Sessions that work without asking stay that way after a refresh"],
      ["shield", "Sessions that ask for permission keep asking"],
    ],
  },
  {
    version: "0.3.17", date: "2026-12-23", stories: [], small: [
      ["gauge", "Context and cost for the four newest models"],
      ["gauge", "The auto compact line stays between a compact and the next reply"],
      ["fix", "Two corrected rates that made past estimates too high"],
    ],
  },
  {
    version: "0.3.16", date: "2026-12-22", stories: [], small: [
      ["terminal", "Refresh idle refreshes only the sessions that are not working"],
      ["clock", "An agent that does not report its turns counts as idle after a quiet minute"],
    ],
  },
  {
    version: "0.3.15", date: "2026-12-22",
    stories: [
      {
        title: "See who works and who sleeps", text: "Each agent's character moves while it works and falls asleep when it is idle. Idle sessions darken too, so the busy ones stand out in a full grid. Turn that off with Dim idle sessions.",
        picture: { kind: "crew", figures: [{ agent: "claude", mood: "working", name: "api", note: "Working" }, { agent: "codex", mood: "asleep", name: "web", note: "Idle" }, { agent: "gemini", mood: "working", name: "docs", note: "Working" }, { agent: "opencode", mood: "asleep", name: "release", note: "Idle" }] },
      },
    ],
    small: [["layout", "The app and each workspace open on the session that worked last"]],
  },
  {
    version: "0.3.14", date: "2026-12-21",
    stories: [
      { title: "Hand a session to someone else", text: "Let another agent, another account or another device go on with the work of a session. It works with every supported agent, and the dialog lists what travels along before anything starts.", picture: scene("HandoffDemo", "middle") },
      { title: "Pick the account, everywhere", text: "Choose which Claude Code or Codex account a session runs under when you start it, in tasks, in Quick Chat, when you move a session and from the MCP tools.", picture: scene("MultiAccountDemo") },
    ],
    small: [
      ["layout", "A session's name and close button stay visible in narrow tiles"],
      ["text", "Long emails, branches and names end in an ellipsis"],
    ],
  },
  {
    version: "0.3.13", date: "2026-12-20", stories: [], small: [
      ["gauge", "Draws at 120 Hz on ProMotion displays"],
      ["terminal", "Dragging the scrollbar moves full-screen programs evenly"],
    ],
  },
  {
    version: "0.3.12", date: "2026-12-20", stories: [], small: [
      ["terminal", "Smooth trackpad scrolling in programs that fill the terminal"],
      ["layout", "The scrollbar drives those programs too"],
    ],
  },
  { version: "0.3.11", date: "2026-12-20", stories: [], small: [["terminal", "A scrollbar for each session's whole history, in Settings under Terminal"]] },
  {
    version: "0.3.10", date: "2026-12-20", stories: [], small: [
      ["fix", "Dictation records reliably from wired external microphones"],
      ["text", "It tells you which microphone sends only silence"],
    ],
  },
  { version: "0.3.9", date: "2026-12-20", stories: [], small: [["gauge", "The auto compact slider moves in steps of 10, from 30 to 90%"]] },
  { version: "0.3.8", date: "2026-12-20", stories: [], small: [["gauge", "Auto compact has its own switch and percent for every agent"]] },
  {
    version: "0.3.7", date: "2026-12-20",
    stories: [
      {
        title: "Compact before the context runs out", text: "Choose how full an agent's context may get. Once it reaches that point PzzaCode compacts it, but only while the agent is idle and no question is waiting. One filling starts one compact, never two.",
        picture: { kind: "sessions", rows: [{ agent: "claude", name: "api", note: "82%", meter: 82, mark: 80 }, { agent: "codex", name: "web", note: "46%", meter: 46, mark: 80 }, { agent: "gemini", name: "docs", note: "19%", meter: 19, mark: 80 }] },
      },
    ],
  },
  { version: "0.3.6", date: "2026-12-19", stories: [], small: [["bot", "The account each agent runs under has its own place in the status bar"]] },
  {
    version: "0.3.5", date: "2026-12-19", stories: [], small: [
      ["bot", "Session usage names the account each agent runs under"],
      ["layout", "Buttons that do not fit a narrow tile move into a More menu instead of shrinking"],
    ],
  },
  {
    version: "0.3.4", date: "2026-12-18", stories: [], small: [
      ["text", "Help has a page about Session usage"],
      ["fix", "The refresh icon turns on every click"],
    ],
  },
  {
    version: "0.3.3", date: "2026-12-18", stories: [], small: [
      ["gauge", "Session usage works for sessions on other devices"],
      ["bot", "A compact waits until the agent is idle, and never types over text you have started"],
      ["device", "A Sessions tab in the Devices hub"],
      ["update", "Update the agent on another device from the app"],
      ["fix", "Claude Code's idle state is right again on Linux"],
    ],
  },
  {
    version: "0.3.2", date: "2026-12-18",
    stories: [
      {
        title: "What each session costs", text: "The status bar under a tile shows the cost, the tokens and how full each agent's context is. Compact sends the agent its own command for it once it is idle.",
        picture: { kind: "sessions", rows: [{ agent: "claude", name: "api", note: "$1.84", meter: 64 }, { agent: "codex", name: "web", note: "$0.62", meter: 38 }, { agent: "opencode", name: "docs", note: "$0.15", meter: 12 }] },
      },
    ],
    small: [
      ["device", "A device that changed its address is found again by its SSH key"],
      ["text", "Copy on select is a setting, off by default"],
      ["layout", "Drag dialogs and Settings by their title bar"],
    ],
  },
  {
    version: "0.3.1", date: "2026-12-11",
    stories: [
      { title: "Control this window from another device", text: "Agents on a device you allow can use this app's window through the SSH connection that is already there. It is off until you turn it on for that device, and every confirmation names the device that asks.", picture: scene("AgentToolsDemo") },
    ],
    small: [
      ["layout", "The broadcast box floats over the tiles instead of resizing them"],
      ["text", "New guides in Help for moving a session and for coming from Conductor"],
      ["fix", "Search finds names that start with a dotted capital I"],
    ],
  },
  {
    version: "0.3.0", date: "2026-12-10",
    stories: [
      { title: "A new device in one step", text: "Add a Linux or macOS machine and PzzaCode installs everything its agent needs there. When the machine asks for a password, a terminal opens for you to type it, and the device is added on its own afterwards.", picture: scene("DevicesDemo") },
    ],
    small: [
      ["device", "Ports are listed on remote Macs and without Docker or Podman"],
      ["gauge", "The Devices menu opens with its figures filled in"],
      ["fix", "A detached window no longer shows twice for a moment when it comes back"],
    ],
  },
  {
    version: "0.2.99", date: "2026-12-09",
    stories: [
      { title: "A session as an app of its own", text: "Detach a session and it gets its own window, its own icon in the Dock and its own place in Command Tab, named after the session. Everything a tile can do stays, and it goes back to the grid when you want it to.", picture: scene("DetachDemo") },
    ],
    small: [
      ["sparkle", "The field of letters plays at launch, behind setup and in empty workspaces"],
      ["layout", "Sync, Remote desktop and Port manager live in the Devices menu"],
    ],
  },
  {
    version: "0.2.98", date: "2026-12-08",
    stories: [
      { title: "All your devices at a glance", text: "One Devices menu shows the processor, memory, disk and temperature of every machine. The Devices hub behind it opens a device's live stats, processes, Docker containers and files.", picture: scene("DevicesHubDemo") },
    ],
    small: [
      ["git", "Sync installs Git or the GitHub CLI on a device and helps you sign in there"],
      ["text", "Confirmations are a short question with what is on and off"],
      ["fix", "The app always ends when you quit it"],
    ],
  },
  {
    version: "0.2.97", date: "2026-12-07",
    stories: [
      { title: "Move a running session to another device", text: "The branch, unpushed commits, uncommitted files and the conversation go with it. PzzaCode waits until the agent is idle before it moves anything.", picture: scene("HandoffDemo", "middle") },
    ],
    small: [
      ["terminal", "Sessions on a device come back after it restarts, each with its agent"],
      ["device", "Rename any device in Settings"],
    ],
  },
  {
    version: "0.2.96", date: "2026-12-07",
    stories: [
      { title: "Remote desktop sets itself up", text: "Settings installs the viewer on this Mac and prepares Remote Login on the device, over SSH or in a terminal you can follow.", picture: scene("RdpDemo") },
      { title: "Choose which projects go where", text: "Give a device every project or only the ones you select, copy them right away, and let PzzaCode create a missing Projects folder.", picture: scene("SyncDemo") },
    ],
    small: [["bot", "Quick Chat answers the folder trust question when Auto-trust folders is on"]],
  },
  {
    version: "0.2.95", date: "2026-11-27",
    stories: [
      { title: "Help with moving pictures", text: "Help now is the website's documentation, guides included, with scenes that the app draws itself in your theme. It is in Settings, in the Help menu and in the command palette.", picture: scene("TipsDemo") },
    ],
    small: [["bell", "Clicking a notification opens what it is about"]],
  },
  {
    version: "0.2.94", date: "2026-11-26", stories: [], small: [
      ["editor", "Favorite and recent folders in the folder picker, for each device"],
      ["shield", "Security is a section of its own in Settings"],
      ["layout", "Click an open Settings section again to fold it"],
    ],
  },
  {
    version: "0.2.93", date: "2026-11-22", stories: [], small: [
      ["update", "A newer release replaces one that still waits for its restart"],
      ["update", "The newest version is offered with automatic updates off, too"],
    ],
  },
  {
    version: "0.2.92", date: "2026-11-22",
    stories: [
      { title: "Refresh only the sessions you choose", text: "Refresh sessions opens a list grouped by workspace. Refresh everything, or only the ones you tick. Agents start again through your own shell alias, and other programs can come back too.", picture: scene("SecurityPageDemo") },
    ],
    small: [
      ["device", "The Port manager groups ports by session and hides the system's own"],
      ["bell", "Notifications of hidden tiles quote the agent's last message"],
      ["shield", "Git protection no longer stops values that are public by design"],
    ],
  },
  {
    version: "0.2.91", date: "2026-11-20",
    stories: [
      { title: "Ports that say what they are", text: "The Port manager shows what runs on each port, the session that started it, how long it has been up and whether others on the network can reach it.", picture: scene("PortsDemo") },
    ],
    small: [
      ["keyboard", "Command and a number selects a tile"],
      ["layout", "Sized tiles keep their size and the grid scrolls"],
      ["shield", "Every connection needs a known SSH host key"],
      ["shield", "The remote desktop password never shows in the process list"],
    ],
  },
  {
    version: "0.2.90", date: "2026-11-19",
    stories: [
      { title: "The worktrees of a session", text: "Every session has a Worktrees dialog for its repository, or for all repositories in its folder. Its checkpoints are one button further.", picture: scene("WorktreesDemo") },
      { title: "See where a tile will land", text: "Tiles move as a live copy under the pointer and resize to exactly the layout in the preview. A tall tile gets its neighbours stacked beside it.", picture: scene("LayoutDemo") },
    ],
    small: [
      ["editor", "Dropped files and folders open as tiles"],
      ["shield", "Claude Code's folder trust question can be answered for you, if you turn that on"],
    ],
  },
  { version: "0.2.89", date: "2026-11-18", stories: [], small: [["update", "A quiet reminder beside the version replaces the dialog about busy terminals"]] },
  { version: "0.2.88", date: "2026-11-18", stories: [], small: [["terminal", "Idle terminals move to a new version right away; busy ones are named and asked about first"]] },
  {
    version: "0.2.87", date: "2026-11-18",
    stories: [
      { title: "Every session gets its own conversation back", text: "After a refresh or a restore, each Claude Code session goes on with the conversation it had, even when several share a folder. Updates wait until every terminal is idle.", picture: scene("RestoreDemo", "bottom") },
    ],
    small: [["git", "Worktrees lists every repository in a folder of projects"]],
  },
  { version: "0.2.86", date: "2026-11-18", stories: [], small: [["git", "Worktrees finds the repository a session has moved into"]] },
  { version: "0.2.85", date: "2026-11-18", stories: [], small: [["layout", "Resized tiles stay inside the window"]] },
  {
    version: "0.2.84", date: "2026-11-18", stories: [], small: [
      ["text", "Renaming a session renames it on its device, and other windows follow"],
      ["layout", "Every workspace keeps its own tile sizes"],
      ["bot", "Claude Code conversations go on after their folder moved"],
    ],
  },
  { version: "0.2.83", date: "2026-11-17", stories: [], small: [["fix", "The Set up button for Power shows again"]] },
  {
    version: "0.2.82", date: "2026-11-17",
    stories: [
      { title: "Agents keep going with the lid closed", text: "Power settings keep the Mac awake while PzzaCode is open, on the adapter unless you allow the battery. A small helper does the same with the lid closed. Heat and Low Power Mode have safeguards of their own.", picture: { kind: "icon", icon: "power" } },
    ],
  },
  { version: "0.2.81", date: "2026-11-17", stories: [], small: [["fix", "The Agent sessions list closes again"]] },
  { version: "0.2.80", date: "2026-11-17", stories: [], small: [["bot", "Agent sessions always resume in a new session, in the mode you last picked for that agent"]] },
  {
    version: "0.2.79", date: "2026-11-17", stories: [], small: [
      ["layout", "Lists open upward when there is no room below"],
      ["bot", "Agent sessions sits right after Tasks in the top bar"],
    ],
  },
  {
    version: "0.2.78", date: "2026-11-17",
    stories: [
      {
        title: "Pick up any past conversation", text: "Agent sessions lists the conversations your agents had, on every device. Find one and go on where it stopped.",
        picture: { kind: "sessions", rows: [{ agent: "claude", name: "Add search to the notes page", note: "2 hours ago" }, { agent: "codex", name: "Fix the rate limit", note: "Yesterday" }, { agent: "opencode", name: "Write the release notes", note: "Monday" }, { agent: "gemini", name: "Sort tags by use", note: "Last week" }] },
      },
      { title: "Try a theme on before you take it", text: "Move through a searchable list of color schemes and the whole app wears each one, the editor too. Open-source favorites and high contrast themes are in it.", picture: scene("SettingsDemo") },
      { title: "Drop files anywhere", text: "Drop files or folders on a terminal to paste their paths. Anywhere else they open as a new session, in the editor or as a folder tile.", picture: scene("DropDemo") },
    ],
    small: [
      ["text", "Text that a program wrapped over several rows copies as one line"],
      ["git", "The branch icon turns amber when there are uncommitted changes"],
    ],
  },
  {
    version: "0.2.77", date: "2026-11-15", stories: [], small: [
      ["bot", "Seven more agents go on with their conversation after a refresh"],
      ["text", "Listening or Transcribing shows at the cursor while you dictate"],
      ["fix", "Stopping dictation no longer crashes with 48 kHz microphones"],
    ],
  },
  {
    version: "0.2.76", date: "2026-11-15",
    stories: [
      { title: "Dictation, phrase by phrase", text: "Every phrase is recognized in its own language and typed once. Soft words after loud ones are heard, and the first word after a pause is no longer lost.", picture: scene("DictationDemo") },
    ],
    small: [["terminal", "PzzaCode says when terminals still run the version from before an update"]],
  },
  {
    version: "0.2.75", date: "2026-11-15", stories: [], small: [
      ["bot", "Agents come back in the mode and account they were started with"],
      ["bot", "Quick Chat uses the Claude Code account of its device"],
      ["text", "Dictation keeps the last word over background noise"],
    ],
  },
  {
    version: "0.2.74", date: "2026-11-14",
    stories: [
      { title: "An editor for any code file", text: "Open files and folders from Finder or the File menu as tiles. Go to a file or a symbol, search the folder, see who changed a line, and send a selection to an agent.", picture: scene("CodeBarDemo") },
    ],
    small: [
      ["gauge", "Less processor time, fewer threads and less memory while idle"],
      ["palette", "Every surface follows semi-transparent mode, and dark mode has more contrast"],
      ["fix", "Text no longer stretches while a tile is resized"],
    ],
  },
  {
    version: "0.2.73", date: "2026-11-13",
    stories: [
      { title: "Sessions that survive a crash", text: "Every session is written down before a refresh, so a crash or a quit in the middle brings all of them back. The terminal server never restarts on its own, and Refresh sessions asks first.", picture: scene("RestoreDemo", "bottom") },
    ],
    small: [
      ["shield", "The question on screen is checked before an answer is typed"],
      ["editor", "A file is saved whole or not at all, and never over a newer version"],
      ["fix", "PzzaCode no longer holds up logging out of the Mac"],
    ],
  },
  {
    version: "0.2.72", date: "2026-11-13",
    stories: [
      { title: "Give one task to several agents", text: "Tasks starts one agent, several in parallel, a chain where each goes on from the last, or a race for the best result. Every attempt has its own worktree, and the same checks run before you merge one.", picture: scene("TaskModesDemo") },
      { title: "Approve without opening the tile", text: "Answer what an agent asks from its notification. That now works for 19 more agents, and a command that is cut off can be read in full first.", picture: scene("NotificationsDemo") },
    ],
    small: [
      ["git", "A checkpoint for every turn of every agent"],
      ["bell", "Notices only when a hidden agent stops, not for what you can see"],
      ["text", "A box of its own for broadcasts"],
      ["fix", "Dictation no longer makes up text in silence"],
    ],
  },
  {
    version: "0.2.71", date: "2026-11-09", stories: [], small: [
      ["update", "An Update button beside the version shows the progress and restarts"],
      ["sparkle", "The tour always follows setup"],
      ["layout", "Every menu opens with the same fade"],
    ],
  },
  {
    version: "0.2.70", date: "2026-11-08",
    stories: [
      { title: "Review what an agent changed", text: "Read the changes as a diff inside the tile, comment on lines, and send all comments to the agent that works there.", picture: scene("ReviewDemo") },
      { title: "Branch, pull request and checks", text: "The line under a tile shows the branch it is on, how far it is ahead or behind, its pull request and whether the checks pass.", picture: scene("GitDemo") },
      { title: "A worktree for every agent", text: "Start a session in its own worktree so agents do not get in each other's way. Merge it and clean up from the app. PzzaCode warns when two agents share a branch.", picture: scene("WorktreesDemo") },
      { title: "Everything from one search", text: "The command palette finds sessions, workspaces and actions as you type. Jump to a session, open a new one or run any action without looking for its button.", picture: scene("PaletteDemo") },
      { title: "One prompt for many agents", text: "Write once and send it to several sessions together, for example to have every agent run the tests and fix what fails.", picture: scene("BroadcastDemo", "bottom") },
      { title: "Search every terminal at once", text: "Look for a word in the output of all sessions. The matches are listed by session, and picking one jumps to its line.", picture: scene("SearchDemo") },
      { title: "Save a workspace as a snapshot", text: "A snapshot keeps a workspace's sessions and their layout. Bring them back after a restart, or when you return to a project.", picture: scene("SnapshotDemo", "bottom") },
    ],
    small: [
      ["text", "Saved prompts, ready to send to any session"],
      ["layout", "Drag tiles to move them and pull their corner to resize, with one spacing setting"],
      ["sparkle", "Setup fills the window and has a page in Settings"],
      ["keyboard", "Push to talk, and dictation that stops after silence"],
    ],
  },
  {
    version: "0.2.68", date: "2026-11-05", stories: [], small: [
      ["terminal", "Setup installs tmux with Homebrew when it is missing"],
      ["shield", "Grant macOS permissions to tmux next to PzzaCode"],
      ["fix", "Full Disk Access is read correctly on current macOS versions"],
    ],
  },
  {
    version: "0.2.67", date: "2026-11-05",
    stories: [
      { title: "macOS permissions in one place", text: "Setup and Settings show which permissions PzzaCode has, ask for the missing ones and open the exact page in System Settings when macOS no longer asks.", picture: scene("SecurityPageDemo") },
    ],
    small: [
      ["terminal", "Links that wrap over several lines open and copy whole"],
      ["palette", "Grayscale mode for the interface"],
    ],
  },
  { version: "0.2.66", date: "2026-10-26", stories: [], small: [["gauge", "Cost estimates cover the newer Claude models"]] },
  {
    version: "0.2.65", date: "2026-10-03", stories: [], small: [
      ["editor", "Drag the lines between terminal, file list and editor"],
      ["gauge", "The editor opens at once"],
      ["text", "A folder that cannot be read says why"],
    ],
  },
  { version: "0.2.64", date: "2026-10-02", stories: [], small: [["device", "Turning a device off closes the ports forwarded from it"]] },
  { version: "0.2.63", date: "2026-10-02", stories: [], small: [["device", "Close the tiles of sessions on a device that cannot be reached"]] },
  {
    version: "0.2.62", date: "2026-10-02", stories: [], small: [
      ["device", "Turn a device off in Settings and it leaves every menu"],
      ["layout", "Sync, remote desktop and ports hide while there is no other device"],
    ],
  },
  {
    version: "0.2.61", date: "2026-10-01",
    stories: [
      { title: "Links open where you sit", text: "Command-click a link in any terminal and it opens in this Mac's browser, even when the session runs on another device. A plain click stays a click in the terminal.", picture: scene("LinksDemo") },
    ],
  },
  {
    version: "0.2.60", date: "2026-10-01",
    stories: [
      { title: "Usage from every device", text: "Agent usage puts together what every connected device knows and keeps the freshest numbers of each account.", picture: scene("UsageDemo") },
    ],
    small: [
      ["bot", "Agents installed with npm are recognized on Linux"],
      ["fix", "Adding the MCP server again no longer leaves an old entry behind"],
      ["bell", "Long notifications are cut short; the history keeps all of it"],
    ],
  },
  { version: "0.2.59", date: "2026-09-20", stories: [], small: [["layout", "Full screen fits at once, without stretched text"]] },
  {
    version: "0.2.58", date: "2026-09-20", stories: [], small: [
      ["fix", "Hidden terminals can no longer hold up the others"],
      ["layout", "Smoother changes between workspaces and full screen"],
    ],
  },
  { version: "0.2.57", date: "2026-09-20", stories: [], small: [["gauge", "Terminals you cannot see cost no drawing time and still show when something happens"]] },
  { version: "0.2.56", date: "2026-09-19", stories: [], small: [["gauge", "Less processor time in full screen"]] },
  { version: "0.2.55", date: "2026-09-19", stories: [], small: [["gauge", "Usage cards keep their spending details behind More"]] },
  {
    version: "0.2.54", date: "2026-09-19", stories: [], small: [
      ["gauge", "A usage card for each OpenCode key"],
      ["layout", "The window buttons line up with the top bar"],
    ],
  },
  { version: "0.2.53", date: "2026-09-18", stories: [], small: [["fix", "The tour scrolls to what it points at"]] },
  { version: "0.2.52", date: "2026-09-18", stories: [], small: [["fix", "The cards of the tour have room for their text"]] },
  {
    version: "0.2.51", date: "2026-09-17", stories: [], small: [
      ["fix", "The window stays responsive when a device drops off"],
      ["fix", "Terminate always ends the window you meant"],
    ],
  },
  {
    version: "0.2.50", date: "2026-09-17", stories: [], small: [
      ["bell", "A tile's dot is green only when it has something unread"],
      ["layout", "The automatic layout leaves no holes"],
      ["sparkle", "Right-click a workspace tab for its settings, or a tile's header for its layout"],
    ],
  },
  { version: "0.2.49", date: "2026-09-16", stories: [], small: [["keyboard", "Switching workspaces puts the focus on the first tile there"]] },
  { version: "0.2.48", date: "2026-09-16", stories: [], small: [["bell", "A dot on a workspace tab shows that something happened in it"]] },
  {
    version: "0.2.47", date: "2026-09-15", stories: [], small: [
      ["gauge", "Going full screen no longer makes the processor spike"],
      ["layout", "New sessions start in the automatic layout"],
    ],
  },
  { version: "0.2.46", date: "2026-09-15", stories: [], small: [["palette", "Right-click menus look like the menus of the top bar"]] },
  {
    version: "0.2.45", date: "2026-09-15", stories: [], small: [
      ["layout", "The last session fills the rest of its row"],
      ["palette", "An icon for every entry in right-click menus"],
    ],
  },
  { version: "0.2.44", date: "2026-09-15", stories: [], small: [["gauge", "Free plans stay out of Agent usage, whichever device reports them"]] },
  { version: "0.2.43", date: "2026-09-15", stories: [], small: [["gauge", "Accounts on a free plan stay out of Agent usage"]] },
  {
    version: "0.2.42", date: "2026-09-14", stories: [], small: [
      ["git", "Sync tries again when files change under it and skips what is not safe"],
      ["bell", "Notifications name the session and device they come from"],
      ["bot", "Quick Chat opens again with the agent you just picked"],
      ["gauge", "Expired accounts no longer show as errors"],
    ],
  },
  {
    version: "0.2.40", date: "2026-09-13", stories: [], small: [
      ["bell", "Notifications quote an agent's whole answer without broken lines"],
      ["terminal", "Programs in new sessions can send notifications of their own"],
    ],
  },
  {
    version: "0.2.39", date: "2026-09-13", stories: [], small: [
      ["bell", "Notifications show what a program says, with credentials taken out"],
      ["gauge", "The app quits faster"],
    ],
  },
  {
    version: "0.2.38", date: "2026-09-12", stories: [], small: [
      ["device", "Remote desktop connects to a server with a locked screen"],
      ["device", "Remote desktop closes together with the app"],
      ["fix", "Quitting no longer hangs on unfinished output"],
    ],
  },
  {
    version: "0.2.37", date: "2026-09-12", stories: [], small: [
      ["gauge", "Token details for accounts on other devices"],
      ["bell", "No bell for the terminal you are typing in"],
      ["device", "Device pairing is gone; devices connect over SSH alone"],
    ],
  },
  {
    version: "0.2.36", date: "2026-09-12",
    stories: [
      { title: "From port forwarding to a port manager", text: "See what listens on this Mac and what comes over from other devices. Open a service, or stop it after PzzaCode has named exactly what will end. Containers can be stopped as well.", picture: scene("PortsDemo") },
    ],
    small: [
      ["bell", "macOS alerts show the real message and the last line of output"],
      ["text", "Session names may contain spaces"],
    ],
  },
  {
    version: "0.2.35", date: "2026-09-12", stories: [], small: [
      ["git", "Leave out a project that blocks Sync and let the rest go on"],
      ["gauge", "What OpenCode really billed, read from its own history"],
      ["palette", "Agent logos on usage cards"],
      ["editor", "Command F in the editor searches the file"],
    ],
  },
  {
    version: "0.2.34", date: "2026-09-12",
    stories: [
      { title: "Find in a terminal", text: "Press Command F to search a terminal's output. All matches light up, with a count and a switch for upper and lower case.", picture: scene("FindDemo") },
      { title: "A tour of the app", text: "After setup, a short tour points out workspaces, tools, tiles and settings. Start it again from Help whenever you like.", picture: scene("TopbarDemo") },
    ],
    small: [
      ["bot", "OpenCode in Quick Chat"],
      ["gauge", "Refresh an expired Claude sign-in with one click"],
      ["text", "Help reads as articles instead of cards"],
    ],
  },
  {
    version: "0.2.33", date: "2026-09-11",
    stories: [
      { title: "Jump to where it is defined", text: "Hold Command and click a name in the editor to go to its definition, in the same file or in another one. The editor now opens side by side with the terminal.", picture: scene("CodeBarDemo") },
      { title: "MCP for the agents you use", text: "Add PzzaCode's MCP server to OpenCode, Cursor, Windsurf and Zed from Settings as well. The files it changes are backed up first.", picture: scene("McpDemo") },
    ],
    small: [
      ["layout", "Tiles share the width of the grid by themselves"],
      ["gauge", "Usage for OpenCode"],
      ["bot", "Quick Chat starts Codex or Claude Code directly"],
    ],
  },
  {
    version: "0.2.32", date: "2026-09-10", stories: [], small: [
      ["shield", "Quitting asks first when there is unsaved work"],
      ["git", "Sync keeps uncommitted and diverged work safe"],
      ["gauge", "Token trends in Agent usage"],
      ["device", "PzzaCode runs on Apple Silicon Macs only from here on"],
    ],
  },
  {
    version: "0.2.31", date: "2026-09-10",
    stories: [
      { title: "Dictation in more than one language", text: "Change languages in the middle of talking and dictation keeps up. A waveform shows that the microphone hears you, and you choose which one it is.", picture: scene("LanguagesDemo") },
      { title: "Secrets stay out of Git", text: "Git protection reads every commit, push and pull request before it leaves, and stops it when there is a key, a password or an environment file in it.", picture: { kind: "icon", icon: "shield" } },
    ],
    small: [
      ["terminal", "Local sessions live in a background service of their own"],
      ["layout", "Drag workspace tabs into the order you like"],
      ["bot", "Agents get checked controls for the editor, terminals and settings"],
    ],
  },
  {
    version: "0.2.30", date: "2026-09-09",
    stories: [
      { title: "A question without a session", text: "Quick Chat opens a small window with an agent for things that do not need a tile, like asking which script starts the dev server.", picture: scene("QuickChatDemo") },
      { title: "Talk instead of typing", text: "Dictation writes what you say at the cursor of a terminal. The speech is recognized on your Mac.", picture: scene("DictationDemo") },
      { title: "Know when something happened", text: "Notifications collect what your sessions report while you look at something else.", picture: scene("NotificationsDemo") },
      { title: "Make it look like yours", text: "Themes, corner styles and a reworked light appearance, in settings that got pages of their own.", picture: scene("SettingsDemo") },
    ],
    small: [
      ["text", "Instruction files for agents stay the same on every device, with backups"],
      ["bot", "An App Center and an Agents Hub, which left again in 0.2.33"],
    ],
  },
  {
    version: "0.2.29", date: "2026-09-08",
    stories: [
      { title: "Agents can use the window", text: "A connected agent can open files, arrange tiles, switch workspaces and change the layout in the app. Unsaved changes in the editor are protected first.", picture: scene("AgentToolsDemo") },
    ],
    small: [
      ["editor", "The in-app browser is gone"],
      ["palette", "See-through terminals without solid blocks"],
      ["shield", "Links are checked before they open"],
    ],
  },
  {
    version: "0.2.28", date: "2026-09-07", stories: [], small: [
      ["palette", "Separate transparency for the app and its panels"],
      ["git", "Sync leaves linked worktrees alone"],
      ["fix", "Saved sync settings no longer crash the project list"],
    ],
  },
  {
    version: "0.2.27", date: "2026-09-07", stories: [], small: [
      ["palette", "Choose how see-through the app is"],
      ["device", "The MCP server accepts signed-in connections from other devices"],
      ["fix", "Editor layouts stay as you set them"],
    ],
  },
  {
    version: "0.2.26", date: "2026-09-07", stories: [], small: [
      ["editor", "More editor layouts and file actions"],
      ["palette", "A see-through look"],
      ["terminal", "Sessions get an icon by themselves"],
      ["git", "Sync explains Git failures in plain words"],
      ["shield", "Actions that cannot be undone ask first"],
    ],
  },
  {
    version: "0.2.25", date: "2026-09-07", stories: [], small: [
      ["git", "Projects match across devices by their origin, even in different folders"],
      ["fix", "Long project lists show every project"],
    ],
  },
  {
    version: "0.2.24", date: "2026-09-06",
    stories: [
      { title: "The same projects on every device", text: "Sync shows the branch, the changes and the .env files of each repository on each device. Sync all clones what is missing, sets local edits aside, brings the default branch up to date and copies the newest .env files.", picture: scene("SyncDemo") },
    ],
    small: [["editor", "Browse the folders of any device instead of typing paths"]],
  },
  {
    version: "0.2.23", date: "2026-09-06", stories: [], small: [
      ["gauge", "Terminals you are not looking at update in batches, for less processor time"],
      ["gauge", "Reading the whole usage history peaks at 367 MB instead of 2.1 GB"],
    ],
  },
  {
    version: "0.2.22", date: "2026-09-06", stories: [], small: [
      ["text", "Accented letters and box drawing show correctly in local sessions"],
      ["gauge", "An expired Claude sign-in is explained instead of showing a code"],
      ["bot", "Claude accounts in other config folders are found"],
    ],
  },
  { version: "0.2.21", date: "2026-09-06", stories: [], small: [["fix", "The device agent starts again by itself when it stops"]] },
  {
    version: "0.2.20", date: "2026-09-06", stories: [], small: [
      ["gauge", "Agent usage opens right after a restart instead of reading the whole history again"],
      ["palette", "The selected button in the top bar lights up"],
    ],
  },
  { version: "0.2.19", date: "2026-09-06", stories: [], small: [["sparkle", "The MCP server is built from smaller parts, and works as before"]] },
  { version: "0.2.18", date: "2026-09-06", stories: [], small: [["device", "Ports that another tunnel already brings over count as forwarded"]] },
  { version: "0.2.17", date: "2026-09-06", stories: [], small: [["sparkle", "The device agent is built from smaller parts, and works as before"]] },
  {
    version: "0.2.16", date: "2026-09-06", stories: [], small: [
      ["gauge", "Agent usage opens at once and shows when each limit resets"],
      ["device", "Port forwarding connects by itself"],
      ["device", "Open desktop goes back to the window that is already open"],
    ],
  },
  { version: "0.2.15", date: "2026-09-06", stories: [], small: [["layout", "A maximized tile fills only its own workspace"]] },
  {
    version: "0.2.14", date: "2026-09-06", stories: [], small: [
      ["device", "All tiles of a device share one SSH connection"],
      ["device", "Remote desktop opens in full screen without freezing the window"],
    ],
  },
  {
    version: "0.2.13", date: "2026-09-06", stories: [], small: [
      ["device", "New session starts on the device you chose"],
      ["fix", "Homebrew tools are found when the app is opened from the Dock"],
    ],
  },
  {
    version: "0.2.12", date: "2026-09-06", stories: [], small: [
      ["update", "Updates can install in the background, with a switch in Settings"],
      ["device", "Open desktop repairs its own setup and connection"],
    ],
  },
  { version: "0.2.11", date: "2026-09-06", stories: [], small: [["update", "The first version that arrived through the app's own updater"]] },
  {
    version: "0.2.10", date: "2026-09-06",
    stories: [
      { title: "PzzaCode updates itself", text: "The app looks for a new version when it starts and every six hours after that. It shows a bar when there is one, installs the signed build and starts again.", picture: { kind: "icon", icon: "update" } },
    ],
    small: [
      ["layout", "Drag tiles to reorder them, or onto a workspace tab to move them"],
      ["device", "Remote desktop for devices without a screen"],
    ],
  },
  {
    version: "0.2.9", date: "2026-09-06",
    stories: [
      { title: "An agent that answers only to you", text: "Every request to the device agent needs a key made at launch, and web pages are turned away. Files on other devices stay within your home folder, and keys and sign-in files are never handed out.", picture: { kind: "icon", icon: "shield" } },
      { title: "What a month of agents costs", text: "Agent usage draws the last 30 days and adds up today, yesterday and the month, in dollars and tokens.", picture: scene("UsageDemo") },
    ],
    small: [
      ["editor", "The code editor opens files on other devices"],
      ["layout", "Move a tile to another workspace from its header"],
      ["shield", "Programs cannot write to your clipboard unless you allow it"],
    ],
  },
  {
    version: "0.2.8", date: "2026-09-05",
    stories: [
      { title: "Every device in one grid", text: "Sessions on your other machines open as tiles next to the local ones, over SSH. Two sessions with the same name on different devices no longer get mixed up.", picture: scene("NewSessionDemo") },
    ],
    small: [
      ["device", "Hosts from your SSH config are one click away when you add a device"],
      ["gauge", "Accounts without a sign-in stay out of Agent usage"],
    ],
  },
  {
    version: "0.2.7", date: "2026-09-05",
    stories: [
      { title: "A remote desktop with one click", text: "PzzaCode sets up GNOME Remote Desktop on a device over SSH, keeps its password in your Keychain and opens the desktop.", picture: scene("RdpDemo") },
    ],
  },
  {
    version: "0.2.6", date: "2026-09-05", stories: [], small: [
      ["device", "Port forwarding brings the ports of the device you pick to this Mac"],
      ["gauge", "Agent usage reads Claude Code's sign-in from the Keychain"],
    ],
  },
  { version: "0.2.5", date: "2026-09-05", stories: [], small: [["text", "The device agent is called PzzaCode everywhere"]] },
  { version: "0.2.4", date: "2026-09-05", stories: [], small: [["shield", "The app has an identity of its own on macOS"]] },
  {
    version: "0.2.3", date: "2026-09-05", stories: [], small: [
      ["palette", "A new, flat app icon"],
      ["fix", "Terminate ends sessions on this Mac again"],
    ],
  },
  { version: "0.2.2", date: "2026-09-05", stories: [], small: [["fix", "The agent installs on other devices"]] },
  {
    version: "0.2.1", date: "2026-09-05",
    stories: [
      { title: "Add a device without typing", text: "PzzaCode finds the hosts in your SSH config and the keys in your SSH folder and offers them when you add a device.", picture: scene("DevicesDemo") },
    ],
    small: [["fix", "tmux, ssh and Node.js are found when the app is opened from Finder"]],
  },
  {
    version: "0.2.0", date: "2026-09-05",
    stories: [
      { title: "Nothing to start by hand", text: "PzzaCode brings its own local agent, starts it with the app and stops it when you quit. The setup opens by itself the first time.", picture: scene("SetupDemo") },
      { title: "Agents get the whole toolbox", text: "The MCP server now covers sessions, accounts, usage, spending, files and installing on other devices.", picture: scene("McpDemo") },
    ],
  },
  {
    version: "0.1.0", date: "2026-09-05",
    stories: [
      { title: "Every terminal in one grid", text: "PzzaCode begins as a grid for running and watching many terminals and coding agents at once. tmux carries every session underneath.", picture: scene("OverviewDemo") },
      { title: "Workspaces keep projects apart", text: "Group sessions into workspaces and switch between them from the tabs at the top.", picture: scene("WorkspaceTabsDemo") },
      { title: "A code editor in every tile", text: "Open the files behind a terminal without leaving it. The editor starts in the folder the terminal is in, colors the code, and shows images and PDFs.", picture: scene("CodeBarDemo") },
      { title: "What your agents have left", text: "Agent usage shows how much of each account's limits is used or left, with an estimate of what it cost.", picture: scene("UsageDemo") },
    ],
    small: [
      ["device", "Port forwarding and remote desktop for other devices"],
      ["bot", "Start a session with the account you pick"],
      ["sparkle", "An MCP server, so agents can use PzzaCode too"],
      ["text", "Help with a preview of every panel"],
    ],
  },
];
