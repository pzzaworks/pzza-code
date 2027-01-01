// One past agent conversation, read back as turns for a session handoff
// (session-handoff.js): what the user asked, what the agent answered, one
// line per tool call (what was edited, run, read or searched), the latest
// plan and the summary a compaction left. Read on the device that holds it,
// from the agent's own store (agent-sessions-sources.js says where):
//
// - Claude Code and Codex: their JSONL transcripts, read by readers of their
//   own (claudeConversation, codexConversation);
// - Gemini CLI, Qwen Code, Pi and Kimi Code: their JSONL logs, read by one
//   reader that knows the message shapes they share (genericConversation);
// - OpenCode, Kilo, goose and Crush: their SQLite databases, read-only;
// - Aider: the chat history it keeps in the repository (no id needed).
//
// Everything on disk is untrusted: every field is optional and checked, and
// the result is capped. Agents without a readable store have no reader; the
// handoff then works from the terminal's history.
import fs from "node:fs";
import path from "node:path";
import { AGENT_SESSION_SOURCES, MAX_DISCOVERY, crushProjects, userPrompt } from "./agent-sessions-sources.js";
import { usageAdapter } from "./agent-usage/index.js";
import { readDatabase } from "./agent-usage/sqlite.js";
import { isFile } from "./agent-usage/records.js";
import { CONVERSATION_ID, FOLDER_AGENT_IDS, READABLE_AGENT_IDS } from "./handoff-agents.js";

export const CONVERSATION_LIMITS = {
  // A transcript is read whole up to head + tail, else its start (the
  // original request) and its end (where the work stands).
  headBytes: 512 * 1024,
  tailBytes: 12 * 1024 * 1024,
  // Database rows read from the end of a conversation.
  rows: 4000,
  // What one answer may hold: the newest turns in full, older ones cut down,
  // so it stays well under what a device answer may be (2 MiB).
  turns: 600,
  fullChars: 900_000,
  turnChars: 6000,
  shortChars: 300,
  tools: 60,
  toolLine: 200,
  summaryChars: 12_000,
  replyChars: 12_000,
  wakeups: 50,
  planItems: 50,
  aiderBytes: 256 * 1024,
};


// ------------------------------------------------------------------ JSON

/** JSON objects of JSONL text; `partial` drops the first line (cut mid-record). */
export function parseJsonl(text, { partial = false } = {}) {
  const lines = text.split("\n");
  if (partial) lines.shift();
  const records = [];
  for (const line of lines) {
    if (!line.startsWith("{")) continue;
    try {
      const value = JSON.parse(line);
      if (value && typeof value === "object" && !Array.isArray(value)) records.push(value);
    } catch {
      /* a broken or cut line */
    }
  }
  return records;
}

const str = (value) => (typeof value === "string" ? value : "");

export const oneLine = (value, max) => {
  const line = str(value).replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
};

function parseJson(value) {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

const TEXT_PARTS = new Set(["text", "input_text", "output_text"]);

/**
 * The plain text of a message's content in the shapes agents write: a
 * string, { text }, or a list of parts ({ type: "text" | "input_text" |
 * "output_text", text }, { text }, or Crush's { type: "text", data: { text } }).
 */
export function textOf(content) {
  if (typeof content === "string") return content;
  if (content && typeof content === "object" && !Array.isArray(content)) return str(content.text);
  if (!Array.isArray(content)) return "";
  const parts = [];
  for (const part of content.slice(0, 200)) {
    if (typeof part === "string") parts.push(part);
    else if (part && typeof part === "object") {
      if (typeof part.text === "string" && (part.type === undefined || TEXT_PARTS.has(part.type))) parts.push(part.text);
      else if (part.type === "text" && typeof part.data?.text === "string") parts.push(part.data.text);
    }
  }
  return parts.join("\n").trim();
}

// ------------------------------------------------------------------ tools

const firstString = (input, keys) => {
  for (const key of keys) if (typeof input[key] === "string" && input[key]) return input[key];
  return "";
};

function commandText(value) {
  if (Array.isArray(value)) {
    // ["bash", "-lc", "npm test"] reads as the script itself.
    const words = value.filter((word) => typeof word === "string");
    const shell = words.length === 3 && /(^|\/)(ba|z|da)?sh$/.test(words[0]) && /^-l?c$/.test(words[1]);
    return shell ? words[2] : words.join(" ");
  }
  return str(value);
}

function patchFiles(patch) {
  const files = [];
  for (const match of str(patch).matchAll(/^\*\*\* (Add|Update|Delete) File: (.+)$/gm)) {
    files.push(`${match[1] === "Add" ? "Added" : match[1] === "Delete" ? "Deleted" : "Edited"} ${match[2].trim()}`);
  }
  return files;
}

const PATH_KEYS = ["file_path", "filePath", "path", "absolute_path", "notebook_path", "target_file", "filename", "file"];

/**
 * One line per tool call, the way a reader scans a log, from the tool's name
 * and input in any agent's naming (Edit, edit_file, replace, write_file,
 * apply_patch, Bash, shell, run_shell_command, exec_command, read_file...).
 */
export function toolLines(name, rawInput) {
  const tool = str(name);
  const parsed = parseJson(rawInput);
  const input = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  // A tool namespaced by its server or extension (goose's developer__shell,
  // mcp__github__create_issue) is matched by its last part.
  const key = tool.toLowerCase().replace(/^.*(?:[./]|__)/, "");
  const file = firstString(input, PATH_KEYS);
  if (key === "apply_patch" || key === "applypatch") {
    const files = patchFiles(input.input ?? input.patch ?? (typeof rawInput === "string" ? rawInput : ""));
    return files.length ? files : ["Applied a patch"];
  }
  if (key === "todowrite" || key === "update_plan" || key === "write_todos" || key === "todo_write") return [];
  if (/^(multi_?edit|edit|edit_file|str_replace|str_replace_editor|replace|search_replace|notebook_?edit|patch)$/.test(key)) return [`Edited ${file || "a file"}`];
  if (/^(write|write_file|create_file|create)$/.test(key)) return [`Wrote ${file || "a file"}`];
  if (/^(read|read_file|read_many_files|view|cat|open)$/.test(key)) return [`Read ${file || (Array.isArray(input.paths) ? oneLine(input.paths.filter((item) => typeof item === "string").join(", "), 120) : "") || "a file"}`];
  if (/^(bash|shell|sh|run_shell_command|exec_command|execute|exec|terminal|run_terminal_cmd|local_shell|shell_command|command)$/.test(key)) {
    return [`Ran: ${oneLine(commandText(input.command ?? input.cmd ?? input.commands), CONVERSATION_LIMITS.toolLine)}`];
  }
  if (/^(grep|search|search_file_content|rg|ripgrep|codebase_search|glob|find|ls|list|list_directory|list_dir)$/.test(key)) {
    const what = firstString(input, ["pattern", "query", "regex", "glob"]);
    return [`Searched${what ? ` for ${oneLine(what, 80)}` : ""}${file ? ` in ${file}` : ""}`];
  }
  if (/^(webfetch|web_fetch|fetch|fetch_url)$/.test(key)) return [`Fetched ${oneLine(firstString(input, ["url"]), 160)}`];
  if (/^(websearch|web_search|google_web_search)$/.test(key)) return [`Searched the web for ${oneLine(firstString(input, ["query"]), 120)}`];
  if (/^(task|agent|subagent|delegate|spawn_agent)$/.test(key)) return [`Delegated: ${oneLine(firstString(input, ["description", "prompt", "task"]), 160)}`];
  return tool ? [`Used ${oneLine(tool, 60)}`] : [];
}

/** A plan from a todo or plan tool's input: [{ step, status }], or null. */
export function planFrom(name, rawInput) {
  const key = str(name).toLowerCase().replace(/^.*(?:[./]|__)/, "");
  if (!["todowrite", "update_plan", "write_todos", "todo_write"].includes(key)) return null;
  const input = parseJson(rawInput);
  const list = Array.isArray(input?.todos) ? input.todos : Array.isArray(input?.plan) ? input.plan : null;
  if (!list) return null;
  return list.filter((item) => item && typeof item === "object")
    .map((item) => ({ step: str(item.content) || str(item.step) || str(item.description) || str(item.title), status: str(item.status) }))
    .filter((item) => item.step)
    .slice(0, CONVERSATION_LIMITS.planItems);
}

// ------------------------------------------------------------------ turns

function addTurn(turns, role, text = "", tools = []) {
  const last = turns.at(-1);
  if (last && last.role === role) {
    if (text) last.text = last.text ? `${last.text}\n\n${text}` : text;
    last.tools.push(...tools);
    return;
  }
  if (!text && !tools.length) return;
  turns.push({ role, text, tools: [...tools] });
}

/**
 * What the agent said last since the user's newest message: { id, text, done }.
 * Words before a tool call are no reply yet. `done` is only true when its
 * records say that the turn is over; many agents never write that down.
 */
function lastReply() {
  let reply = null;
  let count = 0;
  const said = (id, text, done = false) => {
    count += 1;
    const key = str(id) || (typeof id === "number" ? String(id) : `at:${count}`);
    // One message may be written in several records.
    reply = { id: key, text: reply?.id === key ? `${reply.text}\n\n${text}` : text, done };
  };
  return {
    said,
    working: () => { reply = null; },
    ended: () => { if (reply) reply.done = true; },
    get value() { return reply; },
  };
}
// The reasons agents give for a message that ends the turn, and for one that goes on with a tool.
const ENDS = /^(?:stop|end_?turn|finish(?:ed)?|completed?)$/i;
const GOES_ON = /^tool[-_]?(?:use|calls?)$/i;

/**
 * A Claude Code transcript as turns, the latest todo list and the summary a
 * compaction left. User turns the agent injected (commands, reminders) and
 * subagent records are left out; a failed tool call shows as one line.
 * `reply` here and below: see lastReply.
 */
export function claudeConversation(records) {
  const turns = [];
  let plan = null;
  let summary = null;
  const reply = lastReply();
  // The times it is to go on by itself: { id, cron, recurring, at, madeAt, prompt }.
  const wakeups = new Map();
  const asked = new Map();
  for (const record of records) {
    if (record.isSidechain === true) continue;
    const content = record.message?.content;
    if (record.type === "user") {
      const set = record.toolUseResult;
      if (Number.isSafeInteger(set?.nextFireAt) && str(set.id) && Array.isArray(content)) {
        const prompt = asked.get(content.find((part) => part?.type === "tool_result")?.tool_use_id);
        if (prompt) wakeups.set(set.id, { id: set.id, cron: str(set.humanSchedule), recurring: set.recurring === true, at: set.nextFireAt, madeAt: Date.parse(record.timestamp) || 0, ...prompt });
      }
      if (record.isCompactSummary === true) { summary = textOf(content) || summary; reply.working(); continue; }
      if (record.isMeta === true) continue;
      reply.working();
      if (Array.isArray(content)) {
        for (const part of content) {
          if (part?.type === "tool_result" && part.is_error === true) {
            addTurn(turns, "agent", "", [`Failed: ${oneLine(textOf(part.content), CONVERSATION_LIMITS.toolLine)}`]);
          }
        }
      }
      const text = userPrompt(textOf(Array.isArray(content) ? content.filter((part) => part?.type !== "tool_result") : content));
      if (text) addTurn(turns, "user", text);
    } else if (record.type === "assistant" && Array.isArray(content)) {
      const texts = [];
      const tools = [];
      for (const part of content) {
        if (part?.type === "text" && str(part.text).trim()) texts.push(part.text.trim());
        else if (part?.type === "tool_use") {
          plan = planFrom(part.name, part.input) ?? plan;
          tools.push(...toolLines(part.name, part.input));
          if (part.name === "CronCreate") asked.set(part.id, { cron: str(part.input?.cron), prompt: str(part.input?.prompt) });
          else if (part.name === "CronDelete") wakeups.delete(part.input?.id);
          // The next round of a loop; each round sets the one after it.
          else if (part.name === "ScheduleWakeup" && part.input?.stop === true) wakeups.delete("loop");
          else if (part.name === "ScheduleWakeup" && part.input?.delaySeconds > 0) {
            const madeAt = Date.parse(record.timestamp) || 0;
            wakeups.set("loop", { id: "loop", cron: "", recurring: false, at: madeAt + Math.round(part.input.delaySeconds * 1000), madeAt, prompt: str(part.input.prompt) });
          }
        }
      }
      const stop = str(record.message.stop_reason);
      if (GOES_ON.test(stop) || content.some((part) => part?.type === "tool_use")) reply.working();
      else if (texts.length) reply.said(record.message.id || record.uuid, texts.join("\n\n"), ENDS.test(stop));
      addTurn(turns, "agent", texts.join("\n\n"), tools);
    } else if (record.type === "summary" && typeof record.summary === "string" && !summary) {
      summary = record.summary;
    }
  }
  return { turns, plan, summary, reply: reply.value, wakeups: [...wakeups.values()] };
}

/**
 * A Codex rollout as turns, the latest plan and the summary a compaction
 * left. Its response items are read; the event copies of the same messages
 * only when a rollout has no response items (older versions).
 */
export function codexConversation(records) {
  const turns = [];
  const events = [];
  let plan = null;
  let summary = null;
  let items = 0;
  const reply = lastReply();
  for (const record of records) {
    const payload = record.payload;
    if (!payload || typeof payload !== "object") continue;
    if (record.type === "compacted") { summary = str(payload.message) || summary; continue; }
    if (record.type === "event_msg") {
      if (payload.type === "user_message") events.push(["user", userPrompt(payload.message)]);
      else if (payload.type === "agent_message") events.push(["agent", str(payload.message).trim()]);
      if (payload.type === "task_started" || payload.type === "turn_started") reply.working();
      else if (payload.type === "task_complete" || payload.type === "turn_complete") {
        if (!reply.value && str(payload.last_agent_message).trim()) reply.said(payload.turn_id, payload.last_agent_message.trim());
        reply.ended();
      }
      continue;
    }
    if (record.type !== "response_item") continue;
    items += 1;
    if (payload.type === "message") {
      const text = textOf(payload.content);
      if (payload.role === "user") {
        reply.working();
        addTurn(turns, "user", userPrompt(text));
      } else if (payload.role === "assistant") {
        // A note on what it does next, not its answer.
        if (payload.phase === "commentary") reply.working();
        else if (text) reply.said(payload.id || record.timestamp, text);
        addTurn(turns, "agent", text);
      }
      continue;
    }
    if (/_call$/.test(str(payload.type))) reply.working();
    if (payload.type === "function_call" || payload.type === "custom_tool_call") {
      const args = payload.arguments ?? payload.input;
      plan = planFrom(payload.name, args) ?? plan;
      addTurn(turns, "agent", "", toolLines(payload.name, args));
    } else if (payload.type === "local_shell_call") {
      addTurn(turns, "agent", "", [`Ran: ${oneLine(commandText(payload.action?.command), CONVERSATION_LIMITS.toolLine)}`]);
    }
  }
  if (!items) for (const [role, text] of events) if (text) addTurn(turns, role, text);
  return { turns, plan, summary, reply: reply.value };
}

const USER_ROLES = new Set(["user", "human"]);
const AGENT_ROLES = new Set(["assistant", "model", "gemini", "ai", "agent", "bot"]);

// The tool calls a message carries, in the shapes agents write them:
// Anthropic-style { type: "tool_use", name, input }, Pi's { type:
// "toolCall", name, arguments }, Gemini and Qwen parts { functionCall: {
// name, args } }, Gemini's message-level toolCalls [{ name, args }], Crush's
// { type: "tool_call", data: { name, input } } and goose's { type:
// "toolRequest", toolCall: { value: { name, arguments } } }.
function messageTools(message, parts) {
  const calls = [];
  for (const part of parts) {
    if (!part || typeof part !== "object") continue;
    if (part.type === "tool_use" || part.type === "toolCall" || part.type === "tool-call") calls.push([part.name ?? part.toolName, part.input ?? part.arguments ?? part.args]);
    else if (part.functionCall && typeof part.functionCall === "object") calls.push([part.functionCall.name, part.functionCall.args]);
    else if (part.type === "tool_call" && part.data && typeof part.data === "object") calls.push([part.data.name, part.data.input]);
    else if (part.type === "toolRequest") calls.push([part.toolCall?.value?.name, part.toolCall?.value?.arguments]);
  }
  if (Array.isArray(message.toolCalls)) for (const call of message.toolCalls.slice(0, 200)) if (call && typeof call === "object") calls.push([call.name, call.args ?? call.input]);
  return calls;
}

/**
 * Turns from a log of message records in the common shapes: the message is
 * the record or its `message`, its role is `role` (or the record's `type`),
 * and its content is `content`, `parts` or `text`. A record written again in
 * full under the same id (Gemini adds tool calls and tokens that way) counts
 * once, at its first place, with its last content. Tool results and
 * anything that is not a user or agent message are left out.
 */
export function genericConversation(records) {
  const order = [];
  const latest = new Map();
  records.forEach((record, index) => {
    const key = typeof record.id === "string" && record.id ? `id:${record.id}` : `at:${index}`;
    if (!latest.has(key)) order.push(key);
    latest.set(key, record);
  });
  const turns = [];
  let plan = null;
  let summary = null;
  const reply = lastReply();
  for (const key of order) {
    const record = latest.get(key);
    if (record.isSidechain === true) continue;
    if (["compaction", "compacted", "summary", "branch_summary"].includes(record.type)) {
      summary = str(record.summary) || str(record.message) || summary;
      continue;
    }
    const message = record.message && typeof record.message === "object" && !Array.isArray(record.message) ? record.message : record;
    const role = str(message.role || record.role || record.type).toLowerCase();
    const content = message.content ?? message.parts ?? message.text;
    const parts = Array.isArray(content) ? content : [];
    if (USER_ROLES.has(role)) {
      reply.working();
      const text = userPrompt(textOf(parts.length ? parts.filter((part) => !part?.functionResponse && part?.type !== "tool_result") : content));
      if (text) addTurn(turns, "user", text);
    } else if (AGENT_ROLES.has(role)) {
      const tools = [];
      for (const [name, input] of messageTools(message, parts)) {
        plan = planFrom(name, input) ?? plan;
        tools.push(...toolLines(name, input));
      }
      const text = textOf(content);
      const finish = parts.find((part) => part?.type === "finish" && part.data && typeof part.data === "object");
      const stop = str(message.stopReason) || str(message.stop_reason) || str(record.finishReason) || str(finish?.data.reason);
      if (tools.length || GOES_ON.test(stop)) reply.working();
      else if (text) reply.said(record.id || message.id || record.uuid || record.timestamp, text, ENDS.test(stop));
      addTurn(turns, "agent", text, tools);
    }
  }
  return { turns, plan, summary, reply: reply.value };
}

// ------------------------------------------------------------------ files

async function readRange(handle, start, length) {
  const buffer = Buffer.alloc(length);
  const { bytesRead } = await handle.read(buffer, 0, length, start);
  return buffer.subarray(0, bytesRead).toString("utf8");
}

/** A JSONL transcript read whole, or as its head and tail with a gap between. */
/** Lines that set or take back a wake-up: they count wherever they are, so a long transcript is gone through for them. */
const WAKEUP_LINE = /"nextFireAt"|"name":\s*"(?:CronCreate|CronDelete|ScheduleWakeup)"/;
async function longWakeups(handle) {
  const lines = [];
  for await (const line of handle.readLines({ start: 0, autoClose: false })) if (WAKEUP_LINE.test(line)) lines.push(line);
  return claudeConversation(parseJsonl(lines.join("\n"))).wakeups;
}

async function readTranscript(file, read) {
  let handle;
  try {
    const stat = await fs.promises.lstat(file);
    if (!stat.isFile()) return null;
    handle = await fs.promises.open(file, "r");
    const { headBytes, tailBytes } = CONVERSATION_LIMITS;
    if (stat.size <= headBytes + tailBytes) {
      const conversation = read(parseJsonl(await readRange(handle, 0, stat.size)));
      return { ...conversation, request: firstRequest(conversation.turns), gap: false };
    }
    const head = read(parseJsonl(await readRange(handle, 0, headBytes)));
    const tail = read(parseJsonl(await readRange(handle, stat.size - tailBytes, tailBytes), { partial: true }));
    return {
      turns: [...head.turns, { role: "gap", text: "", tools: [] }, ...tail.turns],
      plan: tail.plan ?? head.plan,
      summary: tail.summary ?? head.summary,
      request: firstRequest(head.turns),
      gap: true,
      reply: tail.reply ?? null,
      ...(read === claudeConversation ? { wakeups: await longWakeups(handle) } : {}),
    };
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
}

const firstRequest = (turns) => turns.find((turn) => turn.role === "user")?.text ?? "";

const SOURCES = new Map(AGENT_SESSION_SOURCES.map((source) => [source.agent, source]));

// The conversation's transcript among an agent's candidate files: `match`
// decides from the path (and may read the file's first line).
async function findTranscript(agent, match, { account, cwd } = {}) {
  const source = SOURCES.get(agent);
  if (!source?.files) return null;
  const roots = source.roots().filter((root) => !account || path.resolve(root.dir) === path.resolve(account));
  for (const root of roots) {
    const budget = { left: MAX_DISCOVERY };
    // The folder narrows where the layout allows; every folder otherwise.
    for (const scope of cwd ? [{ cwd, since: 0 }, { since: 0 }] : [{ since: 0 }]) {
      for (const candidate of await source.files(root, scope, budget)) {
        if (await match(candidate.file)) return candidate.file;
      }
    }
  }
  return null;
}

async function firstLine(file) {
  let handle;
  try {
    handle = await fs.promises.open(file, "r");
    const text = await readRange(handle, 0, 64 * 1024);
    return parseJsonl(text.split("\n")[0])[0] ?? null;
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
}

const FILE_READERS = {
  claude: { read: claudeConversation, match: (id) => (file) => path.basename(file) === `${id}.jsonl` },
  codex: { read: codexConversation, match: (id) => (file) => path.basename(file).endsWith(`-${id}.jsonl`) },
  qwen: { read: genericConversation, match: (id) => (file) => path.basename(file) === `${id}.jsonl` },
  pi: { read: genericConversation, match: (id) => (file) => path.basename(file).endsWith(`_${id}.jsonl`) || path.basename(file) === `${id}.jsonl` },
  // Gemini names a chat file after the time and the start of its session id;
  // the header line says which session it is.
  gemini: {
    read: genericConversation,
    match: (id) => async (file) => path.basename(file).includes(id.slice(0, 8)) && (await firstLine(file))?.sessionId === id,
  },
};

/** Reads the records of an agent that keeps them as JSONL, as turns; undefined for any other. */
export const recordReader = (agent) => (agent === "kimi" ? genericConversation : FILE_READERS[agent]?.read);

// Kimi Code keeps the main agent's log next to the session's state.json.
async function kimiTranscript(id, cwd) {
  const state = await findTranscript("kimi", (file) => path.basename(path.dirname(file)) === id, { cwd });
  if (!state) return null;
  const wire = path.join(path.dirname(state), "agents", "main", "wire.jsonl");
  return isFile(wire) ? wire : null;
}

// ------------------------------------------------------------------ databases

function databaseFile(agent) {
  return usageAdapter(agent)?.roots().find((root) => typeof root.file === "string")?.file ?? null;
}

// OpenCode 2 (session_message + session_part) or OpenCode 1 and Kilo
// (message + part), the newest rows of one session, oldest first.
export function opencodeRows(db, columns, id) {
  const limit = CONVERSATION_LIMITS.rows;
  if (columns("session_message").has("session_id") && columns("session_part").has("message_id")) {
    const messages = db.prepare('SELECT "id", "type", "data" FROM "session_message" WHERE "session_id" = ? ORDER BY "seq" DESC LIMIT ?').all(id, limit).reverse();
    const parts = db.prepare('SELECT "message_id" AS message, "type", "data" FROM "session_part" WHERE "session_id" = ? ORDER BY "message_id", "ordinal"').all(id);
    return { messages: messages.map((row) => ({ id: row.id, role: str(row.type), data: parseJson(row.data) })), parts, v2: true };
  }
  if (columns("message").has("session_id") && columns("part").has("message_id")) {
    const order = columns("message").has("time_created") ? '"time_created"' : '"id"';
    const messages = db.prepare(`SELECT "id", "data" FROM "message" WHERE "session_id" = ? ORDER BY ${order} DESC LIMIT ?`).all(id, limit).reverse();
    const partOrder = columns("part").has("time_created") ? '"time_created"' : '"id"';
    const parts = db.prepare(`SELECT "message_id" AS message, "data" FROM "part" WHERE "session_id" = ? ORDER BY ${partOrder}`).all(id);
    return { messages: messages.map((row) => { const data = parseJson(row.data); return { id: row.id, role: str(data?.role), data }; }), parts, v2: false };
  }
  return null;
}

/** An OpenCode-family session as turns: user text, agent text and tool parts. */
export function opencodeConversation({ messages, parts }) {
  const byMessage = new Map();
  for (const part of parts) {
    const data = parseJson(part.data);
    if (!data || typeof data !== "object") continue;
    if (!byMessage.has(part.message)) byMessage.set(part.message, []);
    byMessage.get(part.message).push({ type: str(part.type) || str(data.type), data });
  }
  const turns = [];
  let plan = null;
  const reply = lastReply();
  for (const message of messages) {
    const own = byMessage.get(message.id) ?? [];
    const texts = own.filter((part) => part.type === "text" && part.data.synthetic !== true).map((part) => str(part.data.text).trim()).filter(Boolean);
    if (message.role === "idle") reply.ended();
    if (message.role === "user") {
      reply.working();
      const text = userPrompt(str(message.data?.text) || texts.join("\n"));
      if (text) addTurn(turns, "user", text);
    } else if (message.role === "assistant") {
      const tools = [];
      for (const part of own.filter((item) => item.type === "tool")) {
        const name = str(part.data.name) || str(part.data.tool);
        const input = part.data.state?.input;
        plan = planFrom(name, input) ?? plan;
        tools.push(...toolLines(name, input));
      }
      const finish = str(message.data?.finish);
      if (tools.length || GOES_ON.test(finish)) reply.working();
      else if (texts.length) reply.said(message.id, texts.join("\n\n"), ENDS.test(finish));
      addTurn(turns, "agent", texts.join("\n\n"), tools);
    }
  }
  return { turns, plan, summary: null, reply: reply.value };
}

// goose: `messages` rows (session_id, role, content_json); Crush: `messages`
// rows (session_id, role, parts). Both hold a list of content parts.
function messageTable(db, columns, id, contentColumn) {
  const cols = columns("messages");
  if (!cols.has("session_id") || !cols.has("role") || !cols.has(contentColumn)) return null;
  const order = cols.has("created_at") ? '"created_at"' : cols.has("created_timestamp") ? '"created_timestamp"' : '"id"';
  return db.prepare(`SELECT ${cols.has("id") ? '"id"' : "NULL"} AS id, "role", "${contentColumn}" AS content FROM "messages" WHERE "session_id" = ? ORDER BY ${order} DESC LIMIT ?`)
    .all(id, CONVERSATION_LIMITS.rows).reverse()
    .map((row) => ({ id: row.id === null ? "" : String(row.id), role: str(row.role), content: parseJson(row.content) }));
}

async function databaseConversation(agent, id) {
  if (agent === "opencode" || agent === "kilo") {
    const file = databaseFile(agent);
    const rows = file ? await readDatabase(file, (db, columns) => opencodeRows(db, columns, id)) : null;
    return rows ? opencodeConversation(rows) : null;
  }
  if (agent === "goose") {
    const file = databaseFile("goose");
    const rows = file ? await readDatabase(file, (db, columns) => messageTable(db, columns, id, "content_json")) : null;
    return rows ? genericConversation(rows) : null;
  }
  if (agent === "crush") {
    const root = usageAdapter("crush")?.roots()[0];
    for (const project of root ? crushProjects(root.dir) : []) {
      if (!isFile(project.file)) continue;
      const rows = await readDatabase(project.file, (db, columns) => messageTable(db, columns, id, "parts"));
      if (rows?.length) return genericConversation(rows);
    }
  }
  return null;
}

// ------------------------------------------------------------------ aider

/**
 * Aider's chat history (`.aider.chat.history.md` in the repository): user
 * lines start with "#### ", tool output is quoted with "> ", everything else
 * is the model's answer. Only its end is read.
 */
export function aiderConversation(text) {
  const turns = [];
  let role = null;
  let lines = [];
  const reply = lastReply();
  const flush = () => {
    const said = lines.join("\n").trim();
    if (role === "user") reply.working();
    // Every turn starts anew here, so its place tells it from an equal one.
    else if (role && said) reply.said(`turn:${turns.length}`, said);
    if (role) addTurn(turns, role, said);
    lines = [];
  };
  for (const line of text.split("\n")) {
    if (line.startsWith("# aider chat started at")) { flush(); role = null; continue; }
    if (line.startsWith("#### ")) {
      if (role !== "user") { flush(); role = "user"; }
      lines.push(line.slice(5));
    } else if (line.startsWith(">")) {
      continue;
    } else {
      if (role === "user" && line.trim()) { flush(); role = "agent"; }
      if (role) lines.push(line);
    }
  }
  flush();
  return { turns, plan: null, summary: null, reply: reply.value };
}

async function aiderHistory(cwd) {
  let dir = path.resolve(cwd);
  for (let depth = 0; depth < 32; depth += 1) {
    const file = path.join(dir, ".aider.chat.history.md");
    if (isFile(file)) {
      let handle;
      try {
        handle = await fs.promises.open(file, "r");
        const { size } = await handle.stat();
        const start = Math.max(0, size - CONVERSATION_LIMITS.aiderBytes);
        let text = await readRange(handle, start, size - start);
        if (start > 0) text = text.slice(text.indexOf("\n") + 1);
        return aiderConversation(text);
      } catch {
        return null;
      } finally {
        await handle?.close().catch(() => {});
      }
    }
    if (isFile(path.join(dir, ".git")) || fs.existsSync(path.join(dir, ".git"))) return null;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
  return null;
}

// ------------------------------------------------------------------ cap

const clipText = (text, max) => (text.length <= max ? text : `${text.slice(0, Math.floor(max / 2))}\n\n[…]\n\n${text.slice(-Math.floor(max / 2))}`);

function capTools(tools) {
  const lines = tools.filter((tool) => typeof tool === "string" && tool).map((tool) => oneLine(tool, CONVERSATION_LIMITS.toolLine));
  const { tools: max } = CONVERSATION_LIMITS;
  return lines.length > max ? [...lines.slice(0, max / 3), `… ${lines.length - max} more tool calls …`, ...lines.slice(-(max * 2) / 3)] : lines;
}

/**
 * The answer's shape and size: { turns, plan, summary, request, gap, reply },
 * the newest turns in full up to fullChars, older ones cut to a line or two.
 */
export function capConversation(conversation) {
  const all = conversation.turns.slice(-CONVERSATION_LIMITS.turns);
  let used = 0;
  const turns = [];
  for (let index = all.length - 1; index >= 0; index -= 1) {
    const turn = all[index];
    const full = used < CONVERSATION_LIMITS.fullChars;
    const text = clipText(str(turn.text), full ? CONVERSATION_LIMITS.turnChars : CONVERSATION_LIMITS.shortChars);
    used += text.length;
    turns.unshift({ role: turn.role === "user" || turn.role === "gap" ? turn.role : "agent", text, tools: capTools(turn.tools ?? []) });
  }
  return {
    turns,
    plan: Array.isArray(conversation.plan) ? conversation.plan.slice(0, CONVERSATION_LIMITS.planItems).map((item) => ({ step: oneLine(item.step, 300), status: oneLine(item.status, 20) })) : null,
    summary: conversation.summary ? clipText(str(conversation.summary), CONVERSATION_LIMITS.summaryChars) : null,
    request: clipText(str(conversation.request) || firstRequest(turns), CONVERSATION_LIMITS.turnChars),
    gap: conversation.gap === true || all.length < conversation.turns.length,
    reply: str(conversation.reply?.text) ? { id: oneLine(conversation.reply.id, 128), text: clipText(conversation.reply.text, CONVERSATION_LIMITS.replyChars), done: conversation.reply.done === true } : null,
    ...(Array.isArray(conversation.wakeups) ? { wakeups: conversation.wakeups.slice(-CONVERSATION_LIMITS.wakeups) } : {}),
  };
}

// ------------------------------------------------------------------ read

/**
 * The checked query of GET /agent-sessions/conversation: `agent`, the
 * conversation `id` (not for Aider), and optionally the session's `cwd` (it
 * narrows the search, and Aider needs it) and the `account` folder of a
 * Claude Code or Codex conversation.
 */
export function parseConversationQuery(params) {
  const agent = params.get("agent") ?? "";
  if (!READABLE_AGENT_IDS.includes(agent) && !FOLDER_AGENT_IDS.includes(agent)) throw new Error("This agent's conversations cannot be read back.");
  const id = params.get("id");
  const cwd = params.get("cwd");
  const account = params.get("account");
  const absolute = (value) => typeof value === "string" && value.startsWith("/") && value.length <= 4096 && !/[\u0000-\u001f\u007f]/.test(value) && !value.split("/").includes("..");
  if (READABLE_AGENT_IDS.includes(agent) && (typeof id !== "string" || !CONVERSATION_ID.test(id))) throw new Error("Choose a valid conversation id.");
  if (FOLDER_AGENT_IDS.includes(agent) && !absolute(cwd)) throw new Error("Choose the session's folder.");
  if (cwd !== null && !absolute(cwd)) throw new Error("Choose an absolute folder.");
  if (account !== null && (!["claude", "codex"].includes(agent) || !absolute(account))) throw new Error("Invalid account folder.");
  return { agent, ...(READABLE_AGENT_IDS.includes(agent) ? { id } : {}), ...(cwd ? { cwd } : {}), ...(account ? { account } : {}) };
}

/** The canonical endpoint for a checked query (what another device is asked). */
export function conversationEndpoint(query) {
  const params = new URLSearchParams({ agent: query.agent });
  if (query.id) params.set("id", query.id);
  if (query.cwd) params.set("cwd", query.cwd);
  if (query.account) params.set("account", query.account);
  return `/agent-sessions/conversation?${params}`;
}

/** Whether `endpoint` is exactly the canonical form of a valid conversation query. */
export function validConversationEndpoint(endpoint) {
  if (typeof endpoint !== "string" || endpoint.length > 8192 || !endpoint.startsWith("/agent-sessions/conversation?")) return false;
  try {
    return conversationEndpoint(parseConversationQuery(new URLSearchParams(endpoint.slice(endpoint.indexOf("?") + 1)))) === endpoint;
  } catch {
    return false;
  }
}

/**
 * One conversation on this device, capped (capConversation), or null when
 * it is not found or cannot be read.
 */
export async function readAgentConversation({ agent, id, cwd, account }) {
  let conversation = null;
  if (FILE_READERS[agent]) {
    const reader = FILE_READERS[agent];
    const file = await findTranscript(agent, reader.match(id), { account, cwd });
    conversation = file ? await readTranscript(file, reader.read) : null;
  } else if (agent === "kimi") {
    const file = await kimiTranscript(id, cwd);
    conversation = file ? await readTranscript(file, genericConversation) : null;
  } else if (agent === "aider") {
    conversation = await aiderHistory(cwd);
  } else {
    conversation = await databaseConversation(agent, id);
  }
  if (!conversation || !conversation.turns.some((turn) => turn.role !== "gap")) return null;
  return capConversation({ request: "", gap: false, ...conversation });
}

/** Checks a device's answer before it is used: the same shape, within the caps. */
export function checkedConversation(value) {
  if (value === null) return null;
  if (!value || typeof value !== "object" || !Array.isArray(value.turns)) throw new Error("Invalid conversation");
  return capConversation({
    turns: value.turns.filter((turn) => turn && typeof turn === "object" && ["user", "agent", "gap"].includes(turn.role))
      .map((turn) => ({ role: turn.role, text: str(turn.text), tools: Array.isArray(turn.tools) ? turn.tools : [] })),
    plan: Array.isArray(value.plan) ? value.plan.filter((item) => item && typeof item === "object").map((item) => ({ step: str(item.step), status: str(item.status) })).filter((item) => item.step) : null,
    summary: str(value.summary) || null,
    request: str(value.request),
    gap: value.gap === true,
    reply: value.reply && typeof value.reply === "object" ? value.reply : null,
    // An older agent there does not tell them, which is not the same as none.
    ...(Array.isArray(value.wakeups) ? { wakeups: value.wakeups.filter((item) => item && typeof item === "object" && Number.isSafeInteger(item.at) && Number.isSafeInteger(item.madeAt))
      .map((item) => ({ id: str(item.id), cron: str(item.cron), recurring: item.recurring === true, at: item.at, madeAt: item.madeAt, prompt: str(item.prompt) })) } : {}),
  });
}
