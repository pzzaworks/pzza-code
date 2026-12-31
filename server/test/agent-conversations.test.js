import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  CONVERSATION_LIMITS, aiderConversation, capConversation, checkedConversation, claudeConversation, codexConversation,
  conversationEndpoint, genericConversation, opencodeConversation, opencodeRows, parseConversationQuery, parseJsonl,
  readAgentConversation, toolLines, validConversationEndpoint,
} from "../lib/agent-conversations.js";
import { readDatabase } from "../lib/agent-usage/sqlite.js";

const UUID = "7f3c2a10-4b5d-4e6f-8a9b-0c1d2e3f4a5b";
const jsonl = (records) => `${records.map((record) => JSON.stringify(record)).join("\n")}\n`;

test("parseJsonl skips broken lines and, for a cut tail, the first one", () => {
  assert.deepEqual(parseJsonl('{"a":1}\nnot json\n{"b":2}\n{"c":'), [{ a: 1 }, { b: 2 }]);
  assert.deepEqual(parseJsonl('"a":1}\n{"b":2}\n', { partial: true }), [{ b: 2 }]);
});

test("the reply is what was said last, once the agent is done", async () => {
  const user = (content, more) => ({ type: "user", message: { content }, ...more });
  const said = (id, content, stop = "end_turn") => ({ type: "assistant", uuid: `u-${id}`, message: { id, content, stop_reason: stop } });
  const text = (value) => [{ type: "text", text: value }];
  const work = [user("Fix it"), said("a", text("Looking."), "tool_use")];
  const reply = (...more) => claudeConversation([...work, ...more]).reply;
  const tool = said("a", [{ type: "tool_use", name: "Bash", input: { command: "ls" } }], "tool_use");
  const result = user([{ type: "tool_result", content: "ok" }]);
  assert.equal(reply(), null, "words before a tool call are not the end");
  assert.equal(reply(tool, result), null);
  assert.deepEqual(reply(tool, result, said("b", text("Fixed.")), said("b", text("Tests pass."))), { id: "b", text: "Fixed.\n\nTests pass.", done: true });
  assert.equal(reply(said("b", text("Fixed.")), user("And now?")), null, "a new order waits for its own");
  assert.deepEqual(reply(said("b", text("Fixed.")), user("a reminder", { isMeta: true }), { ...said("c", text("From a helper.")), isSidechain: true }), { id: "b", text: "Fixed.", done: true });
  const capped = capConversation(claudeConversation([user("Go"), said("b", text("x".repeat(20_000)))]));
  assert.ok(capped.reply.text.length < CONVERSATION_LIMITS.replyChars + 20);
  assert.deepEqual(checkedConversation(JSON.parse(JSON.stringify(capped))).reply, capped.reply, "it comes from another device the same");
  assert.equal(checkedConversation({ turns: [], reply: { id: 3, text: 4 } }).reply, null);
});

test("the wake-ups an agent set are read with their prompts, without those it took back", () => {
  const use = (id, name, input) => ({ type: "assistant", timestamp: "2026-12-31T10:00:00.000Z", message: { id: `m${id}`, content: [{ type: "tool_use", id, name, input }] } });
  const set = (use, id, at, recurring = false) => ({ type: "user", timestamp: "2026-12-31T10:00:01.000Z", message: { content: [{ type: "tool_result", tool_use_id: use, content: "Scheduled" }] }, toolUseResult: { id, humanSchedule: "Every weekday at 9", recurring, nextFireAt: at } });
  const records = [use("t1", "CronCreate", { cron: "24 17 31 12 *", prompt: "Publish it" }), set("t1", "a1", 1798727040000), use("t2", "CronCreate", { cron: "0 9 * * 1-5", prompt: "Look" }), set("t2", "b2", 1798800000000, true)];
  const first = { id: "a1", cron: "24 17 31 12 *", recurring: false, at: 1798727040000, madeAt: Date.parse("2026-12-31T10:00:01.000Z"), prompt: "Publish it" };
  assert.deepEqual(claudeConversation(records).wakeups, [first, { ...first, id: "b2", cron: "0 9 * * 1-5", recurring: true, at: 1798800000000, prompt: "Look" }]);
  assert.deepEqual(claudeConversation([...records, use("t3", "CronDelete", { id: "b2" })]).wakeups, [first]);
  const loop = use("t4", "ScheduleWakeup", { delaySeconds: 600, prompt: "/loop" });
  assert.equal(claudeConversation([loop]).wakeups[0].at, Date.parse("2026-12-31T10:10:00.000Z"));
  assert.deepEqual(claudeConversation([loop, use("t5", "ScheduleWakeup", { stop: true })]).wakeups, []);
  const kept = { turns: [{ role: "user", text: "Hi", tools: [] }], wakeups: [first] };
  assert.deepEqual(checkedConversation(JSON.parse(JSON.stringify(capConversation(kept)))).wakeups, [first]);
  assert.equal("wakeups" in checkedConversation({ turns: [] }), false, "an older agent does not say");
});

test("every agent's own records tell its reply from the steps before it, and some when it is done", () => {
  const item = (payload, type = "response_item") => ({ type, payload });
  const message = (id, role, text, more) => item({ type: "message", id, role, content: [{ type: role === "user" ? "input_text" : "output_text", text }], ...more });
  const codex = [message("u", "user", "Fix it"), message("a", "assistant", "First I look.", { phase: "commentary" }), item({ type: "function_call", name: "exec_command", arguments: "{}" })];
  assert.equal(codexConversation(codex).reply, null);
  codex.push(message("b", "assistant", "Fixed.", { phase: "final_answer" }));
  assert.deepEqual(codexConversation(codex).reply, { id: "b", text: "Fixed.", done: false });
  codex.push(item({ type: "task_complete", turn_id: "t", last_agent_message: "Fixed." }, "event_msg"));
  assert.deepEqual(codexConversation(codex).reply, { id: "b", text: "Fixed.", done: true });
  assert.equal(codexConversation([...codex, message("u2", "user", "Again")]).reply, null);
  assert.deepEqual(codexConversation([item({ type: "user_message", message: "Hi" }, "event_msg"), item({ type: "task_complete", turn_id: "t", last_agent_message: "Hello." }, "event_msg")]).reply, { id: "t", text: "Hello.", done: true });

  const generic = (...records) => genericConversation([{ role: "user", content: "Go" }, ...records]).reply;
  assert.equal(generic({ id: "m", type: "gemini", content: "On it" }, { id: "m", type: "gemini", content: "On it", toolCalls: [{ name: "replace", args: {} }] }), null);
  assert.deepEqual(generic({ id: "m", type: "gemini", content: "Done." }), { id: "m", text: "Done.", done: false });
  assert.deepEqual(generic({ id: "p", type: "message", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Done." }] } }), { id: "p", text: "Done.", done: true });
  assert.deepEqual(generic({ id: "c", role: "assistant", content: [{ type: "text", data: { text: "Done." } }, { type: "finish", data: { reason: "end_turn" } }] }), { id: "c", text: "Done.", done: true });
  assert.equal(generic({ id: "c", role: "assistant", content: [{ type: "text", data: { text: "Reading." } }, { type: "finish", data: { reason: "tool_use" } }] }), null);

  const parts = [{ message: "m1", type: "text", data: JSON.stringify({ type: "text", text: "Cached." }) }];
  const asked = { id: "u", role: "user", data: { text: "Add caching" } };
  const open = (data, ...more) => opencodeConversation({ messages: [asked, { id: "m1", role: "assistant", data }, ...more], parts }).reply;
  assert.deepEqual(open({}), { id: "m1", text: "Cached.", done: false });
  assert.deepEqual(open({ finish: "stop" }), { id: "m1", text: "Cached.", done: true });
  assert.equal(open({ finish: "tool-calls" }), null);
  assert.deepEqual(open({}, { id: "i", role: "idle", data: {} }), { id: "m1", text: "Cached.", done: true });

  assert.deepEqual(aiderConversation("#### go\n\nDone.\n").reply, { id: "turn:1", text: "Done.", done: false });
  assert.equal(aiderConversation("#### go\n\nDone.\n\n#### again\n").reply, null);
});

test("toolLines names edits, commands, reads and searches in any agent's naming", () => {
  assert.deepEqual(toolLines("Edit", { file_path: "/w/a.ts" }), ["Edited /w/a.ts"]);
  assert.deepEqual(toolLines("edit", { filePath: "/w/b.ts" }), ["Edited /w/b.ts"]);
  assert.deepEqual(toolLines("replace", JSON.stringify({ file_path: "/w/c.ts" })), ["Edited /w/c.ts"]);
  assert.deepEqual(toolLines("write_file", { path: "/w/d.md" }), ["Wrote /w/d.md"]);
  assert.deepEqual(toolLines("Bash", { command: "npm test" }), ["Ran: npm test"]);
  assert.deepEqual(toolLines("shell", JSON.stringify({ command: ["bash", "-lc", "cargo build"] })), ["Ran: cargo build"]);
  assert.deepEqual(toolLines("exec_command", { cmd: "ls -la" }), ["Ran: ls -la"]);
  assert.deepEqual(toolLines("run_shell_command", { command: "git status" }), ["Ran: git status"]);
  assert.deepEqual(toolLines("read_file", { absolute_path: "/w/e.ts" }), ["Read /w/e.ts"]);
  assert.deepEqual(toolLines("Grep", { pattern: "TODO", path: "/w" }), ["Searched for TODO in /w"]);
  assert.deepEqual(toolLines("apply_patch", "*** Begin Patch\n*** Update File: src/x.ts\n*** Add File: src/y.ts\n*** Delete File: old.ts\n*** End Patch"), ["Edited src/x.ts", "Added src/y.ts", "Deleted old.ts"]);
  assert.deepEqual(toolLines("TodoWrite", { todos: [] }), []);
  assert.deepEqual(toolLines("mcp__github__create_issue", {}), ["Used mcp__github__create_issue"]);
});

test("a Claude Code transcript reads as turns, with its plan and compaction summary", () => {
  const records = [
    { type: "user", message: { role: "user", content: "Add a dark mode toggle" } },
    { type: "user", isMeta: true, message: { role: "user", content: "<command-name>/model</command-name>" } },
    { type: "assistant", message: { content: [{ type: "thinking", thinking: "..." }, { type: "text", text: "I will add it." }] } },
    { type: "assistant", message: { content: [{ type: "tool_use", name: "Edit", input: { file_path: "/w/theme.ts" } }] } },
    { type: "user", message: { role: "user", content: [{ type: "tool_result", is_error: true, content: "Exit code 1\nTests failed" }] } },
    { type: "assistant", message: { content: [{ type: "tool_use", name: "TodoWrite", input: { todos: [{ content: "Add toggle", status: "completed" }, { content: "Write tests", status: "in_progress" }] } }] } },
    { type: "assistant", isSidechain: true, message: { content: [{ type: "text", text: "subagent chatter" }] } },
    { type: "user", isCompactSummary: true, message: { role: "user", content: "Earlier: the user wants a theme switch." } },
    { type: "user", message: { role: "user", content: "<system-reminder>ignore</system-reminder>" } },
    { type: "user", message: { role: "user", content: [{ type: "text", text: "Also persist it" }] } },
  ];
  const { turns, plan, summary } = claudeConversation(records);
  assert.deepEqual(turns, [
    { role: "user", text: "Add a dark mode toggle", tools: [] },
    { role: "agent", text: "I will add it.", tools: ["Edited /w/theme.ts", "Failed: Exit code 1 Tests failed"] },
    { role: "user", text: "Also persist it", tools: [] },
  ]);
  assert.deepEqual(plan, [{ step: "Add toggle", status: "completed" }, { step: "Write tests", status: "in_progress" }]);
  assert.equal(summary, "Earlier: the user wants a theme switch.");
});

test("a Codex rollout reads its response items, plan and compaction, skipping injected context", () => {
  const records = [
    { type: "session_meta", payload: { id: UUID, cwd: "/w" } },
    { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "<environment_context>cwd</environment_context>" }] } },
    { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Fix the login bug" }] } },
    { type: "event_msg", payload: { type: "user_message", message: "Fix the login bug" } },
    { type: "response_item", payload: { type: "reasoning", summary: [] } },
    { type: "response_item", payload: { type: "function_call", name: "shell", arguments: JSON.stringify({ command: ["bash", "-lc", "npm test"] }) } },
    { type: "response_item", payload: { type: "custom_tool_call", name: "apply_patch", input: "*** Begin Patch\n*** Update File: src/login.ts\n*** End Patch" } },
    { type: "response_item", payload: { type: "function_call", name: "update_plan", arguments: JSON.stringify({ plan: [{ step: "Reproduce", status: "completed" }] }) } },
    { type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Fixed the token check." }] } },
    { type: "compacted", payload: { message: "Summary so far" } },
  ];
  const { turns, plan, summary } = codexConversation(records);
  assert.deepEqual(turns, [
    { role: "user", text: "Fix the login bug", tools: [] },
    { role: "agent", text: "Fixed the token check.", tools: ["Ran: npm test", "Edited src/login.ts"] },
  ]);
  assert.deepEqual(plan, [{ step: "Reproduce", status: "completed" }]);
  assert.equal(summary, "Summary so far");
  // An older rollout with only event messages still reads.
  assert.deepEqual(codexConversation([
    { type: "event_msg", payload: { type: "user_message", message: "Hello" } },
    { type: "event_msg", payload: { type: "agent_message", message: "Hi" } },
  ]).turns.map((turn) => turn.role), ["user", "agent"]);
});

test("the shared reader handles Gemini, Qwen, Pi, goose and Crush message shapes", () => {
  // Gemini: messages appended again in full under the same id count once, with their last content.
  const gemini = genericConversation([
    { sessionId: UUID, projectHash: "x", startTime: "2026-01-01" },
    { id: "m1", type: "user", content: [{ text: "Refactor the parser" }] },
    { id: "m2", type: "gemini", content: "Working on it" },
    { id: "m2", type: "gemini", content: "Working on it", toolCalls: [{ name: "replace", args: { file_path: "/w/p.ts" } }] },
    { id: "m3", type: "info", content: "Model switched" },
  ]);
  assert.deepEqual(gemini.turns, [
    { role: "user", text: "Refactor the parser", tools: [] },
    { role: "agent", text: "Working on it", tools: ["Edited /w/p.ts"] },
  ]);
  // Qwen: message.parts with functionCall parts; tool results are left out.
  const qwen = genericConversation([
    { type: "user", message: { role: "user", parts: [{ text: "List the files" }] } },
    { type: "assistant", message: { role: "model", parts: [{ text: "Listing." }, { functionCall: { name: "list_directory", args: { path: "/w" } } }] } },
    { type: "tool_result", message: { role: "user", parts: [{ functionResponse: { name: "list_directory" } }] } },
  ]);
  assert.deepEqual(qwen.turns, [
    { role: "user", text: "List the files", tools: [] },
    { role: "agent", text: "Listing.", tools: ["Searched in /w"] },
  ]);
  // Pi: { type: "message", message: { role, content } } with toolCall parts, and compaction entries.
  const pi = genericConversation([
    { type: "session", id: "s1", cwd: "/w" },
    { type: "message", message: { role: "user", content: [{ type: "text", text: "Bump the version" }] } },
    { type: "message", message: { role: "assistant", content: [{ type: "toolCall", name: "bash", arguments: { command: "npm version patch" } }] } },
    { type: "message", message: { role: "toolResult", content: [{ type: "text", text: "v1.0.1" }] } },
    { type: "compaction", summary: "Bumped versions before" },
  ]);
  assert.deepEqual(pi.turns, [
    { role: "user", text: "Bump the version", tools: [] },
    { role: "agent", text: "", tools: ["Ran: npm version patch"] },
  ]);
  assert.equal(pi.summary, "Bumped versions before");
  // goose rows: content_json parts with toolRequest; Crush rows: parts with data.text.
  assert.deepEqual(genericConversation([
    { role: "user", content: [{ type: "text", text: "Deploy" }] },
    { role: "assistant", content: [{ type: "toolRequest", toolCall: { value: { name: "developer__shell", arguments: { command: "make deploy" } } } }] },
  ]).turns.at(-1).tools, ["Ran: make deploy"]);
  assert.deepEqual(genericConversation([
    { role: "user", content: [{ type: "text", data: { text: "Explain main.go" } }] },
    { role: "assistant", content: [{ type: "text", data: { text: "It starts the server." } }, { type: "tool_call", data: { name: "view", input: JSON.stringify({ file_path: "main.go" }) } }] },
  ]).turns, [
    { role: "user", text: "Explain main.go", tools: [] },
    { role: "agent", text: "It starts the server.", tools: ["Read main.go"] },
  ]);
});

test("OpenCode sessions read from its database, in both table layouts", async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "pzza-conv-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const v2 = path.join(root, "v2.db");
  const db = new DatabaseSync(v2);
  db.exec(`CREATE TABLE session_message (id text, session_id text, type text, seq integer, time_created integer, time_updated integer, data text);
    CREATE TABLE session_part (message_id text, session_id text, ordinal integer, type text, call_id text, time_created integer, time_updated integer, data text);`);
  const message = db.prepare("INSERT INTO session_message VALUES (?, 's1', ?, ?, 0, 0, ?)");
  const part = db.prepare("INSERT INTO session_part VALUES (?, 's1', ?, ?, NULL, 0, 0, ?)");
  message.run("m1", "user", 1, JSON.stringify({ text: "Add caching" }));
  message.run("m2", "assistant", 2, JSON.stringify({ content: [] }));
  part.run("m2", 0, "reasoning", JSON.stringify({ type: "reasoning", text: "hidden" }));
  part.run("m2", 1, "text", JSON.stringify({ type: "text", text: "Adding a cache layer." }));
  part.run("m2", 2, "tool", JSON.stringify({ type: "tool", name: "edit", state: { input: { path: "/w/cache.ts" } } }));
  part.run("m2", 3, "tool", JSON.stringify({ type: "tool", name: "shell", state: { input: { command: "bun test" } } }));
  message.run("m3", "idle", 3, JSON.stringify({ outcome: "done" }));
  message.run("x1", "user", 4, JSON.stringify({ text: "other session" }));
  db.prepare("UPDATE session_message SET session_id = 's2' WHERE id = 'x1'").run();
  db.close();
  const rows = await readDatabase(v2, (handle, columns) => opencodeRows(handle, columns, "s1"));
  assert.deepEqual(opencodeConversation(rows).turns, [
    { role: "user", text: "Add caching", tools: [] },
    { role: "agent", text: "Adding a cache layer.", tools: ["Edited /w/cache.ts", "Ran: bun test"] },
  ]);

  const v1 = path.join(root, "v1.db");
  const old = new DatabaseSync(v1);
  old.exec(`CREATE TABLE message (id text, session_id text, time_created integer, data text);
    CREATE TABLE part (id text, message_id text, session_id text, time_created integer, data text);`);
  old.prepare("INSERT INTO message VALUES ('a', 's1', 1, ?)").run(JSON.stringify({ role: "user" }));
  old.prepare("INSERT INTO message VALUES ('b', 's1', 2, ?)").run(JSON.stringify({ role: "assistant" }));
  old.prepare("INSERT INTO part VALUES ('p1', 'a', 's1', 1, ?)").run(JSON.stringify({ type: "text", text: "Rename the module" }));
  old.prepare("INSERT INTO part VALUES ('p2', 'b', 's1', 2, ?)").run(JSON.stringify({ type: "tool", tool: "write", state: { input: { filePath: "/w/m.ts" } } }));
  old.close();
  const legacy = await readDatabase(v1, (handle, columns) => opencodeRows(handle, columns, "s1"));
  assert.deepEqual(opencodeConversation(legacy).turns, [
    { role: "user", text: "Rename the module", tools: [] },
    { role: "agent", text: "", tools: ["Wrote /w/m.ts"] },
  ]);
});

test("Aider's chat history reads as user and agent turns without tool output", () => {
  const history = [
    "# aider chat started at 2026-01-01 10:00:00",
    "",
    "> /usr/local/bin/aider --model sonnet",
    "> Aider v0.80",
    "",
    "#### Add a README",
    "#### with install steps",
    "",
    "I'll create README.md with install steps.",
    "",
    "> Applied edit to README.md",
    "",
    "#### thanks",
    "",
    "You're welcome.",
  ].join("\n");
  assert.deepEqual(aiderConversation(history).turns, [
    { role: "user", text: "Add a README\nwith install steps", tools: [] },
    { role: "agent", text: "I'll create README.md with install steps.", tools: [] },
    { role: "user", text: "thanks", tools: [] },
    { role: "agent", text: "You're welcome.", tools: [] },
  ]);
});

test("capConversation keeps the newest turns whole and cuts older ones", () => {
  const big = "x".repeat(CONVERSATION_LIMITS.turnChars * 2);
  const turns = Array.from({ length: CONVERSATION_LIMITS.turns + 50 }, (_, index) => ({ role: index % 2 ? "agent" : "user", text: index === 0 ? "first" : big, tools: Array.from({ length: 100 }, (__, n) => `Ran: step ${n}`) }));
  const capped = capConversation({ turns, plan: null, summary: null, request: "", gap: false });
  assert.equal(capped.turns.length, CONVERSATION_LIMITS.turns);
  assert.equal(capped.gap, true, "turns past the cap count as a gap");
  assert.ok(capped.turns.at(-1).text.length <= CONVERSATION_LIMITS.turnChars + 20);
  assert.ok(capped.turns[0].text.length <= CONVERSATION_LIMITS.shortChars + 20, "the oldest kept turns are cut down");
  assert.ok(capped.turns.at(-1).tools.length <= CONVERSATION_LIMITS.tools + 1);
  assert.ok(JSON.stringify(capped).length < 1.9 * 1024 * 1024, "an answer stays under a device answer's size");
  assert.throws(() => checkedConversation({ turns: "no" }), /Invalid conversation/);
  assert.equal(checkedConversation(null), null);
  assert.deepEqual(checkedConversation({ turns: [{ role: "system", text: "x" }, { role: "user", text: "hi", tools: [7] }] }).turns, [{ role: "user", text: "hi", tools: [] }]);
});

test("the conversation query is checked and has one canonical endpoint", () => {
  const params = (value) => new URLSearchParams(value);
  assert.deepEqual(parseConversationQuery(params(`agent=claude&id=${UUID}&cwd=/w/app&account=/home/dev/.claude-work`)), { agent: "claude", id: UUID, cwd: "/w/app", account: "/home/dev/.claude-work" });
  assert.deepEqual(parseConversationQuery(params("agent=aider&cwd=/w/app")), { agent: "aider", cwd: "/w/app" });
  assert.deepEqual(parseConversationQuery(params("agent=opencode&id=ses_abc123")), { agent: "opencode", id: "ses_abc123" });
  for (const bad of ["agent=amp&id=x", "agent=claude", "agent=claude&id=-rf", "agent=aider", "agent=gemini&id=x&account=/home/dev/.gemini", `agent=claude&id=${UUID}&cwd=relative`, `agent=claude&id=${UUID}&cwd=/w/../etc`]) {
    assert.throws(() => parseConversationQuery(params(bad)), Error, bad);
  }
  const endpoint = conversationEndpoint({ agent: "codex", id: UUID, cwd: "/w/app" });
  assert.equal(endpoint, `/agent-sessions/conversation?agent=codex&id=${UUID}&cwd=%2Fw%2Fapp`);
  assert.equal(validConversationEndpoint(endpoint), true);
  assert.equal(validConversationEndpoint(`/agent-sessions/conversation?id=${UUID}&agent=codex`), false, "only the canonical order");
  assert.equal(validConversationEndpoint("/agent-sessions/conversation?agent=amp&id=x"), false);
  assert.equal(validConversationEndpoint("/agent-sessions"), false);
});

test("a Claude Code conversation is found by id in the account folder that holds it", async (t) => {
  const home = await realpath(await mkdtemp(path.join(os.tmpdir(), "pzza-conv-home-")));
  const previous = process.env.HOME;
  process.env.HOME = home;
  t.after(async () => { process.env.HOME = previous; await rm(home, { recursive: true, force: true }); });
  const project = path.join(home, ".claude-work", "projects", "-w-app");
  await mkdir(project, { recursive: true });
  await writeFile(path.join(project, `${UUID}.jsonl`), jsonl([
    { type: "user", message: { role: "user", content: "Ship the release" } },
    { type: "assistant", message: { content: [{ type: "text", text: "Tagged v2." }] } },
  ]));
  const read = await readAgentConversation({ agent: "claude", id: UUID, account: path.join(home, ".claude-work") });
  assert.equal(read.request, "Ship the release");
  assert.deepEqual(read.turns.map((turn) => turn.text), ["Ship the release", "Tagged v2."]);
  assert.equal(await readAgentConversation({ agent: "claude", id: UUID, account: path.join(home, ".claude") }), null, "another account does not hold it");
  // One too long to be read whole still tells a wake-up set in the part left out.
  const long = "22222222-2222-4333-8444-555555555555", line = (value) => `${JSON.stringify(value)}\n`;
  const pad = line({ type: "progress", data: "x".repeat(1024 * 1024) });
  const middle = line({ type: "assistant", message: { id: "m", content: [{ type: "tool_use", id: "t", name: "CronCreate", input: { cron: "0 9 * * *", prompt: "Look" } }] } })
    + line({ type: "user", timestamp: "2026-12-31T10:00:00.000Z", message: { content: [{ type: "tool_result", tool_use_id: "t", content: "Scheduled" }] }, toolUseResult: { id: "c", recurring: true, nextFireAt: 1798800000000 } });
  const talk = line({ type: "user", uuid: "u", message: { role: "user", content: "Hello" } });
  await writeFile(path.join(project, `${long}.jsonl`), talk + pad + middle + pad.repeat(13) + talk);
  const cut = await readAgentConversation({ agent: "claude", id: long, account: path.join(home, ".claude-work") });
  assert.deepEqual([cut.gap, cut.wakeups.map(item => [item.id, item.cron, item.prompt])], [true, [["c", "0 9 * * *", "Look"]]]);
  assert.equal(await readAgentConversation({ agent: "claude", id: "11111111-2222-4333-8444-555555555555" }), null);
});
