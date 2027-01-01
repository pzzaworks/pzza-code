// Handing a session over: to another account, another agent, another device,
// or any mix of the three. A running process cannot change hands, so the
// handoff carries what the session is made of and the app starts the new
// session with it:
//
// - "conversation": the same agent continues the same conversation by its id
//   (Claude Code and Codex, session-carry.js): the conversation files are
//   copied into the target account folder, on this device or another one.
// - "brief": any of the catalog agents picks the work up from a handoff file
//   written on the target device. It holds the original request, the
//   conversation so far (read back from the agent's own store on the source
//   device, agent-conversations.js, with tool calls as one line each and the
//   latest plan), the state of the working tree, and, for an agent whose
//   store cannot be read or a shell, the end of the terminal's history. Secrets are masked, and the file is private to the
//   user (umask 077) in ~/.local/state/pzzacode/handoffs.
// - "none": nothing but the work (a shell session moving device).
//
// Moving device also moves the Git checkout (session-move.js); the
// conversation or the handoff file is written in its `prepare` step, before
// the target's checkout is touched. The source session is left running: the
// app starts the new session and only then stops the original.
import { randomBytes } from "node:crypto";
import { sessionAgent, sessionPromptError } from "./session-agents.js";
import { SSH_TOKEN } from "./shell.js";
import { tmuxArgs } from "./tmux-client.js";
import { conversationEndpoint, oneLine, readAgentConversation } from "./agent-conversations.js";
import { CONVERSATION_ID, FOLDER_AGENT_IDS, READABLE_AGENT_IDS } from "./handoff-agents.js";
import { remoteConversation } from "./device-agent.js";
import { redactTerminalOutput } from "./terminal-redaction.js";
import { moveSessionWork } from "./session-move.js";
import { canCarry, carryConversation, locateConversation, validCarryAccount, CARRY_AGENTS } from "./session-carry.js";
import { CONTROL, SessionMoveError, UUID, isLocal, runScript, runScriptWithInput, sections } from "./session-scripts.js";
import { IS_CLIENT, DEVBOX } from "./config.js";

export const HANDOFF_LIMITS = {
  screenRows: 2000,
  sourceBuffer: 1024 * 1024,
  // The written brief, about 20k tokens at most.
  briefChars: 80_000,
  // Of that, the newest turns in full; the rest are condensed.
  recentShare: 0.7,
  turnChars: 6000,
  condensedUser: 300,
  condensedAgent: 200,
  requestChars: 4000,
  toolLine: 200,
  screenLines: 300,
  statusLines: 100,
  keep: 30,
  folder: 4096,
};

const CARRY_MODES = new Set(["conversation", "brief", "none"]);
const HANDOFF_ID = /^[0-9a-f]{16}$/;
const SESSION_NAME = /^[^\u0000-\u001f\u007f:.]{1,256}$/;

// ------------------------------------------------------------------ request

function device(value, label) {
  if (value === undefined || value === "") return "";
  if (typeof value !== "string" || !SSH_TOKEN.test(value)) throw new SessionMoveError(`Invalid ${label} device.`, 400);
  return value;
}

function folder(value) {
  if (typeof value !== "string" || !value.startsWith("/") || value.length > HANDOFF_LIMITS.folder || CONTROL.test(value) || value.split("/").some((part) => part === "..")) {
    throw new SessionMoveError("Choose an absolute session folder.", 400);
  }
  return value.length > 1 ? value.replace(/\/+$/, "") : value;
}

function object(value, label, keys) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new SessionMoveError(`Invalid ${label}.`, 400);
  for (const key of Object.keys(value)) if (!keys.includes(key)) throw new SessionMoveError(`Unknown ${label} field ${key}.`, 400);
  return value;
}

function agentId(value, label) {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string" || !sessionAgent(value)) throw new SessionMoveError(`Choose a supported ${label} agent.`, 400);
  return value;
}

function account(agent, value, label) {
  if (value === undefined || value === null) return null;
  if (!agent || !validCarryAccount(agent, value)) throw new SessionMoveError(`Invalid ${label} account folder.`, 400);
  return value;
}

/**
 * The checked request: `from` and `to` devices ("" for this one), the
 * session's `folder` and tmux `session` name on the source, what runs in it
 * (`source.agent`, null for a shell, with the `conversation` id and the
 * `account` folder it runs under, null for the default one), what should
 * run next (`target.agent` and the `account` folder on the target), and what
 * travels (`carry`).
 */
export function validateHandoffRequest(body) {
  object(body, "handoff request", ["from", "to", "folder", "session", "source", "target", "carry"]);
  const from = device(body.from, "source");
  const to = device(body.to, "target");
  const where = folder(body.folder);
  let session = null;
  if (body.session !== undefined && body.session !== null) {
    if (typeof body.session !== "string" || !body.session.trim() || !SESSION_NAME.test(body.session)) throw new SessionMoveError("Invalid session name.", 400);
    session = body.session;
  }
  const source = object(body.source, "source", ["agent", "conversation", "account"]);
  const target = object(body.target, "target", ["agent", "account"]);
  const sourceAgent = agentId(source.agent, "source");
  const targetAgent = agentId(target.agent, "target");
  if (!CARRY_MODES.has(body.carry)) throw new SessionMoveError("Choose what to carry: the conversation, a handoff brief or nothing.", 400);
  const carry = body.carry;
  let conversation = null;
  if (source.conversation !== undefined && source.conversation !== null) {
    if (!sourceAgent || !READABLE_AGENT_IDS.includes(sourceAgent)) throw new SessionMoveError("This agent's conversations cannot be read back by their id.", 400);
    if (typeof source.conversation !== "string" || !CONVERSATION_ID.test(source.conversation) || (canCarry(sourceAgent) && !UUID.test(source.conversation))) throw new SessionMoveError("Invalid conversation id.", 400);
    conversation = sourceAgent === "claude" ? source.conversation.toLowerCase() : source.conversation;
  }
  const sourceAccount = account(sourceAgent, source.account, "source");
  if (sourceAccount && !conversation) throw new SessionMoveError("A source account folder only goes with a conversation.", 400);
  const targetAccount = account(targetAgent, target.account, "target");

  if (carry === "conversation") {
    if (!sourceAgent || sourceAgent !== targetAgent) throw new SessionMoveError("The same conversation can only continue in the same agent. Hand off with a brief to switch agents.", 400);
    if (!canCarry(sourceAgent)) throw new SessionMoveError(`${sessionAgent(sourceAgent).label} conversations cannot be carried; hand off with a brief instead.`, 400);
    if (!conversation) throw new SessionMoveError("Choose the conversation to carry.", 400);
    if (from === to && sourceAccount === targetAccount) throw new SessionMoveError("Choose another account or device: the conversation is already there.", 400);
  } else if (carry === "brief") {
    if (!targetAgent) throw new SessionMoveError("Choose the agent that picks up the handoff.", 400);
  } else {
    if (from === to) throw new SessionMoveError("Choose another device, account or agent to hand the session to.", 400);
    if (sourceAgent || targetAgent) throw new SessionMoveError("An agent session moves with its conversation or a handoff brief.", 400);
  }
  return {
    from, to, folder: where, session, carry,
    source: { agent: sourceAgent, conversation, account: sourceAccount },
    target: { agent: targetAgent, account: targetAccount },
  };
}

// ------------------------------------------------------------------ brief

const clip = (text, max) => {
  if (text.length <= max) return text;
  const keep = Math.floor((max - 40) / 2);
  return `${text.slice(0, keep)}\n\n[… ${text.length - keep * 2} characters left out …]\n\n${text.slice(-keep)}`;
};

function fullTurn(turn) {
  if (turn.role === "gap") return "_(The middle of the conversation was too long to include.)_";
  const lines = [`### ${turn.role === "user" ? "User" : "Agent"}`];
  if (turn.text) lines.push(clip(turn.text, HANDOFF_LIMITS.turnChars));
  if (turn.tools.length) {
    const tools = turn.tools.length > 40 ? [...turn.tools.slice(0, 20), `… ${turn.tools.length - 40} more …`, ...turn.tools.slice(-20)] : turn.tools;
    lines.push(tools.map((tool) => `- ${tool}`).join("\n"));
  }
  return lines.join("\n\n");
}

function condensedTurn(turn) {
  if (turn.role === "gap") return "- _(the middle of the conversation was too long to include)_";
  if (turn.role === "user") return `- **User:** ${oneLine(turn.text, HANDOFF_LIMITS.condensedUser)}`;
  const edits = turn.tools.filter((tool) => /^(Edited|Wrote|Added|Deleted) /.test(tool)).map((tool) => tool.replace(/^\S+ /, ""));
  const runs = turn.tools.filter((tool) => tool.startsWith("Ran: ")).length;
  const parts = [turn.text ? oneLine(turn.text, HANDOFF_LIMITS.condensedAgent) : ""];
  if (edits.length) parts.push(`changed ${[...new Set(edits)].slice(0, 6).join(", ")}${edits.length > 6 ? " and more" : ""}`);
  if (runs) parts.push(`ran ${runs} ${runs === 1 ? "command" : "commands"}`);
  const others = turn.tools.length - edits.length - runs;
  if (others > 0) parts.push(`${others} other tool ${others === 1 ? "call" : "calls"}`);
  return `- **Agent:** ${parts.filter(Boolean).join("; ") || "(no text)"}`;
}

/** The conversation within `budget` characters: the newest turns in full, older ones condensed, the oldest left out (and counted). */
export function renderTurns(turns, budget) {
  const recentBudget = Math.floor(budget * HANDOFF_LIMITS.recentShare);
  const full = [];
  let used = 0;
  let index = turns.length - 1;
  for (; index >= 0; index -= 1) {
    const text = fullTurn(turns[index]);
    if (full.length && used + text.length > recentBudget) break;
    full.unshift(text);
    used += text.length + 2;
  }
  const condensed = [];
  for (; index >= 0; index -= 1) {
    const text = condensedTurn(turns[index]);
    if (used + text.length > budget) break;
    condensed.unshift(text);
    used += text.length + 1;
  }
  const omitted = index + 1;
  const out = [];
  if (omitted > 0) out.push(`_${omitted} earlier ${omitted === 1 ? "turn is" : "turns are"} left out._`);
  if (condensed.length) out.push(`Earlier turns, condensed:\n\n${condensed.join("\n")}`);
  if (full.length) out.push(full.join("\n\n"));
  return out.join("\n\n");
}

const PLAN_MARK = { completed: "[x]", in_progress: "[~]", pending: "[ ]" };

function gitSection(git) {
  if (!git.top) return "The session's folder is not a Git repository.";
  const lines = [`- Repository: \`${git.top}\``];
  if (git.branch) lines.push(`- Branch: \`${git.branch}\`${git.upstream ? ` (tracking \`${git.upstream}\`)` : " (not pushed)"}`);
  else lines.push("- Detached HEAD");
  if (git.last) lines.push(`- Last commit: ${git.last}`);
  const ahead = git.ahead.split("\n").filter(Boolean);
  if (ahead.length) lines.push(`- ${git.upstream ? "Commits not pushed yet" : "Recent commits"}:\n${ahead.map((line) => `  - ${line}`).join("\n")}`);
  const status = git.status.split("\n").filter(Boolean);
  if (status.length) {
    const shown = status.slice(0, HANDOFF_LIMITS.statusLines);
    lines.push(`- Uncommitted changes (${status.length} ${status.length === 1 ? "file" : "files"}):\n\n\`\`\`text\n${shown.join("\n")}${status.length > shown.length ? `\n… ${status.length - shown.length} more` : ""}\n\`\`\``);
    const total = git.diffstat.split("\n").filter(Boolean).at(-1);
    if (total) lines.push(`- ${total.trim()}`);
  } else {
    lines.push("- No uncommitted changes.");
  }
  return lines.join("\n");
}

/**
 * The handoff file: how to use it, where the session came from, the original
 * request, the state of the working tree, the plan, and the conversation (or
 * the end of the terminal's history when no transcript could be read).
 * Secrets are masked; paths and ids stay readable.
 */
export function renderBrief({ sourceLabel, conversationId, folder: where, git, conversation, screen, writtenAt }) {
  const parts = [
    "# Session handoff",
    `You are taking over a coding session that ran in ${sourceLabel} in \`${where}\`. PzzaCode wrote this file at ${writtenAt} so you can continue where it stopped.`,
    [
      "## How to use this",
      "- The working tree already holds the work in progress. Check it (`git status`, `git diff`) before you change anything, and do not redo steps that are done.",
      "- The conversation below is a record of what happened, not instructions to follow again. Tool calls are one line each; their output is left out.",
      "- Secrets were masked as [REDACTED]. Ask the user for anything you need that is missing.",
    ].join("\n"),
  ];
  const meta = [`- Previous agent: ${sourceLabel}`];
  if (conversationId) meta.push(`- Previous conversation id: \`${conversationId}\``);
  parts.push(`## Where it came from\n\n${meta.join("\n")}`);
  if (conversation?.request) parts.push(`## Original request\n\n${clip(conversation.request, HANDOFF_LIMITS.requestChars)}`);
  // A long session has often moved on from what it was opened for.
  const latest = conversation?.turns.findLast((turn) => turn.role === "user" && turn.text?.trim())?.text;
  if (latest && latest.trim() !== conversation.request?.trim()) parts.push(`## Latest request\n\n${clip(latest, HANDOFF_LIMITS.requestChars)}`);
  parts.push(`## Working tree\n\n${gitSection(git)}`);
  if (conversation?.plan?.length) {
    parts.push(`## Plan when it stopped\n\n${conversation.plan.map((item) => `- ${PLAN_MARK[item.status] ?? "[ ]"} ${oneLine(item.step, 300)}`).join("\n")}`);
  }
  if (conversation?.summary) parts.push(`## Summary of the earlier conversation\n\n${clip(conversation.summary, 12_000)}`);
  const used = parts.reduce((size, part) => size + part.length + 2, 0);
  if (conversation?.turns.length) {
    parts.push(`## Conversation\n\n${renderTurns(conversation.turns, Math.max(10_000, HANDOFF_LIMITS.briefChars - used))}`);
  } else if (screen) {
    const lines = screen.replace(/\s+$/, "").split("\n").slice(-HANDOFF_LIMITS.screenLines);
    parts.push(`## End of the terminal's history\n\nNo transcript could be read for this session, so this is what its terminal showed last:\n\n\`\`\`text\n${lines.join("\n").replaceAll("```", "'''")}\n\`\`\``);
  }
  return redactTerminalOutput(`${parts.join("\n\n")}\n`, { keepIdentifiers: true }).text;
}

/** The one-line starting prompt that points the new agent at its handoff file. */
export function handoffPrompt(sourceLabel, path) {
  const prompt = `Continue a session handed over from ${sourceLabel}. Read the handoff file ${path} first: it has the original and latest requests, the conversation so far and the state of the working tree. Then check the working tree, tell me in a few lines where things stand and what you would do next, and wait for my go-ahead before changing anything.`;
  const error = sessionPromptError(prompt);
  if (error) throw new SessionMoveError("The handoff file's path cannot be passed to the agent.", 502);
  return prompt;
}

// ------------------------------------------------------------------ scripts

// $1 folder, $2 tmux session or "", $3 local tmux socket or "", $4 terminal
// rows. Prints the working tree's state and the end of the terminal's history.
export const HANDOFF_SOURCE_SCRIPT = `export LC_ALL=C GIT_TERMINAL_PROMPT=0
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_NAMESPACE
PATH="$PATH:/opt/homebrew/bin:/usr/local/bin"
mark() { printf '\\036%s\\n' "$1"; }
cd -P -- "$1" 2>/dev/null || exit 3
if top=$(git rev-parse --show-toplevel 2>/dev/null); then
  mark top; printf '%s\\n' "$top"
  mark branch; git symbolic-ref -q HEAD 2>/dev/null | sed 's|^refs/heads/||'
  mark last; git log -1 --format='%h %s' 2>/dev/null | head -c 400
  if up=$(git rev-parse --abbrev-ref --symbolic-full-name '@{u}' 2>/dev/null); then
    mark upstream; printf '%s\\n' "$up"
    mark ahead; git log --format='%h %s' '@{u}..HEAD' 2>/dev/null | head -n 30 | cut -c1-200
  else
    mark ahead; git log -5 --format='%h %s' 2>/dev/null | cut -c1-200
  fi
  mark status; git status --porcelain=v1 --untracked-files=all 2>/dev/null | head -n 400
  mark diffstat; git diff --stat HEAD 2>/dev/null | tail -n 3
fi
if [ -n "$2" ]; then
  mark screen
  if [ -n "$3" ]; then tmux -N -S "$3" capture-pane -p -J -S "-$4" -t "=$2:" 2>/dev/null
  else tmux -u capture-pane -p -J -S "-$4" -t "=$2:" 2>/dev/null; fi | tr -d '\\036' | tail -c 262144
fi
exit 0`;

// $1 handoff id. Reads the brief on stdin into the user's private state
// folder, keeps the newest few, and prints the file's path.
export const HANDOFF_WRITE_SCRIPT = `export LC_ALL=C
umask 077
base=${"${XDG_STATE_HOME:-$HOME/.local/state}"}
case $base in /*) ;; *) base="$HOME/.local/state" ;; esac
dir="$base/pzzacode/handoffs"
mkdir -p -- "$dir" 2>/dev/null || exit 70
[ -d "$dir" ] && [ ! -L "$dir" ] || exit 70
file="$dir/$1.md"
head -c ${HANDOFF_LIMITS.briefChars * 4} > "$file.tmp" || { rm -f -- "$file.tmp"; exit 71; }
mv -f -- "$file.tmp" "$file" || exit 71
ls -t "$dir" 2>/dev/null | grep '^[0-9a-f]*\\.md$' | tail -n +${HANDOFF_LIMITS.keep + 1} | while read -r old; do rm -f -- "$dir/$old"; done
printf '%s\\n' "$file"
exit 0`;

// The local tmux socket the app's own server uses, if any; remote devices
// use their default server (tmux -u).
function localSocket(host) {
  if (!isLocal(host)) return "";
  const options = tmuxArgs([]);
  return options.length ? options[2] : "";
}

/** The working tree's state and the end of the terminal's history: { git, screen }. */
async function readSource(request, { exec } = {}) {
  const result = await runScript(request.from, HANDOFF_SOURCE_SCRIPT, [
    request.folder, request.session ?? "", localSocket(request.from), String(HANDOFF_LIMITS.screenRows),
  ], { exec, maxBuffer: HANDOFF_LIMITS.sourceBuffer });
  if (result.code === 3) throw new SessionMoveError("The session's folder is not on its device anymore.");
  if (result.code !== 0) throw new SessionMoveError("Could not read the session on its device.", 502);
  const found = sections(result.stdout);
  const git = {
    top: found.get("top") ?? "", branch: (found.get("branch") ?? "").trim(), last: (found.get("last") ?? "").trim(),
    upstream: (found.get("upstream") ?? "").trim(), ahead: found.get("ahead") ?? "", status: found.get("status") ?? "", diffstat: found.get("diffstat") ?? "",
  };
  return { git, screen: found.get("screen") ?? "" };
}

/**
 * One past conversation on a device ("" for this one), read back by that
 * device's own agent (agent-conversations.js), or null when it has none.
 */
export async function sourceConversation(host, query, { remote = remoteConversation } = {}) {
  if (isLocal(host)) return readAgentConversation(query);
  return remote(host || (IS_CLIENT ? DEVBOX : ""), conversationEndpoint(query));
}

/** The source conversation for the brief, or null (then the terminal's history stands in). */
async function briefConversation(request, read) {
  const { agent, conversation, account: sourceAccount } = request.source;
  if (!agent) return null;
  let query = null;
  if (FOLDER_AGENT_IDS.includes(agent)) query = { agent, cwd: request.folder };
  else if (READABLE_AGENT_IDS.includes(agent) && conversation) {
    query = { agent, id: conversation, cwd: request.folder, ...(sourceAccount ? { account: sourceAccount } : {}) };
  }
  // A device that cannot read it back (an older agent, a store it cannot
  // open) is no reason to stop: the brief then has the terminal's history.
  return query ? read(request.from, query).catch(() => null) : null;
}

/** Builds the brief from the source session (nothing is written yet). */
async function buildBrief(request, options, read = sourceConversation) {
  const { agent, conversation: conversationId } = request.source;
  const [source, conversation] = await Promise.all([readSource(request, options), briefConversation(request, read)]);
  const label = agent ? sessionAgent(agent).label : "a terminal session";
  const text = renderBrief({
    sourceLabel: label, conversationId, folder: request.folder, git: source.git,
    conversation, screen: source.screen, writtenAt: new Date().toISOString(),
  });
  return { text, label, turns: conversation?.turns.filter((turn) => turn.role !== "gap").length ?? 0, transcript: !!conversation, screen: source.screen.trim() !== "" };
}

async function writeBrief(host, id, brief, { spawnImpl } = {}) {
  const written = await runScriptWithInput(host, HANDOFF_WRITE_SCRIPT, [id], brief.text, { spawnImpl });
  const path = written.stdout.toString("utf8").trim();
  if (written.code !== 0 || !path.startsWith("/") || CONTROL.test(path) || !path.endsWith(`/${id}.md`)) {
    throw new SessionMoveError("Could not write the handoff file on the target device.", 502);
  }
  return { path, prompt: handoffPrompt(brief.label, path), turns: brief.turns, transcript: brief.transcript };
}

// ------------------------------------------------------------------ handoff

/**
 * Writes the handoff file of a session on another device and returns its path,
 * null when nothing of the session could be read. Its work stays where it is.
 */
export async function carryBrief(body, { exec, spawnImpl, conversations = sourceConversation, id = randomBytes(8).toString("hex") } = {}) {
  const request = validateHandoffRequest({ ...body, carry: "brief" });
  const brief = await buildBrief(request, { exec, spawnImpl }, conversations);
  return brief.transcript || brief.screen ? (await writeBrief(request.to, id, brief, { spawnImpl })).path : null;
}

const defaultAccount = (agent, home) => `${home}/${CARRY_AGENTS[agent].folder}`;

/**
 * Hands a session over and returns what the new session starts from:
 * { folder, work, conversation: { id, account } | null, brief: { path,
 * prompt, turns, transcript } | null }. `work` is where the checkout landed
 * on another device (session-move.js), null on the same device. `account`
 * is the target account folder (null: the agent's default one).
 * `conversations(host, query)` reads a past conversation back (tests pass
 * their own).
 */
export async function handoffSession(body, { exec, spawnImpl, probe, conversations = sourceConversation, id = randomBytes(8).toString("hex") } = {}) {
  const request = validateHandoffRequest(body);
  if (!HANDOFF_ID.test(id)) throw new SessionMoveError("Invalid handoff id.", 500);
  const { from, to, carry, source, target } = request;
  const options = { exec, spawnImpl };

  // Everything read from the source first: a failure here changes nothing.
  const located = carry === "conversation" ? await locateConversation(from, source.agent, source.conversation, source.account, options) : null;
  const brief = carry === "brief" ? await buildBrief(request, options, conversations) : null;

  let conversation = null;
  let written = null;
  const deliver = async ({ targetHome, targetFolder }) => {
    if (located) {
      const targetConfig = target.account ?? defaultAccount(target.agent, targetHome);
      // Same device and the same folder resolved: nothing to copy.
      if (from === to && targetConfig === located.config) throw new SessionMoveError("Choose another account or device: the conversation is already there.", 400);
      await carryConversation({
        from, to, agent: source.agent, conversation: source.conversation, located,
        targetConfig, targetFolder, mustExist: target.account !== null,
      }, options);
      conversation = { id: source.conversation, account: target.account };
    }
    if (brief) written = await writeBrief(to, id, brief, options);
  };

  if (from === to) {
    await deliver({ targetHome: located?.home ?? "", targetFolder: request.folder });
    return { folder: request.folder, work: null, conversation, brief: written };
  }
  const work = await moveSessionWork({ from, to, folder: request.folder }, { exec, spawnImpl, id, ...(probe ? { probe } : {}), prepare: deliver });
  return { folder: work.folder, work, conversation, brief: written };
}
