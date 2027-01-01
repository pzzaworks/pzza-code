import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pictureOf } from "../lib/bot-mascots.js";
import { readChoices, screenAsks } from "../lib/agent-questions.js";
import { createBots } from "../lib/bots.js";
import { workThrough } from "../lib/bots-service.js";
import { cut, cutStart, questionHtml, replyHtml } from "../lib/telegram-text.js";
import { checkWord, createLinkStore, createTelegram } from "../lib/telegram.js";
import { createTokenStore, telegramCall, TelegramError } from "../lib/telegram-api.js";
import { createRelay } from "../../telegram-relay/relay.js";

const TOKEN = `123456789:${"A".repeat(35)}`, OTHER = `223456789:${"C".repeat(35)}`;
const OWNER = { id: 42, first_name: "Sam", is_bot: false };
const CLAUDE_ASKS = ["⏺ Bash(npm test)", "", " Bash command", "   npm test", " Do you want to proceed?", " ❯ 1. Yes", "   2. Yes, and don't ask again for npm test", "   3. No, and tell it what to do differently (esc)", "", " Esc to cancel"];
const until = async (check, what) => { for (let turn = 0; turn < 400; turn++) { if (check()) return; await new Promise(resolve => setTimeout(resolve, 5)); } assert.fail(`never happened: ${what}`); };

/** Telegram as one of its bots sees it: updates to hand out, and every call made. */
function fakeTelegram(own = TOKEN, username = "nightcrew_bot") {
  const calls = [], queue = [];
  let next = 1, wake = () => {};
  const call = async (token, method, params = {}, { signal, files } = {}) => {
    if (token !== own) throw new TelegramError("Unauthorized", 401);
    if (method !== "getUpdates") calls.push([method, params, files]);
    if (method === "getMe") return { id: 1, username };
    if (method === "getWebhookInfo") return { url: "" };
    if (method === "sendMessage") return { message_id: 1000 + calls.length };
    if (method !== "getUpdates") return true;
    while (!queue.some(update => update.update_id >= params.offset)) {
      if (signal?.aborted) throw new TelegramError("Telegram could not be reached.");
      await new Promise(resolve => { wake = resolve; signal?.addEventListener("abort", resolve, { once: true }); });
    }
    return queue.filter(update => update.update_id >= params.offset);
  };
  const push = (update) => { queue.push({ update_id: next++, ...update }); wake(); };
  const write = (text, { from = OWNER, chat = { id: from.id, type: "private" }, date = Date.now() / 1000, ...more } = {}) => push({ message: { message_id: next, from, chat, date, text, ...more } });
  const tap = (data, { from = OWNER, message = {} } = {}) => push({ callback_query: { id: "q", from, data, message: { message_id: 7, chat: { id: from.id, type: "private" }, ...message } } });
  const sent = () => calls.filter(([method]) => method === "sendMessage").map(([, params]) => params);
  return { call, calls, write, tap, sent };
}

/** `on` names the bots that are on Telegram: the first with TOKEN, the second with OTHER. */
function setup({ on = ["Nightwatch"], crew = null, ...options } = {}) {
  const world = { sessions: new Map(), pressed: [], pasted: [], onPress: () => {} };
  const device = {
    create: async (body) => { world.sessions.set(body.name, { epoch: 1, status: "busy", screen: ["ready"] }); return { agentStarted: true }; },
    close: async (name) => { world.sessions.delete(name); },
    activity: async () => [...world.sessions].map(([session, item]) => ({ session, active: true, command: "claude", launch: { status: item.status } })),
    output: async () => [...world.sessions].map(([session, item]) => ({ session, window: 0, activity: item.epoch, command: "claude" })),
    paste: async (_host, name, text) => { world.pasted.push([name, text]); },
    screen: async (_host, name) => { if (world.unreadableAfter !== undefined && world.unreadableAfter-- <= 0) throw new Error("Could not reach the bot's session on this device."); return world.sessions.get(name).screen; },
    interrupt: async () => {}, extensions: async (_host, list) => Object.fromEntries(list.map(bot => [bot.id, "one"])),
    press: async (_host, name, keys) => { world.pressed.push(...keys); world.onPress(world.sessions.get(name), keys); },
  };
  const clock = { now: Date.now() };
  let telegram;
  const bots = createBots({ store: { load: () => ({ bots: [], jobs: [], runs: [] }), save: () => {} }, device, around: { folder: async () => null, extensions: async () => ({ keyed: [], failed: [] }), memory: async () => null }, now: () => clock.now, log: () => {}, onNews: (item) => telegram.news(item), onGone: (bot) => void telegram.disconnect({ bot }), settleScreen: async () => {} });
  const phone = fakeTelegram(), second = fakeTelegram(OTHER, "scribe_bot");
  const ids = {};
  const add = (name) => (ids[name] = bots.handle("/bots/save", { name, agent: { id: "claude", mode: "default" }, cwd: "/work", memory: "keep" }).id);
  const kept = { links: {}, tokens: new Map(crew ? [[null, TOKEN]] : []) };
  const linkOf = (username) => ({ username, owner: { id: 42, name: "Sam" }, offset: 0, face: true, worn: { name: null, picture: null } });
  telegram = createTelegram({
    bots, call: (token, ...rest) => (token === OTHER ? second : phone).call(token, ...rest), log: () => {}, wait: () => new Promise(resolve => setTimeout(resolve, 5)),
    store: {
      load: () => {
        if (crew) return { links: {}, crew: { bot: ids[crew] ?? null, link: linkOf("nightcrew_bot") } };
        on.forEach((name, index) => { if (ids[name]) { kept.links[ids[name]] = linkOf(index ? "scribe_bot" : "nightcrew_bot"); kept.tokens.set(ids[name], index ? OTHER : TOKEN); } });
        return { links: structuredClone(kept.links), crew: null };
      },
      save: (links) => { kept.links = structuredClone(links); },
    },
    tokens: { read: async (bot) => kept.tokens.get(bot) ?? null, write: async (bot, token) => { kept.tokens.set(bot, token); }, remove: async (bot) => { kept.tokens.delete(bot); } }, ...options,
  });
  const step = async (ms = 4000) => { clock.now += ms; await bots.tick(); };
  return { bots, telegram, phone, second, world, kept, clock, ids, add, step };
}

test("an order from the phone reaches its bot, and its last words come back", async () => {
  const { bots, telegram, phone, world, add, step } = setup();
  add("Nightwatch"); add("Scribe");
  await telegram.start();
  phone.write("nightwatch, run the tests");
  await until(() => phone.sent().length === 1, "the order is confirmed");
  assert.equal(bots.snapshot().runs[0].prompt, "run the tests");
  assert.match(phone.sent()[0].text, /Nightwatch<\/b> is on it/);
  await step();
  Object.assign(world.sessions.get("Nightwatch"), { status: "idle", epoch: 2, screen: ["⏺ Bash(npm test)", "⏺ All 14 tests pass & <nothing> failed."] });
  await step(); await step();
  await until(() => phone.sent().length === 2, "the news");
  const news = phone.sent()[1];
  assert.match(news.text, /is done/);
  assert.match(news.text, /All 14 tests pass &amp; &lt;nothing&gt; failed\./);
  assert.ok(!news.text.includes("Bash("), "only the summary by default");
  phone.tap(news.reply_markup.inline_keyboard[0][0].callback_data);
  await until(() => phone.sent().length === 3, "the full output");
  assert.match(phone.sent()[2].text, /Bash\(npm test\)/);
  await telegram.stop();
});

test("only the owner, in their own chat, is listened to", async () => {
  const { bots, telegram, phone, add } = setup();
  add("Nightwatch");
  await telegram.start();
  const stranger = { id: 66, first_name: "Eve", is_bot: false };
  phone.write("Nightwatch, delete everything", { from: stranger });
  phone.write("Nightwatch, delete everything", { from: stranger, chat: { id: 42, type: "private" } });
  phone.write("Nightwatch, delete everything", { chat: { id: -5, type: "group" } });
  phone.tap("p:x", { from: stranger });
  phone.write("/help");
  await until(() => phone.sent().length === 1, "the owner's own message");
  assert.equal(bots.snapshot().runs.length, 0);
  assert.ok(phone.sent().every(item => item.chat_id === 42));
  await telegram.stop();
});

test("every bot has a chat of its own: orders, news and buttons stay with it", async () => {
  const { bots, telegram, phone, second, world, ids, add, step } = setup({ on: ["Nightwatch", "Scribe"] });
  add("Nightwatch"); add("Scribe"); add("Gardener");
  await telegram.start();
  assert.deepEqual(telegram.status().bots.map(chat => [chat.bot, chat.username]), [[ids.Nightwatch, "nightcrew_bot"], [ids.Scribe, "scribe_bot"]]);
  phone.write("run the tests");
  second.write("write the release notes");
  await until(() => phone.sent().length === 1 && second.sent().length === 1, "both are confirmed");
  assert.deepEqual(Object.fromEntries(bots.snapshot().runs.map(run => [run.botId, run.prompt])), { [ids.Nightwatch]: "run the tests", [ids.Scribe]: "write the release notes" });
  // Nor does a button of one bot reach another.
  const other = bots.snapshot().runs.find(run => run.botId === ids.Scribe).id;
  phone.tap(`s:${other}`); phone.tap(`c:${ids.Scribe}`); phone.tap(`q:${ids.Scribe}:mark:0`);
  await until(() => phone.calls.filter(([method]) => method === "answerCallbackQuery").length === 3, "the taps");
  assert.equal(phone.sent().length, 1);
  assert.equal(bots.snapshot().runs.find(run => run.id === other).endedAt, null);
  bots.handle("/bots/ask", { id: ids.Gardener, prompt: "Weed" });
  await step(); await step();
  for (const name of ["Scribe", "Gardener"]) Object.assign(world.sessions.get(name), { status: "idle", epoch: 2, screen: [`⏺ ${name} has finished.`] });
  await step(); await step();
  await until(() => second.sent().length === 2, "Scribe's news");
  assert.match(second.sent()[1].text, /Scribe has finished/);
  assert.equal(phone.sent().length, 1, "news of the others does not come here");
  await telegram.stop();
});

test("a slash command that is not the chat's own goes to the agent", async () => {
  const { bots, telegram, phone, add } = setup();
  add("Nightwatch");
  await telegram.start();
  phone.write("/status");
  await until(() => phone.sent().length === 1, "the status");
  assert.match(phone.sent()[0].text, /Nightwatch<\/b> \(Claude Code\)\nFree/);
  phone.write("/compact keep the plan");
  await until(() => bots.snapshot().runs.length === 1, "the order");
  assert.equal(bots.snapshot().runs[0].prompt, "/compact keep the plan");
  assert.ok(phone.calls.find(([method]) => method === "setMyCommands")[1].commands.some(item => item.command === "status"), "Telegram offers them");
  await telegram.stop();
});

test("the chat all bots shared goes on as that of the bot it looked like", async () => {
  const { telegram, phone, kept, ids, add } = setup({ crew: "Scribe" });
  add("Nightwatch"); add("Scribe");
  await telegram.start();
  assert.deepEqual(Object.keys(kept.links), [ids.Scribe]);
  assert.deepEqual([...kept.tokens], [[ids.Scribe, TOKEN]]);
  phone.write("/status");
  await until(() => phone.sent().length === 1, "it still listens");
  assert.match(phone.sent()[0].text, /Scribe/);
  await telegram.stop();
  // A Keychain that does not answer costs nothing: the next start tries again.
  const locked = setup({ crew: "Scribe", tokens: { read: async () => null, write: async () => assert.fail("nothing to write"), remove: async () => assert.fail("nothing is thrown away") } });
  locked.add("Scribe");
  await locked.telegram.start();
  assert.deepEqual([locked.telegram.status().bots, locked.kept.links], [[], {}]);
  await locked.telegram.stop();
});

test("a deleted bot leaves Telegram, and the others stay", async () => {
  const { bots, telegram, phone, second, kept, ids, add } = setup({ on: ["Nightwatch", "Scribe"] });
  add("Nightwatch"); add("Scribe");
  await telegram.start();
  await bots.handle("/bots/remove", { id: ids.Nightwatch });
  await until(() => phone.sent().length === 1, "the goodbye");
  assert.deepEqual([Object.keys(kept.links), [...kept.tokens.keys()]], [[ids.Scribe], [ids.Scribe]]);
  second.write("/status");
  await until(() => second.sent().length === 1, "Scribe still listens");
  await telegram.stop();
});

async function askedForLeave() {
  const all = setup();
  const id = all.add("Nightwatch");
  await all.telegram.start();
  all.bots.handle("/bots/ask", { id, prompt: "Go" });
  await all.step(); await all.step();
  Object.assign(all.world.sessions.get("Nightwatch"), { epoch: 2, screen: CLAUDE_ASKS });
  await all.step(); await all.step(13000);
  await until(() => all.phone.sent().length === 1, "the question");
  const highlight = (screen, at) => screen.map(line => { const option = /^\s*❯?\s*(\d)\. (.*)$/.exec(line); return option ? ` ${Number(option[1]) === at ? "❯" : " "} ${option[1]}. ${option[2]}` : line; });
  let at = 1;
  all.world.onPress = (session, keys) => { for (const key of keys) { if (key === "Down") at++; if (key === "Up") at--; } session.screen = keys.includes("Enter") ? ["⏺ Going on"] : highlight(CLAUDE_ASKS, at); };
  return { ...all, id };
}

test("a bot that needs leave shows its options, and a tap picks exactly that one", async () => {
  const { bots, telegram, phone, world } = await askedForLeave();
  const asked = phone.sent()[0];
  assert.match(asked.text, /needs you/);
  assert.match(asked.text, /npm test/);
  const rows = asked.reply_markup.inline_keyboard.map(row => row[0]);
  assert.deepEqual(rows.map(item => item.text), ["Yes", "Yes, and don't ask again for npm test", "No, and tell it what to do differently (esc)"]);
  assert.ok(rows.every(item => Buffer.byteLength(item.callback_data) <= 64));
  phone.tap(rows[2].callback_data);
  await until(() => phone.sent().length === 2, "the answer");
  assert.deepEqual(world.pressed, ["Down", "Down", "Enter"]);
  assert.equal(bots.snapshot().runs[0].state, "working");
  // The same button again answers nothing.
  phone.tap(rows[0].callback_data);
  await until(() => phone.calls.filter(([method]) => method === "answerCallbackQuery").length === 2, "the second tap");
  assert.equal(world.pressed.length, 3);
  await telegram.stop();
});

test("a bot that needs its user says so, also when its screen cannot be read just then", async () => {
  const { bots, ids, world, clock, phone, telegram, add } = setup();
  add("Nightwatch");
  await telegram.start();
  bots.handle("/bots/ask", { id: ids.Nightwatch, prompt: "Run the tests" });
  await bots.tick();
  const session = world.sessions.get("Nightwatch");
  Object.assign(session, { epoch: 2, status: "idle", screen: CLAUDE_ASKS });
  world.unreadableAfter = 1;
  for (let turn = 0; turn < 6; turn++) { clock.now += 5000; await bots.tick(); }
  await until(() => phone.sent().some(message => message.text.includes("needs you")), "it needs its user");
  assert.ok(phone.sent().at(-1).reply_markup.inline_keyboard[0][0].callback_data.startsWith("c:"));
  await telegram.stop();
});

test("the next job is told on the clock it is planned on", async () => {
  const { bots, ids, phone, telegram, add } = setup();
  add("Nightwatch");
  await telegram.start();
  bots.handle("/bots/ask", { id: ids.Nightwatch, prompt: "Look around", when: { kind: "weekly", time: "09:00", days: [0, 1, 2, 3, 4, 5, 6], zone: "Pacific/Kiritimati" } });
  phone.write("/status");
  await until(() => phone.sent().some(message => message.text.includes("Next job")), "its status");
  assert.match(phone.sent().at(-1).text, /Next job .*09:00/);
  await telegram.stop();
});

test("an old button never answers a new question, and Enter waits for the highlight", async () => {
  const { telegram, phone, world } = await askedForLeave();
  const data = phone.sent()[0].reply_markup.inline_keyboard[1][0].callback_data;
  world.sessions.get("Nightwatch").screen = CLAUDE_ASKS.map(line => line.replace("npm test", "rm -rf build"));
  phone.tap(data);
  await until(() => phone.calls.some(([method]) => method === "answerCallbackQuery"), "the refusal");
  assert.deepEqual(world.pressed, []);
  world.sessions.get("Nightwatch").screen = CLAUDE_ASKS;
  world.onPress = () => {};
  phone.tap(data);
  await until(() => phone.calls.filter(([method]) => method === "answerCallbackQuery").length === 2, "the second refusal");
  assert.deepEqual(world.pressed, ["Down"]);
  await telegram.stop();
});

test("a stop that waited for this machine to wake does nothing", async () => {
  const { bots, telegram, phone, add } = setup();
  const id = add("Nightwatch");
  bots.handle("/bots/ask", { id, prompt: "Go" });
  await bots.tick();
  await telegram.start();
  phone.write("/stop", { date: Date.now() / 1000 - 3600 });
  await until(() => phone.sent().length === 1, "the note");
  assert.match(phone.sent()[0].text, /nothing was done/);
  assert.equal(bots.snapshot().runs[0].endedAt, null);
  phone.write("/stop");
  await until(() => phone.sent().length === 2, "the stop");
  assert.equal(bots.snapshot().runs[0].state, "stopped");
  await telegram.stop();
});

test("a pasted token belongs to whoever opens the bot with the code", async () => {
  const { telegram, phone, kept, add } = setup({ on: [] });
  const bot = add("Nightwatch"), scribe = add("Scribe");
  await telegram.start();
  await assert.rejects(telegram.connect({ bot, token: "hello" }), /not a bot token/);
  await assert.rejects(telegram.connect({ bot, token: `987654321:${"B".repeat(35)}` }), /does not know this token/);
  await assert.rejects(telegram.connect({ bot: "gone", token: TOKEN }), /no longer there/);
  await telegram.connect({ bot, token: ` ${TOKEN} ` });
  const { url, step, bot: whose } = telegram.status().pairing;
  assert.deepEqual([step, whose], ["start", bot]);
  assert.match(url, /^https:\/\/t\.me\/nightcrew_bot\?start=[\w-]{32}$/);
  assert.equal(kept.tokens.size, 0, "nothing is kept before the owner is known");
  const code = url.split("=")[1];
  phone.write("/start", { from: { id: 66, first_name: "Eve", is_bot: false } });
  phone.write("/start wrong", { from: { id: 66, first_name: "Eve", is_bot: false } });
  phone.write(`/start ${code}`);
  await until(() => telegram.status().bots.length === 1, "connected");
  assert.deepEqual(kept.links[bot].owner, { id: 42, name: "Sam" });
  assert.deepEqual([...kept.tokens], [[bot, TOKEN]]);
  assert.deepEqual(telegram.status().bots[0].face, { on: false, done: true }, "a bot of their own keeps its name and picture");
  assert.ok(!JSON.stringify(kept.links).includes(TOKEN));
  await until(() => telegram.listening(), "listening");
  await assert.rejects(telegram.connect({ bot, token: TOKEN }), /on Telegram already/);
  await assert.rejects(telegram.connect({ bot: scribe, token: TOKEN }), /already belongs to Nightwatch/);
  await telegram.disconnect({ bot });
  assert.deepEqual([kept.links, kept.tokens.size, telegram.status()], [{}, 0, { bots: [], pairing: null, failure: null }]);
  await telegram.stop();
});

test("a Telegram bot has the name and picture of its bot", async () => {
  const { bots, telegram, phone, kept, add } = setup();
  const photo = Buffer.from([0xff, 0xd8, 0xff, 0xe0]).toString("base64");
  const looks = () => phone.calls.filter(([method]) => /^setMy(Name|ProfilePhoto)$/.test(method));
  const id = add("Nightwatch"), scribe = add("Scribe");
  const bot = () => bots.snapshot().bots.find(item => item.id === id);
  const face = () => telegram.status().bots[0].face;
  const wear = (more = {}) => telegram.handle("/telegram/wear", { bot: id, picture: pictureOf(bot()), photo, ...more });
  await telegram.start();
  assert.deepEqual(face(), { on: true, done: false });
  await assert.rejects(wear({ photo: "aGVsbG8=" }), /not a JPEG/);
  await wear();
  assert.deepEqual(looks().map(([method]) => method), ["setMyName", "setMyProfilePhoto"]);
  assert.deepEqual(looks()[0][1], { name: "Nightwatch" });
  assert.deepEqual(looks()[1][1], { photo: { type: "static", photo: "attach://face" } });
  assert.deepEqual(looks()[1][2].face, Buffer.from(photo, "base64"));
  assert.equal(face().done, true);
  // A new name alone leaves the picture as it is.
  bots.handle("/bots/save", { id, name: "Night shift", mascot: bot().mascot, agent: { id: "claude", mode: "default" }, cwd: "/work", memory: "keep" });
  assert.equal(face().done, false);
  await wear({ picture: "an older look" });
  assert.equal(looks().length, 2, "a picture of the one before is not used");
  await wear();
  assert.deepEqual(looks().slice(2).map(([method, params]) => [method, params.name]), [["setMyName", "Night shift"]]);
  telegram.handle("/telegram/face", { bot: id, on: false });
  assert.deepEqual([face(), kept.links[id].face], [{ on: false, done: true }, false]);
  assert.throws(() => telegram.handle("/telegram/face", { bot: scribe, on: true }), /Connect this bot/);
  await telegram.stop();
});

test("a name Telegram refuses for now goes out again by itself, without the window", async () => {
  const waits = [];
  let release = () => {}, refuse = true;
  const { telegram, phone, add, kept, ids } = setup({ wait: (ms) => { waits.push(ms); return new Promise(resolve => { release = resolve; }); } });
  add("Nightwatch");
  const { call } = phone;
  phone.call = async (token, method, ...rest) => { if (method === "setMyName" && refuse) throw new TelegramError("Too Many Requests: retry after 5000", 429, 5000); return call(token, method, ...rest); };
  await telegram.start();
  await until(() => waits.length === 1, "it waits as long as Telegram said");
  assert.equal(waits[0], 5000000);
  assert.match(telegram.status().bots[0].face.problem, /only so often.*goes out again by itself/);
  refuse = false;
  release();
  await until(() => kept.links[ids.Nightwatch].worn.name === "Nightwatch", "the name arrives");
  assert.equal(telegram.status().bots[0].face.problem, undefined);
  await telegram.stop(50);
});

test("a name the user gave it in Telegram is not set again", async () => {
  const { telegram, phone, add, kept, ids } = setup();
  add("Nightwatch");
  const { call } = phone;
  phone.call = async (token, method, ...rest) => (method === "getMyName" ? { name: "Nightwatch" } : call(token, method, ...rest));
  await telegram.start();
  await until(() => kept.links[ids.Nightwatch].worn.name === "Nightwatch", "it is known");
  assert.ok(!phone.calls.some(([method]) => method === "setMyName"));
  await telegram.stop();
});

test("a picture travels to Telegram as a file its parameters point at", async (t) => {
  const asked = [];
  t.mock.method(globalThis, "fetch", async (url, options) => { asked.push([url, options]); return { json: async () => ({ ok: true, result: true }) }; });
  await telegramCall(TOKEN, "setMyProfilePhoto", { photo: { type: "static", photo: "attach://face" } }, { files: { face: Buffer.from([1, 2, 3]) } });
  await telegramCall(TOKEN, "setMyName", { name: "Nightwatch" });
  const [[url, { body, headers }], [, plain]] = asked;
  assert.ok(url.endsWith("/setMyProfilePhoto"));
  assert.equal(headers, undefined, "the form names its own boundary");
  assert.deepEqual(JSON.parse(body.get("photo")), { type: "static", photo: "attach://face" });
  assert.deepEqual([...new Uint8Array(await body.get("face").arrayBuffer())], [1, 2, 3]);
  assert.equal(plain.body, '{"name":"Nightwatch"}');
});

test("the background worker stays while Telegram is connected", async () => {
  const { bots, telegram, clock, add } = setup();
  add("Nightwatch");
  await telegram.start();
  let pauses = 0;
  const next = await workThrough(bots, { listening: telegram.listening, ended: () => pauses === 5, pause: async () => { pauses++; }, now: () => clock.now });
  assert.equal(pauses, 5);
  assert.equal(next, null);
  await telegram.stop();
  assert.equal(telegram.listening(), false);
});

// ------------------------------------------------------------------ the relay

async function withRelay(work) {
  const asked = [];
  const relay = createRelay({
    token: "manager", holdMs: 60, log: () => {},
    request: async (url, { body }) => {
      const method = url.split("/").at(-1), params = JSON.parse(body);
      asked.push([method, params]);
      if (method === "getUpdates") await new Promise(resolve => setTimeout(resolve, 20));
      const result = { getMe: { username: "pzzacode_bot", can_manage_bots: true }, getUpdates: [], getManagedBotToken: TOKEN }[method] ?? true;
      return { json: async () => ({ ok: true, result }) };
    },
  });
  await new Promise(resolve => relay.server.listen(0, "127.0.0.1", resolve));
  const running = relay.start();
  try { await work({ relay, asked, address: `http://127.0.0.1:${relay.server.address().port}` }); }
  finally { relay.stop(); await running; }
}
const start = (code, from = OWNER) => ({ message: { message_id: 1, from, chat: { id: from.id, type: "private" }, date: Date.now() / 1000, text: `/start ${code}` } });
const made = (from = OWNER) => ({ message: { message_id: 2, from, chat: { id: from.id, type: "private" }, date: Date.now() / 1000, managed_bot_created: { bot: { id: 777 } } } });

test("one click: the manager makes the bot and its token reaches this PzzaCode once", async () => {
  await withRelay(async ({ relay, asked, address }) => {
    await until(() => asked.some(([method]) => method === "getUpdates"), "the manager is up");
    const { telegram, phone, kept, add } = setup({ on: [], relay: address });
    const bot = add("Nightwatch");
    await telegram.start();
    await telegram.connect({ bot });
    const first = telegram.status().pairing;
    assert.equal(first.step, "create");
    const code = first.url.split("start=")[1];
    assert.equal(first.check, checkWord(code));
    await relay.onUpdate(start(code));
    const offer = asked.findLast(([method]) => method === "sendMessage")[1];
    assert.ok(offer.text.includes(first.check), "both show the same letters");
    assert.match(offer.reply_markup.keyboard[0][0].request_managed_bot.suggested_username, /^nightwatch_[0-9a-f]{8}_bot$/);
    assert.equal(offer.reply_markup.keyboard[0][0].request_managed_bot.suggested_name, "Nightwatch");
    // Someone else with the same link gets nothing.
    await relay.onUpdate(start(code, { ...OWNER, id: 66 }));
    await relay.onUpdate(made({ ...OWNER, id: 66 }));
    assert.ok(!asked.some(([method]) => method === "getManagedBotToken"));
    await relay.onUpdate(made());
    assert.deepEqual(asked.find(([method]) => method === "setManagedBotAccessSettings")[1], { user_id: 777, is_access_restricted: true });
    await until(() => telegram.status().pairing?.step === "start", "the token arrived");
    phone.write(`/start ${telegram.status().pairing.url.split("start=")[1]}`);
    await until(() => telegram.status().bots.length === 1, "connected");
    assert.equal(kept.tokens.get(bot), TOKEN);
    await telegram.stop();
  });
});

test("the relay gives a token only to the secret behind the code, and forgets it", async () => {
  await withRelay(async ({ relay, asked, address }) => {
    const { createHash, randomBytes } = await import("node:crypto");
    const secret = randomBytes(32).toString("base64url");
    const code = createHash("sha256").update(secret).digest("base64url");
    const claim = (key, method = "GET") => fetch(`${address}/claim`, { method, headers: { Authorization: `Bearer ${key}` } });
    const offer = (name) => fetch(`${address}/claim`, { method: "POST", headers: { Authorization: `Bearer ${secret}` }, body: JSON.stringify({ name }) });
    const asks = () => asked.findLast(([method]) => method === "sendMessage")[1].reply_markup.keyboard[0][0].request_managed_bot;
    assert.equal((await offer(7)).status, 400);
    await relay.onUpdate(start(code));
    assert.match(asks().suggested_username, /^pzzacode_[0-9a-f]{8}_bot$/, "an app that gives no name gets the old one");
    assert.equal((await offer(" 2 Zo\u00eb's very long night shift helper \n")).status, 204);
    await relay.onUpdate(start(code));
    assert.equal(asks().suggested_name, "2 Zo\u00eb's very long night shift helper");
    assert.match(asks().suggested_username, /^zoe_s_very_long_nig_[0-9a-f]{8}_bot$/);
    assert.equal((await claim(secret)).status, 204);
    await relay.onUpdate(made());
    assert.equal((await claim(code)).status, 204, "the code from the link is not the secret");
    assert.equal((await claim("short")).status, 401);
    assert.deepEqual(await (await claim(secret)).json(), { token: TOKEN });
    assert.equal((await claim(secret, "DELETE")).status, 204);
    assert.equal((await claim(secret)).status, 204);
  });
});

// ------------------------------------------------------------------ pieces

test("choices are read from a screen only when one pick answers them", () => {
  const asked = readChoices(CLAUDE_ASKS);
  assert.equal(asked.selected, 0);
  assert.equal(asked.options.length, 3);
  assert.deepEqual(readChoices(["Run it?", "  Yes", "› No"]), { kind: "list", options: ["Yes", "No"], selected: 1, question: ["Run it?"], start: 0 });
  assert.equal(readChoices(["Apply the edit? (y/n)"]).kind, "letter");
  assert.equal(readChoices(["Pick any", "❯ 1. [ ] Yes", "  2. [ ] No", "Enter to select"]), null);
  assert.equal(readChoices(["> yes, do that", "⏺ Done."]), null);
  // Moving down to "No" is still the same question.
  assert.ok(screenAsks([" Do you want to proceed?", "   1. Yes", " ❯ 2. No"]));
  // An older list further up is not the one that takes the keys.
  assert.deepEqual(readChoices(["1. Alpha", "2. Beta", "Which one?", "❯ 1. Yes", "     runs it now", "  2. No"]).options, ["Yes", "No"]);
});

test("the token stays off the command line and out of the link file", async () => {
  const ran = [];
  let stored = "";
  const tokens = createTokenStore({ platform: "darwin", account: "/Users/dev/.config/pzzacode", security: async (args, input) => { ran.push(args.join(" ")); if (input) stored = /-w "([^"]+)"/.exec(input)[1]; return `${stored}\n`; } });
  await tokens.write("bot-1", TOKEN);
  assert.equal(await tokens.read("bot-1"), TOKEN);
  assert.ok(ran.at(-1).includes("/Users/dev/.config/pzzacode#bot-1"));
  await tokens.read(null);
  assert.match(ran.at(-1), /pzzacode -w$/);
  assert.ok(ran.every(line => !line.includes(TOKEN)));
  await assert.rejects(tokens.write("bot-1", '1" -w "x'));
  await assert.rejects(tokens.write('a" -w "x', TOKEN));
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "pzza-telegram-"));
  const file = createTokenStore({ platform: "linux", file: path.join(folder, "telegram-token") });
  await file.write("bot-1", TOKEN);
  assert.deepEqual([await file.read("bot-1"), await file.read("bot-2")], [TOKEN, null]);
  assert.equal(fs.statSync(path.join(folder, "telegram-token-bot-1")).mode & 0o777, 0o600);
  const store = createLinkStore(path.join(folder, "telegram.json"));
  const link = { username: "nightcrew_bot", owner: { id: 42, name: "Sam" }, offset: 9, face: true, worn: { name: "Scribe", picture: null } };
  store.save({ "bot-1": link });
  assert.deepEqual(store.load(), { links: { "bot-1": link }, crew: null });
  store.save({});
  assert.deepEqual(store.load(), { links: {}, crew: null });
  // As 0.3.30 left it.
  fs.writeFileSync(path.join(folder, "telegram.json"), JSON.stringify({ ...link, face: "bot-2", talk: null, about: [[1, "bot-2"]] }));
  assert.deepEqual(store.load(), { links: {}, crew: { bot: "bot-2", link } });
  fs.rmSync(folder, { recursive: true });
});

test("a question reads like a message: whole sentences, the question in bold, its command in a block", () => {
  const screen = [
    "⏺ I read the drafts. They are ready.", "", "─".repeat(60), " Bash command", "", "   git push origin main", "   Push the finished drafts", "",
    " This command publishes the branch and everyone who follows", " the repository can read it from then on.", "", " Do you want to proceed?", " ❯ 1. Yes", "   2. No",
  ];
  const { question, start } = readChoices(screen);
  const text = questionHtml(question.join("\n"), 2000);
  assert.ok(!text.includes("⏺") && !text.includes("drafts. They"), "what it said before is not part of the question");
  assert.ok(text.includes("<pre>git push origin main\nPush the finished drafts</pre>"), text);
  assert.ok(text.includes("everyone who follows the repository can read it"), text);
  assert.ok(text.endsWith("<b>Do you want to proceed?</b>"), text);
  assert.ok(start >= 2);
});

test("a long text is never cut through a character", () => {
  for (const max of [20, 21, 22, 23]) {
    assert.ok(cut("🍕".repeat(40), max).isWellFormed(), `end at ${max}`);
    assert.ok(cutStart("🍕".repeat(40), max).isWellFormed(), `start at ${max}`);
    assert.ok(replyHtml([{ fixed: false, text: "🍕".repeat(40) }], max).isWellFormed());
  }
  assert.equal(cut("short", 20), "short");
  assert.equal(cut("0123456789", 5), "0123…");
  assert.equal(cutStart("0123456789", 5), "…6789");
});

test("text from a terminal never becomes markup, and a long reply folds", () => {
  assert.equal(replyHtml([{ fixed: false, text: "a <b> & c" }, { fixed: true, text: "<x>" }], 100), "a &lt;b&gt; &amp; c\n\n<pre>&lt;x&gt;</pre>");
  assert.ok(questionHtml("Delete <script>?", 100).includes("<b>Delete &lt;script&gt;?</b>"));
  assert.match(replyHtml([{ fixed: false, text: "word ".repeat(500) }], 3000), /^<blockquote expandable>[^]*<\/blockquote>$/);
  assert.ok(replyHtml([{ fixed: false, text: "x".repeat(9000) }], 3200).length < 3300);
});

test("an answered question says so where it stands", async () => {
  const { telegram, phone } = await askedForLeave();
  const asked = phone.sent()[0];
  phone.tap(asked.reply_markup.inline_keyboard[0][0].callback_data, { message: { text: "Nightwatch needs you\nDo you want to proceed?", entities: [{ type: "bold", offset: 0, length: 10 }] } });
  await until(() => phone.calls.some(([method]) => method === "editMessageText"), "the note");
  const [, edited] = phone.calls.find(([method]) => method === "editMessageText");
  assert.equal(edited.message_id, 7);
  assert.match(edited.text, /You answered: Yes/);
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(phone.sent().length, 1, "no second message");
  await telegram.stop();
});
