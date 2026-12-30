import type { BotMascot } from "../../server/lib/bot-mascots.js";
import type { SessionAgentId } from "../../server/lib/session-agents.js";
import type { BotDraft } from "./botStore";

// Bots to start from. Each only fills in the form and its first job; nothing is
// scheduled until the user says so. Every job reads as a clear order with an
// end, since nobody is there to answer a question at two in the morning.

export interface BotRecipe extends BotDraft { name: string; mascot: BotMascot; blurb: string; agent: SessionAgentId }

export const BOT_RECIPES: readonly BotRecipe[] = [
  {
    name: "Nightwatch", mascot: "mushroom", agent: "claude", blurb: "Runs the tests at two in the morning and fixes what broke.", memory: "fresh",
    brief: "Never commit or push. Leave changes uncommitted for me to review. End with a summary of at most five lines.",
    prompt: "Run the full test suite. If something fails, find the cause and fix the code, not the test. Run the suite again to prove it.",
    when: { kind: "weekly", time: "02:00", days: [0, 1, 2, 3, 4, 5, 6] },
  },
  {
    name: "Paperboy", mascot: "chef", agent: "codex", blurb: "Has yesterday's changes summed up before you sit down.", memory: "fresh",
    brief: "Only read; change nothing. Keep it under ten lines.",
    prompt: "Sum up what changed in this repository since yesterday: commits, open branches and anything left half done. Say what I should look at first.",
    when: { kind: "weekly", time: "08:45", days: [1, 2, 3, 4, 5] },
  },
  {
    name: "Gardener", mascot: "basil", agent: "gemini", blurb: "Walks the dependencies and dead code every Monday.", memory: "keep",
    brief: "Only read; change nothing. Do not repeat what you already told me unless it got worse.",
    prompt: "Look for outdated or vulnerable dependencies and code nothing uses any more. List what is worth doing, most useful first.",
    when: { kind: "weekly", time: "10:00", days: [1] },
  },
  {
    name: "Second Eyes", mascot: "anchovy", agent: "opencode", blurb: "Rereads your uncommitted work every two hours.", memory: "keep",
    brief: "Only read; change nothing. Report real bugs with file and line, no style remarks.",
    prompt: "Review the uncommitted changes in this folder for bugs, missed edge cases and anything that breaks a caller. If there is nothing new since last time, say so in one line.",
    when: { kind: "every", minutes: 120 },
  },
];
