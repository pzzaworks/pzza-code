import type { BotMascot } from "../../server/lib/bot-mascots.js";
import type { SessionAgentId } from "../../server/lib/session-agents.js";
import { HISTORY } from "./history.ts";

// What is worth a picture in a release. Everything else about it comes from its
// commit (scripts/release-log.mjs), so a version that is not listed here still
// gets its page. A picture is described, not drawn: pictures.tsx knows the kinds.
//
// Node reads this file as it is (scripts/release-notes.mjs), so it holds only
// data and types.

export type Mood = "working" | "waiting" | "asleep" | "awake";
export type IconName = "globe" | "bell" | "bot" | "clock" | "device" | "editor" | "fix" | "gauge" | "git" | "keyboard" | "layout" | "palette" | "power" | "shield" | "sparkle" | "terminal" | "text" | "update";
/** A mascot, or an agent's own character. */
export interface Figure { mascot?: BotMascot; agent?: SessionAgentId; color?: string; mood?: Mood; name?: string; note?: string }

export type Picture =
  /** A scene of the app itself, by its name in Help; `focus` is the part to keep when it is taller than the picture. */
  | { kind: "scene"; scene: string; focus?: "middle" | "bottom" }
  /** Mascots in a row, with a name and a line under each, or a crowd of them without. */
  | { kind: "crew"; figures: Figure[] }
  /** A conversation; `keys` are the buttons under a line. */
  | { kind: "chat"; with: Figure; lines: { from: "me" | "them"; text: string; keys?: string[] }[] }
  /** A terminal: what the user asked, the calls it led to, and what was said. */
  | { kind: "terminal"; lines: { type: "ask" | "call" | "say"; text: string; note?: string }[]; beside?: Figure }
  /** A window with a list, and what each agent added and removed, as parts of the width. */
  | { kind: "changes"; agents: { id: SessionAgentId; added: number; removed: number }[] }
  /** Sessions in a list; `meter` and `mark` are percents. */
  | { kind: "sessions"; rows: { agent: SessionAgentId; name: string; note: string; meter?: number; mark?: number }[] }
  /** One big icon, or the keys of a shortcut. */
  | { kind: "icon"; icon: IconName }
  | { kind: "keys"; keys: string[] }
  /** A real picture from src/whatsNew/images, by file name. */
  | { kind: "image"; file: string; alt: string };

export interface Story { picture: Picture; title: string; text: string; open?: "bots" | "tasks" | "voice" }
export interface Written {
  version: string;
  /** Known from its commit for the newest releases. */
  date?: string;
  stories: Story[];
  /** The smaller things, instead of the lines of its commit. */
  small?: [icon: IconName, text: string][];
}

export const WRITTEN: readonly Written[] = [
  {
    version: "0.3.42",
    stories: [
      {
        title: "Sync updates projects without switching branches", text: "With Switch to the latest development or main turned off, Sync used to skip every project you already had. Now a main or development without edits moves forward to its remote. Other branches, edited files and commits you have not pushed stay as they are.",
        picture: { kind: "icon", icon: "git" },
      },
    ],
    small: [
      ["bell", "The notice after a sync counts the projects that were kept on their own branch"],
      ["git", "Sync says when another repository seems to answer at a project's address, for example after a rename"],
    ],
  },
  {
    version: "0.3.41",
    stories: [
      {
        title: "A bot moves with what it knows", text: "Pick another device for a bot and it brings its conversation, the folder it works in and the plugins, skills and MCP servers missing there. Its agent has to be installed and signed in on that device. What holds a key stays behind, and the bot tells you what.", open: "bots",
        picture: { kind: "chat", with: { mascot: "slice", color: "#f7768e", name: "Nightwatch", mood: "awake" }, lines: [
          { from: "me", text: "You are on the other machine now. Where were we?" },
          { from: "them", text: "Two tests were still failing. I have the branch here and go on with them." },
        ] },
      },
      {
        title: "Plugins, skills and MCP servers stay current", text: "Once an hour the device of a bot updates what its agent has installed. A bot that rests then opens its conversation again with the new ones, so you never have to restart it.", open: "bots",
        picture: { kind: "icon", icon: "update" },
      },
    ],
    small: [
      ["bot", "A file suggested under Takes along can be dismissed for good"],
      ["text", "The message box of a bot is at the bottom from the first message on"],
      ["layout", "Rows and buttons that touched each other have a gap between them"],
      ["palette", "All two-way switches have the same size, and fields no longer glow"],
      ["bell", "View all notifications stays in place while the list fades out above it"],
    ],
  },
  {
    version: "0.3.40",
    stories: [
      {
        title: "Pick the agent where you write", text: "New session is one box now. Terminal or an agent is a list inside it that you can search, next to the folder, the device and the workspace, and the big title is gone.",
        picture: { kind: "scene", scene: "NewSessionDemo" },
      },
      {
        title: "Every button is there when it fits", text: "A wide tile shows all its buttons again. Only when it gets narrow do Duplicate, Detach, Move and Hide go into the … menu, and the rest follow one by one.",
        picture: { kind: "scene", scene: "ControlsDemo" },
      },
    ],
    small: [
      ["palette", "Buttons, fields, lists, cards and windows have the same corner and the same edge everywhere"],
      ["bell", "In a notification the title, the session, the text and the time stand apart, and unread ones are brighter"],
      ["globe", "The page beside a terminal is called Browser now, in the tile, in ⌘K and in Settings"],
      ["text", "The Refresh sessions window says less"],
    ],
  },
  {
    version: "0.3.39",
    stories: [
      {
        title: "The voice waits for you", text: "Your agents keep their small sounds, but the voice that says what happened is off until you want it. Listen to it and turn it on in Settings, Sounds. Sound settings you already changed stay as they are.", open: "voice",
        picture: { kind: "chat", with: { agent: "claude", name: "search", mood: "awake" }, lines: [
          { from: "them", text: "All done. It's ready for you." },
          { from: "them", text: "I need you for a second." },
        ] },
      },
    ],
    small: [
      ["bot", "Help has a page about bots: making one, schedules, Telegram, and work that goes on while PzzaCode is closed"],
      ["sparkle", "The pictures in Help show Tasks, Bots, Devices and Settings as they look now"],
    ],
  },
  {
    version: "0.3.38",
    stories: [
      {
        title: "Smaller, calmer windows", text: "Tasks, Bots, Agent sessions, Devices and Settings share one compact size, one quiet look and one place. Opening one closes the other, and Esc puts you back in the terminal you left.",
        picture: { kind: "scene", scene: "TasksDemo" },
      },
      {
        title: "Say what it should do", text: "New session starts with the work: pick an agent, write what you want, choose the folder and go. An empty workspace is that same box, ready to type in.",
        picture: { kind: "terminal", lines: [
          { type: "ask", text: "Find why the login page is slow and fix it" },
          { type: "call", text: "npm test", note: "14 passing" },
          { type: "say", text: "One query ran for every row. It runs once now." },
        ] },
      },
      {
        title: "Talk to your bots", text: "A bot is a chat now. Write to it, watch it say what it is doing, and read its whole answer, with everything it did on its schedule in the same conversation. No terminal in sight.", open: "bots",
        picture: { kind: "chat", with: { mascot: "tomato", color: "#f7768e", mood: "awake", name: "Packer" }, lines: [
          { from: "me", text: "Is the release ready?" },
          { from: "them", text: "All tests pass. Two pull requests are still open, and both can wait." },
          { from: "me", text: "Great, write the notes" },
        ] },
      },
      {
        title: "Answer with a click", text: "When a bot needs a decision, its question is in the chat with the answers as buttons. Pick one and it goes on.", open: "bots",
        picture: { kind: "chat", with: { mascot: "mushroom", color: "#9ece6a", mood: "waiting", name: "Scout" }, lines: [
          { from: "them", text: "May I install size-limit?", keys: ["Yes", "No"] },
        ] },
      },
      {
        title: "See which session needs you", text: "The command palette shows every session as it is right now, and the ones that wait for you come first. ⌘J takes you from one to the next.",
        picture: { kind: "sessions", rows: [
          { agent: "codex", name: "checkout", note: "Needs you" },
          { agent: "claude", name: "search", note: "Working" },
          { agent: "opencode", name: "docs", note: "Idle" },
        ] },
      },
      {
        title: "Hear your agents work", text: "Small switches tell you how it goes without looking: up when an agent starts, down when it is done. A voice says the rest: done, failed, or that it needs you. Pick a woman or a man and any language dictation knows in Settings, Sounds, or turn the voice or the sounds off.",
        picture: { kind: "sessions", rows: [
          { agent: "claude", name: "search", note: "Needs you" },
          { agent: "codex", name: "checkout", note: "Done" },
          { agent: "opencode", name: "docs", note: "Working" },
        ] },
      },
      {
        title: "Changes that read themselves", text: "Changes opens with its first file, and the arrow keys take you through the rest. Only the words that really changed stand out; a new line is simply green.",
        picture: { kind: "changes", agents: [{ id: "codex", added: 46, removed: 12 }, { id: "claude", added: 28, removed: 30 }] },
      },
      {
        title: "Write a task the way you think", text: "Starting prompts and tasks keep their lines, lists and backslashes, right up to the agent. ⌘↵ starts the task from anywhere in the form.", open: "tasks",
        picture: { kind: "terminal", lines: [
          { type: "ask", text: "Fix these:\n  - the login test\n  - \\d+ in the price" },
          { type: "call", text: "npm test", note: "14 passing" },
          { type: "say", text: "Both are fixed." },
        ] },
      },
    ],
    small: [
      ["terminal", "A tile whose connection drops, after sleep or a network change, comes back by itself, and one whose session ended says so and can start it again"],
      ["keyboard", "Esc reaches an agent, vim or a shell at once: in every tile it came half a second late, and a key or click right after it joined it as another key"],
      ["keyboard", "Shift+Enter starts a new line in an agent's prompt instead of sending it, and on a Mac Cmd with Left, Right or Backspace works on the line as in any text field"],
      ["fix", "When PzzaCode's agent on this device does not answer, every panel says so in plain words instead of \"Failed to fetch\""],
      ["fix", "Choosing a folder: the arrow keys no longer jump back to the pointer, Backspace still goes up after a click, and a folder that is gone offers the way home"],
      ["fix", "Parallel tasks: a line keeps its agent when you add or remove lines above it, and can use another account of the default agent"],
      ["bot", "A message to a bot that you have not sent, and a bot you have not saved, are there again when you come back to them"],
      ["text", "A saved prompt, a commit message, a review comment or an answer to an agent that you began to write is still there when its window was closed, and so are prompts for a new session, a task or a bot after the app restarts"],
      ["text", "The first prompt of a new session is kept when you close the form or look at another agent before you start it"],
      ["palette", "Accent colored text, grey hints, charts and focus rings read well in every one of the themes"],
      ["keyboard", "Tab stays inside a dialog that ends with a folded section"],
      ["device", "Add a device: choosing another host from your SSH config no longer keeps the name and key of the one before"],
      ["keyboard", "Agent sessions, checkpoints and the bots' Telegram page open from the command palette too"],
      ["keyboard", "Cmd+E takes the keyboard from a terminal to the editor, page or buttons of its tile, and back"],
      ["keyboard", "Option can be the Meta key on a Mac, for shortcuts such as Option+P in Claude Code: turn on Option as Meta in Settings, Terminal"],
      ["shield", "When an agent asks to end, move or delete something you have three minutes to answer: after twenty seconds the button used to do nothing. A question that runs out closes by itself and leaves a notice"],
      ["editor", "Cmd+click a file path in a terminal, such as src/app.ts:42, to open it in the tile's editor at that line, on any device. Shift+Cmd+click shows it in Finder"],
      ["palette", "Every theme is readable: faint labels, status colors and code comments are strengthened where a theme made them hard to see"],
      ["clock", "Agent sessions from Codex that began long ago and went on today are listed under Today"],
      ["device", "A tile on another device uses that device's own folder, also when a session on this Mac has the same name, and follows it after a cd"],
      ["shield", "A message with several lines is no longer sent to a plain shell, where every line would have run as a command"],
      ["bot", "The steps of a task get your instructions with their lines and lists as you wrote them"],
      ["terminal", "Searching a terminal, or all of them at once, covers the whole session history instead of only what is on screen, and scrolls to the match"],
      ["terminal", "Right-click a terminal and pick Copy all output to copy a whole log, not only the part on screen"],
      ["fix", "Text pasted while a picture is still on its way to the device is no longer lost"],
      ["editor", "An open file shows what an agent writes to it right away, and the file tree shows files as they come and go"],
      ["git", "Changes stay where you were reading: while an agent goes on writing, when you look at another file, and between Unified and Split. Your comments follow their lines, and the box you write in stays open"],
      ["bot", "A bot's system prompt can come with files and folders, which its agent reads at the start of every conversation"],
      ["editor", "Every file opens again at the line you left it, with the cursor, also after the app restarts"],
      ["editor", "With unsaved edits of your own, the editor tells you when the file changed and keeps what you wrote"],
      ["device", "Files and pictures on their way to another device show in the tile, and you can stop the copy"],
      ["terminal", "New session lists what already runs on the device you picked, and opens it in the workspace you picked"],
      ["git", "A worktree is not removed while a session works in it, also one that has no tile"],
      ["fix", "A task keeps track of its agent when you rename its terminal or hand it to another agent or account"],
      ["device", "Sessions a device could not start again right after its restart, because it was not answering yet, are tried again instead of forgotten"],
      ["device", "A device added with its own port or identity file stays reachable after the install, and your other SSH connections to it are left alone"],
      ["device", "Add a device says what is missing in the form, adds with Enter, and tells you when an install fails while it is closed"],
      ["text", "Command 0 puts the terminal font size back to the default"],
      ["fix", "Escape in a name or prompt you are editing, or in a right-click menu, no longer closes the whole window around it"],
      ["terminal", "A broadcast some sessions missed can be sent again to just those, and an unsent message is kept when the bar closes"],
      ["fix", "Project sync no longer stays on Scanning when a device changes while a sync finishes"],
      ["keyboard", "Choosing a word with Enter while typing Japanese, Chinese or Korean no longer sends the message or saves the name"],
      ["keyboard", "The More menu of a narrow tile works with the arrow keys"],
      ["fix", "Escape closes a workspace panel and puts you back in the session"],
      ["fix", "What goes wrong in Settings > Security > Permissions stays on screen long enough to read"],
      ["fix", "Settings > Connections no longer says the server is unreachable while it is still reading, and offers another try when it is"],
      ["editor", "Enter in the editor's project search waits for the results of what you typed"],
      ["device", "Files in Devices keeps to the folder you picked last, and no longer offers to move links"],
      ["device", "Actions on several containers at once each show their own progress in the Docker view"],
      ["device", "The process list in Devices searches and sorts every process, not only the 500 busiest, and pausing one is called Pause"],
      ["terminal", "Agent sessions no longer resumes the top conversation of the old list when you press Enter before a new search has its results"],
      ["terminal", "Changing the agent or device of Quick Chat while a chat is still opening opens the one you picked"],
      ["gauge", "Agent usage keeps the last limits on screen when a refresh fails, and says so"],
      ["text", "Letters like g and p are no longer cut off at the bottom in the task list and in select boxes"],
      ["device", "The Port manager also lists a dev server you run in another terminal app from a folder outside your home folder"],
      ["device", "Stopping a service in the Port manager waits until its port is free, says when it is not, and keeps your search and filter"],
      ["git", "When a merge stops on conflicts, one click asks the agent in that worktree to resolve them"],
      ["git", "Project sync says which projects it left alone and why, in the list and in its notice"],
      ["palette", "In dark themes the main button of every window is filled now, so you see at once what to press"],
      ["editor", "Long lines of Markdown and text files wrap in the editor, and a button wraps them in code too"],
      ["keyboard", "Sync projects can be started from the command palette"],
      ["git", "Sync projects tells in plain words what it will do to your files before you press it, and the Port manager says in one line what it forwards"],
      ["layout", "Notifications and New session stay in the top bar in a narrow window"],
      ["terminal", "An idle terminal stays easy to read: it only steps back a little, and its icon sleeps in the corner"],
      ["palette", "Semi-transparent reaches every page: fields, switches, lists and table heads let what is behind the window through too"],
      ["layout", "A new task shows its way: a line runs from your branch to every agent that will start. A new bot stands on the box you write to it in"],
      ["palette", "The live field of Bots runs out into the page, and stands over Tasks, Agent sessions, Devices and About too"],
      ["text", "Text has the same few sizes everywhere: the smallest grew, and the oversized titles and numbers came down"],
      ["device", "A device draws its CPU, GPU, memory and disk as lines over each other, full from the first seconds"],
      ["globe", "A page beside a terminal no longer flashes white while it loads"],
      ["fix", "Agent sessions no longer says it shows more conversations than there are"],
      ["layout", "A tile's header keeps the buttons you use all the time. Move, detach, duplicate and hide are in its … menu"],
      ["git", "A session shows what it has changed: lines added, lines removed and new files, in its tile. A click on them opens the changes"],
      ["bell", "A tile says what its session has for you and since when: Needs you, Done or Ended. One that needs you has a frame, so it stands out in a full grid"],
      ["globe", "The page a session serves opens beside its terminal, with a button next to the editor's: the tile's status bar lists its ports as the Port manager does, to show, open in the browser or stop. The page waits for a server that is not up yet and loads again when one comes back, and a web address such as your docs opens there too"],
      ["editor", "Search in folder can keep to the files you name, like src, *.ts or !*.test.ts: press the filter button beside the search field"],
      ["git", "The pull request in a tile's footer says Ready to merge once nothing holds it back, or Conflicts when it cannot be merged as it is"],
      ["editor", "Show an agent what you mean: paste a screenshot into the prompt of a new session, a task or a message to a bot, or drop files on it. They are copied to the device it runs on"],
      ["fix", "Changes show every file of a new folder. The folder was one row before, which could not be opened"],
      ["git", "Changes list code first, then tests, then lock files and generated ones, which stay folded until you open them"],
      ["fix", "What you type right after Cmd+K, before the search is there, goes into the search and no longer into the terminal"],
      ["palette", "Cmd+K closes the search again, and a place such as Bots comes before the rows that only begin with its name"],
      ["layout", "First-time setup is one window: what PzzaCode runs on and the agents it found, without a page before it"],
      ["layout", "In a narrow window, a tool opened from search or a shortcut shows its panel"],
      ["layout", "Quick Chat has a New chat button, and more room for the conversation"],
      ["layout", "Agent sessions lists every folder from the start, and its filters are one quiet line"],
      ["layout", "A device opens on the sessions it runs, with its live values in one strip"],
      ["bell", "Notifications are one calm list, with how long ago each came"],
      ["layout", "Settings has a search: type what you want to change and its row comes up"],
      ["layout", "A new task is one box: what should change, the repository, the branch and Start. A task's own page gives its height to the changes"],
      ["bot", "When a bot should do a job is one button now, with the times, days and intervals in a panel of their own"],
      ["text", "Pasting into a terminal's Find field stays in the field"],
      ["gauge", "Docker logs with very long lines no longer hold up the app"],
      ["shield", "Deleting a snapshot or a saved prompt asks first"],
      ["fix", "Restoring a snapshot also starts sessions that ended while their tile was still open"],
      ["device", "Every session in a device's list has an Open button, or Show when it is open already"],
      ["fix", "On another Mac, a file that was deleted there is noticed and can be saved back, and a folder that does not exist is no longer called outside your home folder"],
      ["fix", "A new session on another device finds a free name by itself, also when sessions you do not see here run there"],
      ["terminal", "When a paste or a dropped file does not arrive, the terminal itself says why"],
      ["fix", "Large files dropped onto a session on another device get the time a slow connection needs"],
      ["fix", "Cells from a spreadsheet and text from a document paste as text, no longer as a picture of it"],
      ["bot", "An agent that reads another terminal gets its history too, so a long answer no longer comes back cut off"],
      ["text", "Saved prompts can have several lines and be up to 8000 characters long"],
      ["fix", "Saving a file with Windows line breaks keeps them. One edit used to change every line of the file"],
      ["fix", "Double-clicking the right half of a word's last letter in an agent's screen selects the word, and a triple click at the end of a row selects that row"],
      ["bell", "A hidden terminal tells you when its command ends or waits for an answer, such as a password, instead of whenever something prints"],
      ["bell", "A session at the edge of the window is no longer taken for a hidden one when the app opens, which brought a notice about output you were looking at"],
      ["layout", "Nine sessions fit a laptop screen: three rows used to run past the bottom of the window by a little"],
      ["layout", "The Mac menu bar opens Tasks and Bots from View, and its Help menu has every topic"],
      ["shield", "Pasted text can no longer end its own paste: control characters hidden in what you copied are left out, so nothing in it runs as if you had typed it"],
      ["terminal", "A session needs no name: leave it empty and it gets one from its folder"],
      ["layout", "Only the tile you work in shows its buttons; the others show theirs under the pointer"],
      ["keyboard", "The keyboard goes to the session you just made or opened, and back where it was when a window closes"],
      ["keyboard", "A broadcast takes the keyboard when it opens, so the message goes to every selected session and not only to the last one"],
      ["device", "The Devices window fits a narrow screen: the devices move above the view, and every tab, process and container name can be reached"],
      ["shield", "The question before a session ends names it, and the agent that stops with it"],
      ["keyboard", "The palette finds what you type: close, kill, rename or usage lead to the right action first, before the help pages"],
      ["keyboard", "Renaming, moving and ending a session, usage, notifications and ports are in the palette"],
      ["keyboard", "Closing a window or a panel with Esc or a click beside it gives the keyboard back to your session"],
      ["gauge", "A Mac's page shows the same memory as its meters, without counting caches as used"],
      ["git", "A task says in one line what stands between it and landing, instead of a list of warnings while its agent works"],
      ["git", "Attempts by the same agent have numbers, and a chain no longer says it needs you between two steps"],
      ["git", "A merge stopped by a commit hook shows what the hook said instead of calling it a conflict"],
      ["git", "Merging, pull requests and moving a session work when a tag has the same name as the branch"],
      ["clock", "Each bot has its jobs in a tab beside the chat, and the clock in the message box plans a new one"],
      ["bot", "A bot no longer says it needs you after its question was answered, and tells its real answer instead of the last step it took"],
      ["device", "Many bots on one device no longer make it look as if that device does not answer"],
      ["device", "Container logs with a broken character open on a Mac"],
      ["device", "Programs from Homebrew and Docker are found on a Mac you reach over SSH, so its sessions, Quick Chat, Docker and ports work without changing its shell setup"],
      ["layout", "A task's changes fill the window when it is narrow"],
      ["text", "Names such as .env are written the right way round in the lists of what is deleted or restored"],
      ["gauge", "What you click answers at once while the app opens many sessions, instead of waiting for their checkpoints"],
      ["editor", "Project search says when a file has more matches than it shows, and a slow regular expression no longer holds up the app"],
      ["gauge", "A Claude account whose sign-in ran out says so in Agent usage and can be renewed there, and limits that have reset since are no longer shown as used up"],
      ["bot", "A bot that could not move with its Telegram chat stays on one device instead of working on two"],
      ["terminal", "With many agents open at once, each keeps its own account and conversation when it is started again"],
      ["fix", "PzzaCode starts and finds your tools also when your shell profile prints something, as nvm does"],
      ["device", "A device that cannot be reached for a moment keeps its sessions in the list instead of looking empty"],
      ["device", "Moving a session no longer waits forever when the other device refuses it, and says why"],
      ["fix", "Adding PzzaCode's tools to Claude Code or Codex covers every account on the device"],
      ["fix", "Zed gets PzzaCode's tools in its current format, and a settings file linked from a dotfiles folder stays a link"],
      ["git", "The setup for new worktrees takes folders such as certs/, not only files"],
      ["git", "The setup for new worktrees keeps what you typed when you look something up in another app or close it before saving"],
      ["git", "A pull request is not marked as failing for a check that was cancelled because it started again"],
      ["git", "Project sync says that a device is offline instead of calling the repository deleted"],
      ["text", "Check results, container logs and Git errors show plain text, without leftover colour codes or every step of a progress bar"],
      ["editor", "A link to a folder opens like a folder in the file tree and the folder picker"],
      ["device", "Forwarded ports stay up when the source device misses one answer"],
      ["device", "Sessions a restarted device lost are tried again when it does not answer yet, and setting a Mac's clock is not taken for a restart"],
      ["device", "Devices whose login shell is fish or csh work, and one that does not answer holds back no other"],
      ["device", "Devices whose Node.js is outside the usual path are found, and an unreachable one says so instead of not found"],
      ["terminal", "A Mac that serves the browser version no longer runs out of terminals after many were opened and closed"],
      ["terminal", "Sessions renamed one after another keep their tiles"],
      ["text", "Emoji and accented letters in long messages, orders and commit messages stay whole"],
      ["layout", "A saved workspace on automatic columns keeps its order, titles and hidden tiles"],
      ["fix", "Installing on another device no longer hangs or says done when the connection drops halfway"],
      ["git", "A new tile on a slow device no longer leaves the other tiles without their branch"],
      ["gauge", "Spend is right when the clocks change and for sessions forked from another"],
      ["editor", "Quick Open leaves out deleted files, and the file tree the ones Git and macOS keep for themselves"],
    ],
  },
  {
    version: "0.3.37",
    stories: [
      {
        title: "Bots pick up where they were stuck", text: "A bot that was already waiting at the question about its folder now goes on by itself when you open it, save it or give it work, also after PzzaCode was updated or started again.", open: "bots",
        picture: { kind: "crew", figures: [{ mascot: "tomato", color: "#f7768e", mood: "awake", name: "Packer", note: "Back at work" }] },
      },
    ],
    small: [
      ["shield", "When an agent does not take the answer, the question is left to you instead of being tried again"],
    ],
  },
  {
    version: "0.3.36",
    stories: [
      {
        title: "No more asking about the folder you picked", text: "Pick a folder for a session, a task or a bot, and its agent starts right away instead of asking whether you trust it. Approvals for commands and edits still come to you.",
        picture: { kind: "icon", icon: "shield" },
      },
    ],
    small: [
      ["shield", "Auto-trust folders answers every agent that asks with a list, not only Claude Code"],
      ["bot", "A bot you made earlier gets this once you open Edit and save it"],
      ["terminal", "A session that an agent opens for you still leaves the question to you"],
    ],
  },
  {
    version: "0.3.35",
    stories: [
      {
        title: "Bots that work while this device is off", text: "Pick another device under Run by, and the bot lives there: its schedule, its Telegram chat and its history move with it. You still see it and talk to it here.", open: "bots",
        picture: { kind: "chat", with: { mascot: "basil", color: "#9ece6a", mood: "awake" }, lines: [
          { from: "me", text: "My laptop was off all night. Did the backup run?" }, { from: "them", text: "Yes, at 03:00 from the server. All 14 folders are saved." },
        ] },
      },
      {
        title: "Your devices update with the app", text: "When PzzaCode updates here, it brings your other devices to the same version. One that is off gets it when it is back. Open sessions keep running.",
        picture: { kind: "icon", icon: "update" },
      },
    ],
    small: [
      ["device", "A bot on a device that does not answer stays in the list, with a note that the device is offline"],
      ["clock", "A weekly job keeps its time zone when its bot moves to another device"],
      ["bot", "A Claude Code bot that lives on another device uses the browser of that device"],
      ["shield", "A device that needs its password for an update says so, and asks for it from its page in Settings"],
    ],
  },
  {
    version: "0.3.34",
    stories: [
      {
        title: "Bots keep their system prompt after an update", text: "When PzzaCode opens a bot's conversation again, the bot gets its system prompt back by itself, in the same terminal and the same conversation.", open: "bots",
        picture: { kind: "chat", with: { mascot: "mushroom", color: "#7aa2f7", mood: "awake" }, lines: [
          { from: "me", text: "Do you still know the rules?" }, { from: "them", text: "Yes. Fix the code, never the test, and never push. I go on where we were." },
        ] },
      },
    ],
    small: [
      ["clock", "A wake-up a Claude Code bot set for itself becomes one of its jobs when the bot moves to another device or starts a new conversation"],
      ["device", "The session a bot leaves behind on its last device closes by itself once it is quiet"],
      ["bot", "A bot no longer takes the answer to the same question in another conversation for its own"],
      ["bell", "A Codex bot whose conversation is open somewhere else says it needs you, instead of done"],
    ],
  },
  {
    version: "0.3.33",
    stories: [
      {
        title: "Bots answer in full, and right away", text: "What a bot sends you is now its agent's own answer, from the first line to the last, whichever agent it is. Short questions come back in seconds.", open: "bots",
        picture: { kind: "chat", with: { mascot: "slice", color: "#9ece6a", mood: "awake" }, lines: [
          { from: "me", text: "Did the build pass?" }, { from: "them", text: "Yes, both of them. The API took 12 s, the site 4 s. Nothing else is open." },
        ] },
      },
      {
        title: "A bot moves to another device with its things", text: "Pick the folders it takes along. New files go there before each job, and what it changed comes back after. Claude Code bots keep using your browser on this Mac.", open: "bots",
        picture: { kind: "crew", figures: [
          { mascot: "tomato", color: "#ff9e64", mood: "working", name: "Paperboy", note: "copying its files" }, { mascot: "basil", color: "#bb9af7", mood: "awake", name: "Gardener", note: "ready on the server" },
        ] },
      },
    ],
    small: [
      ["terminal", "Bots of agents that can reopen a conversation, such as Codex and OpenCode, go on with theirs after their session was closed"],
      ["bell", "A bot that stops at a start screen says it needs you, instead of done"],
      ["device", "A bot works on a device that has no terminal open yet"],
      ["text", "Finish notices of other agents say what they said, not how long it took"],
    ],
  },
  {
    version: "0.3.32",
    date: "2026-12-31",
    stories: [
      {
        title: "A Telegram bot that is itself from the start", text: "Connect a bot and Telegram already has its name filled in. Its picture follows, and a change Telegram puts off goes out later by itself.", open: "bots",
        picture: { kind: "chat", with: { mascot: "tomato", color: "#f7768e", mood: "awake" }, lines: [
          { from: "me", text: "Who is this?" }, { from: "them", text: "Paperboy. I have the morning news at 08:45, and I answer you here." },
        ] },
      },
    ],
    small: [
      ["terminal", "Open session is there for every bot: one that has not worked yet starts its agent and waits for you"],
      ["text", "One system prompt per bot. The one for all bots is gone; if you wrote one, each bot keeps it in its own"],
      ["bot", "The Telegram page says why a name or picture is not there yet, and when it goes out again"],
    ],
  },
  {
    version: "0.3.31",
    date: "2026-12-31",
    stories: [
      {
        title: "Every bot has its own chat on Telegram", text: "Each one gets a Telegram bot with its own name and picture. Write to it directly; its news and questions come back there.", open: "bots",
        picture: { kind: "crew", figures: [
          { mascot: "slice", color: "#9ece6a", mood: "working", name: "Nightwatch", note: "is on it" }, { mascot: "tomato", color: "#ff9e64", mood: "waiting", name: "Paperboy", note: "needs you" }, { mascot: "basil", color: "#bb9af7", mood: "asleep", name: "Gardener", note: "is done" },
        ] },
      },
      {
        title: "Give your bots a system prompt", text: "Say once who a bot is and what it must never do. It keeps to that in every job.", open: "bots",
        picture: { kind: "chat", with: { mascot: "mushroom", color: "#7aa2f7", mood: "awake" }, lines: [
          { from: "me", text: "You look after this repository at night. Fix the code, never the test. Never push." }, { from: "them", text: "Fixed two failing tests in the code. The changes wait for you, not pushed." },
        ] },
      },
    ],
    small: [
      ["bot", "Open a bot's Telegram chat, or connect it, right from its page"],
      ["update", "A Telegram bot you connected before now belongs to the bot whose picture was chosen for it; connect the others once"],
      ["text", "What you told a bot under Always told is now its system prompt, with room for 8,000 characters"],
      ["terminal", "Claude Code, Codex, Pi, Qwen Code, Droid, CodeBuddy, Qoder and Grok get it as their real system prompt; other agents read it first in every conversation"],
      ["keyboard", "Slash commands you send a bot on Telegram reach its agent"],
      ["fix", "A bot is recognized when its instructions mention flags such as -p"],
      ["sparkle", "Agents connected to PzzaCode can set system prompts and connect each bot to Telegram"],
    ],
  },
  {
    version: "0.3.30", date: "2026-12-30",
    stories: [
      {
        title: "A whole year of your bots", text: "The calendar shows a day, a month or the year: what each bot did, what went wrong and what is planned.", open: "bots",
        picture: { kind: "image", file: "bots-year.png", alt: "Eight months of the bots' calendar, each day darker or lighter by how much was done" },
      },
      {
        title: "No two new bots look the same", text: "A new bot starts with a mascot and a color none of the others has. Change both as you like.", open: "bots",
        picture: { kind: "crew", figures: [
          { mascot: "pineapple", color: "#73daca", mood: "working" }, { mascot: "pepper", color: "#f7768e", mood: "awake" }, { mascot: "anchovy", color: "#7aa2f7", mood: "asleep" }, { mascot: "flame", color: "#ff9e64", mood: "working" },
        ] },
      },
      {
        title: "Telegram messages you can read", text: "A question comes whole, with its command set apart, and says what you answered. A finished job brings the full reply.",
        picture: { kind: "chat", with: { mascot: "chef", color: "#9ece6a", mood: "waiting" }, lines: [
          { from: "them", text: "May I push the finished drafts?", keys: ["Yes", "No"] }, { from: "me", text: "Yes" }, { from: "them", text: "Pushed. Three drafts are ready to read." },
        ] },
      },
    ],
    small: [
      ["fix", "Give a bot or a new session a long instruction: it no longer waits forever as Working"],
      ["terminal", "A bot whose agent still asks something waits for you instead of typing over the question"],
      ["text", "Long lists of jobs and past work start short and open further as you go"],
      ["bell", "Long notification titles stay on one line in the panel; Settings shows them whole"],
      ["bot", "OpenCode 2 starts in Ask and Plan as well"],
      ["sparkle", "Agents connected to PzzaCode can look up what your bots did"],
    ],
  },
  {
    version: "0.3.29", date: "2026-12-30",
    stories: [],
    small: [
      ["sparkle", "See what is new in pictures when PzzaCode opens after an update"],
      ["clock", "Read about every version since the first one in Settings, under About, and search all of them"],
    ],
  },
  {
    version: "0.3.28", date: "2026-12-30",
    stories: [
      {
        title: "Bots work while you are away", text: "Give an agent a job for now or for every night at two. It keeps going while PzzaCode is closed.", open: "bots",
        picture: { kind: "crew", figures: [
          { mascot: "mushroom", mood: "asleep", name: "Nightwatch", note: "Every day at 02:00" },
          { mascot: "chef", color: "#ffc0ae", mood: "working", name: "Paperboy", note: "Working" },
          { mascot: "anchovy", color: "#7aa2f7", mood: "asleep", name: "Second Eyes", note: "Every 2 hours" },
          { mascot: "basil", color: "#45b98a", mood: "asleep", name: "Gardener", note: "Mondays at 10:00" },
        ] },
      },
      {
        title: "Every bot has a face", text: "Pick a mascot and a color. It moves while it works and snores when it is done.", open: "bots",
        picture: { kind: "crew", figures: [
          { mascot: "slice", color: "#f7768e" }, { mascot: "tomato", color: "#b7c9f2", mood: "working" }, { mascot: "mushroom", color: "#f7c4ec" }, { mascot: "basil", color: "#e0af68", mood: "asleep" },
          { mascot: "pepper" }, { mascot: "cheese", color: "#f08fd0", mood: "working" }, { mascot: "onion", color: "#9ece6a" }, { mascot: "anchovy", color: "#ff9e64", mood: "asleep" },
          { mascot: "pineapple", color: "#ffc0ae" }, { mascot: "chef", color: "#7aa2f7", mood: "working" }, { mascot: "flame", color: "#2ac3de" },
        ] },
      },
      {
        title: "Talk to your bots on Telegram", text: "They tell you when they are done, ask before they go on and take new work from your phone.", open: "bots",
        picture: { kind: "chat", with: { mascot: "mushroom", mood: "waiting" }, lines: [
          { from: "me", text: "Run the tests and fix what fails" }, { from: "them", text: "May I run npm install?", keys: ["Yes", "No"] }, { from: "me", text: "Yes" }, { from: "them", text: "Done. All tests pass again." },
        ] },
      },
      {
        title: "Your agents can run bots too", text: "Tell any agent connected to PzzaCode what you want done and when. It sets up the bot.",
        picture: { kind: "terminal", beside: { mascot: "chef", color: "#ffc0ae" }, lines: [
          { type: "ask", text: "Every weekday at nine, have a bot sum up what changed" }, { type: "call", text: "create_bot", note: "Paperboy, read only" }, { type: "call", text: "ask_bot", note: "Mon to Fri, 09:00" }, { type: "say", text: "Paperboy starts tomorrow at nine." },
        ] },
      },
      {
        title: "Tasks have their own window", text: "Your tasks on the left, and what each agent changed on the right.", open: "tasks",
        picture: { kind: "changes", agents: [{ id: "claude", added: 62, removed: 18 }, { id: "codex", added: 44, removed: 30 }, { id: "gemini", added: 27, removed: 9 }] },
      },
    ],
    small: [
      ["palette", "Softer workspace colors, and no two look alike"],
      ["clock", "A calendar and time zones for work that comes later"],
      ["text", "Prompts for tasks and bots take several lines"],
      ["fix", "Claude Code's mark keeps its legs on while it walks"],
    ],
  },
  ...HISTORY,
];
