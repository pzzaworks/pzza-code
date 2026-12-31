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
export type IconName = "bell" | "bot" | "clock" | "device" | "editor" | "fix" | "gauge" | "git" | "keyboard" | "layout" | "palette" | "power" | "shield" | "sparkle" | "terminal" | "text" | "update";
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

export interface Story { picture: Picture; title: string; text: string; open?: "bots" | "tasks" }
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
    version: "0.3.30",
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
    version: "0.3.29",
    stories: [],
    small: [
      ["sparkle", "See what is new in pictures when PzzaCode opens after an update"],
      ["clock", "Read about every version since the first one in Settings, under About, and search all of them"],
    ],
  },
  {
    version: "0.3.28",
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
