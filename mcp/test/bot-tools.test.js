import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import http from "node:http";
import test from "node:test";
import { createBotHomes } from "../../server/lib/bot-homes.js";
import { createBots } from "../../server/lib/bots.js";

// The bot tools against the real bots (server/lib/bots.js) with a pretend device.
const QUESTION = ["Do you want to run this command?", "❯ 1. Yes", "  2. No", "", "Esc to cancel"];
const device = { pressed: [], interrupted: [], rows: [], output: [], screen: [] };
// The bots' clock, moved on by a test that needs silence.
let ahead = 0;
const bots = createBots({
  store: { load: () => ({ bots: [], jobs: [], runs: [] }), save() {} }, settleScreen: async () => {}, pause: async () => {}, now: () => Date.now() + ahead,
  around: { folder: async () => null, extensions: async () => ({ keyed: [], failed: [] }), memory: async () => null },
  device: {
    create: async ({ name }) => {
      device.rows = [{ session: name, active: true, command: "claude", launch: { status: "idle" } }];
      device.output = [{ session: name, activity: 1 }];
      return { agentStarted: true };
    },
    close: async () => { throw new Error("no session is ever closed from here"); },
    activity: async () => device.rows, output: async () => device.output, paste: async () => {}, screen: async () => device.screen,
    extensions: async (_host, list) => Object.fromEntries(list.map(bot => [bot.id, "one"])),
    interrupt: async (...args) => { device.interrupted.push(args); }, press: async (_host, _session, keys) => { device.pressed.push(...keys); },
  },
});
const telegram = [];
const homes = createBotHomes({ bots, telegram: { routes: [], status: () => ({ bots: [], pairing: null, failure: null }) }, store: { load: () => ({}), save() {} } });
const server = http.createServer(async (req, res) => {
  const json = (response, status, value) => { response.writeHead(status, { "Content-Type": "application/json" }); response.end(JSON.stringify(value)); };
  const url = new URL(req.url, "http://127.0.0.1");
  if (quiet && ["/bots/output", "/bots/question"].includes(url.pathname)) return json(res, 503, { error: "studio does not answer right now." });
  if (await homes.router(req, res, url, json)) return;
  let body = "";
  for await (const chunk of req) body += chunk;
  telegram.push([url.pathname, body ? JSON.parse(body) : null]);
  json(res, 200, { state: "off" });
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
process.env.PZZA_SERVER_URL = `http://127.0.0.1:${server.address().port}`;
/** Whether the device keeps what the bots answered to itself. */
let quiet = false;
const { calledTool, findTools, listTools } = await import("../lib/catalog.js");
const { readWhen } = await import("../lib/bot-tools.js");
test.after(async () => { server.closeAllConnections(); server.close(); await bots.stop(); });
const call = async (name, input = {}) => { const { tool, args } = calledTool(name, input); return tool.run(args); };

test("a bot is made, changed, given a schedule and deleted by its name", async () => {
  await call("create_bot", { name: "Night Shift", agent: { id: "claude", mode: "plan", account: "/Users/dev/.claude-two" }, cwd: "~/project", mascot: "flame" });
  await assert.rejects(call("create_bot", { name: "night shift", agent: { id: "claude", mode: "plan" }, cwd: "~" }), /already a bot called/);
  await call("update_bot", { bot: "night shift", color: "#9ece6a", systemPrompt: "Never push.", agent: { id: "claude", mode: "acceptEdits" } });
  let bot = await call("get_bot", { bot: "NIGHT SHIFT" });
  assert.deepEqual([bot.name, bot.state, bot.color, bot.systemPrompt, bot.memory, bot.mascot, bot.cwd], ["Night Shift", "idle", "#9ece6a", "Never push.", "keep", "flame", "~/project"]);
  assert.deepEqual(bot.agent, { id: "claude", mode: "acceptEdits", account: "/Users/dev/.claude-two" }, "the same agent keeps its account");
  await call("update_bot", { bot: bot.id, agent: { id: "codex", mode: "default" }, color: "white" });
  bot = await call("get_bot", { bot: bot.id });
  assert.deepEqual([bot.agent, bot.color, bot.systemPrompt], [{ id: "codex", mode: "default" }, "white", "Never push."]);

  const { jobId } = await call("ask_bot", { bot: "Night Shift", prompt: "Run the tests", when: { kind: "weekly", time: "02:00", days: ["mon", "fri"], zone: "Europe/Istanbul" }, catchUp: false });
  const changed = await call("update_bot_job", { job: jobId, enabled: false });
  assert.deepEqual([changed.enabled, changed.nextAt, changed.when], [false, null, { kind: "weekly", time: "02:00", days: ["mon", "fri"], zone: "Europe/Istanbul" }]);
  const again = await call("update_bot_job", { job: jobId, prompt: "Run the linter" });
  assert.deepEqual([again.prompt, again.enabled, again.catchUp], ["Run the linter", false, false], "a job that is off stays off");
  assert.equal((await call("update_bot_job", { job: jobId, when: { kind: "every", minutes: 30 }, enabled: true })).enabled, true);
  await assert.rejects(call("update_bot_job", { job: jobId }), /what to change/);

  // It can only be run by a device it works on, and leaves that one with its work.
  await assert.rejects(call("update_bot", { bot: "Night Shift", home: "box" }), /only live on this device or on the one it works on/);
  await call("update_bot", { bot: "Night Shift", host: "box", home: "box" });
  assert.deepEqual([(await call("get_bot", { bot: "Night Shift" })).host, (await call("get_bot", { bot: "Night Shift" })).home], ["box", "box"]);
  for (let look = 0; look < 100 && (await call("get_bot", { bot: "Night Shift" })).setup?.state !== undefined; look++) await new Promise(resolve => setTimeout(resolve, 20));
  await call("update_bot", { bot: "Night Shift", host: "" });
  assert.equal((await call("get_bot", { bot: "Night Shift" })).home, "");

  await call("pause_bot", { bot: "Night Shift", paused: true });
  const [listed] = (await call("list_bots")).bots;
  assert.deepEqual([listed.state, listed.nextAt], ["paused", null]);
  await call("delete_bot_job", { job: jobId });
  assert.deepEqual((await call("get_bot", { bot: "Night Shift" })).jobs, []);
  assert.deepEqual(await call("delete_bot", { bot: "Night Shift" }), { deleted: "Night Shift", sessionLeftOpen: null });
  await assert.rejects(call("get_bot", { bot: "Night Shift" }), /no bot called Night Shift/);
});

test("a waiting bot shows its question, takes the picked option, and can be stopped", async () => {
  await call("create_bot", { name: "Asker", agent: { id: "claude", mode: "default" }, cwd: "~" });
  await assert.rejects(call("stop_bot", { bot: "Asker" }), /not doing anything/);
  await call("ask_bot", { bot: "Asker", prompt: "Install it" });
  device.screen = QUESTION;
  for (let step = 0; step < 6 && (await call("list_bots")).bots[0].state !== "waiting"; step++) { ahead += 15000; await bots.tick(); }
  const { question, state } = await call("get_bot", { bot: "Asker" });
  assert.equal(state, "waiting");
  assert.equal(question.options.length, 2);
  // Everything else about it is still told while its device does not answer.
  quiet = true;
  const silent = await call("get_bot", { bot: "Asker" }).finally(() => { quiet = false; });
  assert.deepEqual([silent.state, silent.question, silent.runs[0].prompt], ["waiting", { problem: "studio does not answer right now." }, "Install it"]);
  await assert.rejects(call("answer_bot", { bot: "Asker", mark: "another", option: 0 }), /something else/);
  await call("answer_bot", { bot: "Asker", mark: question.mark, option: 0 });
  assert.deepEqual(device.pressed, ["Enter"]);
  const secret = randomBytes(24).toString("hex");
  device.screen = [`Authorization: Bearer ${secret}`];
  assert.ok(!(await call("read_bot_screen", { bot: "Asker" })).lines.join("\n").includes(secret));
  await call("stop_bot", { bot: "Asker" });
  assert.equal(device.interrupted.length, 1);
  assert.equal((await call("get_bot", { bot: "Asker" })).runs[0].state, "stopped");
  const { runs, more } = await call("bot_history", { bot: "asker" });
  assert.deepEqual([runs.length, runs[0].bot, runs[0].prompt, runs[0].state, more], [1, "Asker", "Install it", "stopped", false]);
  assert.deepEqual((await call("bot_history", { from: "2020-01-01", to: "2020-02-01" })).runs, []);
  await assert.rejects(call("bot_history", { from: "yesterday" }), /Not a moment/);
});

test("a bot can be read while its device keeps its answers to itself", async () => {
  quiet = true;
  try {
    const bot = await call("get_bot", { bot: "Asker" });
    assert.equal(bot.name, "Asker");
    const run = bot.runs.find(item => item.prompt === "Install it");
    assert.deepEqual([run.state, run.reply, run.replyProblem], ["stopped", undefined, "studio does not answer right now."]);
  } finally { quiet = false; }
});

test("a schedule is read in its time zone, and a wrong one is refused", () => {
  assert.deepEqual(readWhen({ kind: "once", at: "2027-01-31T09:00", zone: "Europe/Istanbul" }), { kind: "once", at: Date.parse("2027-01-31T06:00Z"), zone: "Europe/Istanbul" });
  assert.deepEqual(readWhen({ kind: "once", at: "2027-01-31T09:00:00+03:00" }), { kind: "once", at: Date.parse("2027-01-31T06:00Z") });
  assert.deepEqual(readWhen({ kind: "weekly", time: "09:00" }), { kind: "weekly", time: "09:00", days: [0, 1, 2, 3, 4, 5, 6] });
  for (const bad of [null, {}, { kind: "once" }, { kind: "once", at: "tomorrow" }, { kind: "once", at: "2027-02-31T09:00" }, { kind: "once", at: "2027-01-31T09:00", zone: "Mars/Base" }, { kind: "weekly", time: "09:00", days: ["monday"] }]) assert.throws(() => readWhen(bad), Error, JSON.stringify(bad));
});

test("Telegram is connected without a token passing through, and the bots are easy to find", async () => {
  await call("connect_bots_telegram", { bot: "Asker" });
  await call("set_bots_telegram_face", { bot: "Asker", on: false });
  await call("disconnect_bots_telegram", { bot: "Asker" });
  const { id } = await call("get_bot", { bot: "Asker" });
  assert.deepEqual(telegram, [["/telegram/connect", { bot: id }], ["/telegram/face", { bot: id, on: false }], ["/telegram/disconnect", { bot: id }]]);
  assert.deepEqual(Object.keys(calledTool("connect_bots_telegram", { bot: "Asker" }).tool.inputSchema.properties), ["bot"]);
  assert.ok(listTools("codex").some(tool => tool.name === "ask_bot"));
  assert.ok(findTools("pause bot schedule").some(tool => tool.name === "pause_bot"));
  for (const name of ["delete_bot", "delete_bot_job", "stop_bot", "answer_bot", "disconnect_bots_telegram"]) assert.equal(calledTool(name).tool.annotations.destructiveHint, true, name);
});
