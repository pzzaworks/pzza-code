import type { SessionAgentId } from "../../server/lib/session-agents.js";
import type { Screen } from "./permissionPrompts";

// Folder trust prompts: the question a coding agent asks when it starts in a
// folder it has not been told to trust ("Trust this folder?"). They are read
// from the visible screen like approval prompts, but kept apart from them:
// only these may ever be answered automatically, never a tool or command
// approval. Detection goes by the dialog's structure and its two choices, not
// by its heading or warning, which agents reword between releases: the exact
// trust choice, one decline choice, the folder under the heading, the divider
// above it and the key hint as the last row must all be on screen, so the
// same words in ordinary output or scrollback never match. Only prompts
// verified against the agent's own CLI are listed.

export interface FolderTrustPrompt {
  agent: SessionAgentId;
  /** The folder the agent asks about, as shown. */
  folder: string;
  /** The choices as the agent shows them, top to bottom. */
  options: string[];
  /** Index of the highlighted choice. */
  selected: number;
  /** Index of the choice that trusts the folder. */
  trust: number;
  /** Identity of this prompt: the agent and the folder. */
  signature: string;
}

/** The keys that trust the folder of a prompt, and how to see they took. */
export interface FolderTrustAnswer {
  /** Arrow keys that highlight the trust choice; empty when it already is. */
  moves: string;
  /** Whether a screen shows this same prompt with its trust choice highlighted. */
  ready(screen: Screen): boolean;
  /** The key that confirms the highlighted choice. */
  confirm: string;
}

interface TrustSpec {
  agent: SessionAgentId;
  detect(screen: Screen): FolderTrustPrompt | null;
}

const ARROW_UP = "\x1b[A";
const ARROW_DOWN = "\x1b[B";
const ENTER = "\r";
const SOLID_DIVIDER = /^\s*─{8,}\s*$/u;
// How far above its choices the dialog's heading may be: its own text, the
// folder path and the warnings a folder's settings add.
const MAX_DIALOG_ROWS = 60;

function lastContentRow(rows: readonly string[]): number {
  let index = rows.length - 1;
  while (index >= 0 && !rows[index].trim()) index--;
  return index;
}

// Claude Code (verified on 2.1.358): under a full-width divider,
//
//   Trust this folder?
//
//   /path/to/folder
//
//   [This is your home folder, so Yes lasts for this session only.]
//   Files here can run code without asking. Learn more
//
//   ❯ No, exit
//     Yes, I trust this folder
//
//   enter to confirm · esc to cancel
//
// The decline choice comes first and is highlighted when the dialog opens;
// the arrows move the highlight and Enter takes it. A path too long for the
// pane wraps, each of its rows behind a "│". Keys sent the moment the dialog
// opens are ignored, so the highlight is checked before Enter goes out.
const CLAUDE_TRUST = "Yes, I trust this folder";
const CLAUDE_DECLINE = /^No, \S/u;
const CLAUDE_FOOTER = /^enter to confirm · esc to cancel$/iu;
const CLAUDE_OPTION = /^\s*(?:(❯)\s+)?(\S.*)$/u;
const WRAPPED_ROW = /^\s*(?:│ ?)?/u;

function readClaude(screen: Screen): FolderTrustPrompt | null {
  const rows = screen.rows.map(row => row.replace(/\s+$/u, ""));
  const footer = lastContentRow(rows);
  if (footer < 0 || !CLAUDE_FOOTER.test(rows[footer].trim())) return null;
  let end = footer - 1;
  while (end >= 0 && !rows[end].trim()) end--;
  // Exactly two choice rows right above the hint: one trusts, one declines.
  const choices: { label: string; marked: boolean }[] = [];
  let start = end;
  for (; start >= 0 && rows[start].trim(); start--) {
    const match = CLAUDE_OPTION.exec(rows[start]);
    if (!match || (match[2] !== CLAUDE_TRUST && !CLAUDE_DECLINE.test(match[2]))) return null;
    choices.unshift({ label: match[2], marked: !!match[1] });
  }
  if (choices.length !== 2 || choices.filter(choice => choice.marked).length !== 1) return null;
  const trust = choices.findIndex(choice => choice.label === CLAUDE_TRUST);
  if (trust < 0 || choices[1 - trust].label === CLAUDE_TRUST) return null;
  // The divider a bounded way above the choices, the heading right under it.
  let divider = -1;
  for (let index = start; index >= Math.max(0, start - MAX_DIALOG_ROWS); index--) {
    if (SOLID_DIVIDER.test(rows[index])) { divider = index; break; }
  }
  if (divider < 0 || !rows[divider + 1].trim()) return null;
  // The folder: the first rows under the heading, which a narrow pane wraps
  // mid-path, so they join without spaces.
  let from = divider + 2;
  while (from < start && !rows[from].trim()) from++;
  let to = from;
  while (to < start && rows[to].trim()) to++;
  const folder = rows.slice(from, to).map(row => row.replace(WRAPPED_ROW, "")).join("");
  if (from === divider + 2 || !folder.startsWith("/")) return null;
  return { agent: "claude", folder, options: choices.map(choice => choice.label), selected: choices.findIndex(choice => choice.marked), trust, signature: `claude\n${folder}` };
}

const claude: TrustSpec = { agent: "claude", detect: readClaude };

const SPECS: readonly TrustSpec[] = [claude];

/** The agents whose folder trust prompt can be answered from the app. */
export const FOLDER_TRUST_AGENTS: readonly SessionAgentId[] = SPECS.map(spec => spec.agent);

/**
 * The folder trust prompt on screen, if any. `agent`, the agent known to run
 * in the pane, is tried first.
 */
export function detectFolderTrustPrompt(screen: Screen, agent?: string): FolderTrustPrompt | null {
  const specs = agent ? [...SPECS.filter(spec => spec.agent === agent), ...SPECS.filter(spec => spec.agent !== agent)] : SPECS;
  for (const spec of specs) {
    const prompt = spec.detect(screen);
    if (prompt) return prompt;
  }
  return null;
}

/**
 * How to trust the folder of `prompt` as it is on screen now: move the
 * highlight to the trust choice, then confirm it once the screen shows it
 * there.
 */
export function folderTrustAnswer(prompt: FolderTrustPrompt): FolderTrustAnswer {
  const distance = prompt.trust - prompt.selected;
  return {
    moves: distance > 0 ? ARROW_DOWN.repeat(distance) : ARROW_UP.repeat(-distance),
    ready(screen) {
      const current = detectFolderTrustPrompt(screen, prompt.agent);
      return !!current && current.signature === prompt.signature && current.selected === current.trust;
    },
    confirm: ENTER,
  };
}
