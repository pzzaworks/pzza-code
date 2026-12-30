import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pictureOf } from "../lib/bot-mascots.js";
import { readChoices, screenAsks } from "../lib/bot-terminal.js";
import { createBots } from "../lib/bots.js";
import { workThrough } from "../lib/bots-service.js";
import { questionHtml, replyHtml } from "../lib/telegram-text.js";
import { checkWord, createLinkStore, createTelegram } from "../lib/telegram.js";
import { createTokenStore, telegramCall, TelegramError } from "../lib/telegram-api.js";
import { createRelay } from "../../telegram-relay/relay.js";

const TOKEN = `123456789:${"A".repeat(35)}`;
const OWNER = { id: 42, first_name: "Sam", is_bot: false };
const CLAUDE_ASKS = ["⏺ Bash(npm test)", "", " Bash command", "   npm test", " Do you want to proceed?", " ❯ 1. Yes", "   2. Yes, and don't ask again for npm test", "   3. No, and tell it what to do differently (esc)", "", " Esc to cancel"];
const until = async (check, what) => { for (let turn = 0; turn < 400; turn++) { if (check()) return; await new Promise(resolve => setTimeout(resolve, 5)); } assert.fail(`never happened: ${what}`); };

/** Telegram as one bot sees it: updates to hand out, and every call made. */
function fakeTelegram() {
  const calls = [], queue = [];
  let next = 1, wake = () => {};
  const call = async (token, method, params = {}, { signal, files } = {}) => {
    if (token !== TOKEN) throw new TelegramError("Unauthorized", 401);
    if (method !== "getUpdates") calls.push([method, params, files]);
    if (method === "getMe") return { id: 1, username: "nightcrew_bot" };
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

function setup({ saved = { username: "nightcrew_bot", owner: { id: 42, name: "Sam" }, offset: 0, talk: null, about: [] }, ...options } = {}) {
  const world = { sessions: new Map(), pressed: [], pasted: [], onPress: () => {} };
  const device = {
    create: async (body) => { world.sessions.set(body.name, { epoch: 1, status: "busy", screen: ["ready"] }); return { agentStarted: true }; },
    close: async (name) => { world.sessions.delete(name); },
    activity: async () => [...world.sessions].map(([session, item]) => ({ session, active: true, command: "claude", launch: { status: item.status } })),
    output: async () => [...world.sessions].map(([session, item]) => ({ session, window: 0, activity: item.epoch, command: "claude" })),
    paste: async (_host, name, text) => { world.pasted.push([name, text]); },
    screen: async (_host, name) => world.sessions.get(name).screen,
    interrupt: async () => {},
    press: async (_host, name, keys) => { world.pressed.push(...keys); world.onPress(world.sessions.get(name), keys); },
  };
  const clock = { now: Date.now() };
  let telegram;
  const bots = createBots({ store: { load: () => ({ bots: [], jobs: [], runs: [] }), save: () => {} }, device, now: () => clock.now, log: () => {}, onNews: (item) => telegram.news(item), settleScreen: async () => {} });
  const phone = fakeTelegram();
  const kept = { link: saved, token: saved ? TOKEN : null };
  telegram = createTelegram({
    bots, call: phone.call, log: () => {}, wait: () => new Promise(resolve => setTimeout(resolve, 5)),
    store: { load: () => kept.link && structuredClone(kept.link), save: (link) => { kept.link = link && structuredClone(link); } },
    tokens: { read: async () => kept.token, write: async (token) => { kept.token = token; }, remove: async () => { kept.token = null; } }, ...options,
  });
  const add = (name) => bots.handle("/bots/save", { name, agent: { id: "claude", mode: "default" }, cwd: "/work", memory: "keep" }).id;
  const step = async (ms = 4000) => { clock.now += ms; await bots.tick(); };
  return { bots, telegram, phone, world, kept, clock, add, step };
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
  // A reply to a bot's message goes to that bot.
  phone.write("now lint", { reply_to_message: { message_id: 1000 + phone.calls.findIndex(([, params]) => params === news) + 1 } });
  await until(() => bots.snapshot().runs.length === 2, "the reply became an order");
  assert.equal(bots.snapshot().runs[1].prompt, "now lint");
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

test("without a name the order goes to whoever is picked", async () => {
  const { bots, telegram, phone, add } = setup();
  add("Nightwatch"); const scribe = add("Scribe");
  await telegram.start();
  phone.write("write the release notes");
  await until(() => phone.sent().length === 1, "the question");
  assert.deepEqual(phone.sent()[0].reply_markup.inline_keyboard.map(row => row[0].text), ["Nightwatch", "Scribe"]);
  phone.tap(`k:${scribe}`, { message: { reply_to_message: { message_id: 3, text: "write the release notes" } } });
  await until(() => bots.snapshot().runs.length === 1, "the order");
  assert.equal(bots.snapshot().runs[0].botId, scribe);
  phone.write("and the changelog");
  await until(() => bots.snapshot().runs.length === 2, "it stays with that bot");
  assert.equal(bots.snapshot().runs[1].botId, scribe);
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
  const { telegram, phone, kept, add } = setup({ saved: null });
  add("Nightwatch");
  await telegram.start();
  await assert.rejects(telegram.connect({ token: "hello" }), /not a bot token/);
  await assert.rejects(telegram.connect({ token: `987654321:${"B".repeat(35)}` }), /does not know this token/);
  await telegram.connect({ token: ` ${TOKEN} ` });
  const { url, step } = telegram.status();
  assert.equal(step, "start");
  assert.match(url, /^https:\/\/t\.me\/nightcrew_bot\?start=[\w-]{32}$/);
  assert.equal(kept.token, null, "nothing is kept before the owner is known");
  const code = url.split("=")[1];
  phone.write("/start", { from: { id: 66, first_name: "Eve", is_bot: false } });
  phone.write("/start wrong", { from: { id: 66, first_name: "Eve", is_bot: false } });
  phone.write(`/start ${code}`);
  await until(() => telegram.status().state === "on", "connected");
  assert.deepEqual(kept.link.owner, { id: 42, name: "Sam" });
  assert.equal(kept.token, TOKEN);
  assert.deepEqual(telegram.status().face, { bot: null, done: true }, "a bot of their own keeps its name and picture");
  assert.ok(!JSON.stringify(kept.link).includes(TOKEN));
  await until(() => telegram.listening(), "listening");
  await telegram.disconnect();
  assert.equal(kept.link, null);
  assert.equal(kept.token, null);
  assert.equal(telegram.status().state, "off");
  await telegram.stop();
});

test("the Telegram bot has the name and picture of the bot picked for it", async () => {
  const { bots, telegram, phone, kept, add } = setup();
  const photo = Buffer.from([0xff, 0xd8, 0xff, 0xe0]).toString("base64");
  const looks = () => phone.calls.filter(([method]) => /^setMy(Name|ProfilePhoto)$/.test(method));
  const first = add("Nightwatch"), second = add("Scribe");
  const bot = (id) => bots.snapshot().bots.find(item => item.id === id);
  await telegram.start();
  assert.deepEqual(telegram.status().face, { bot: first, done: false }, "the first bot unless another is picked");
  await assert.rejects(telegram.wearFace({ bot: first, picture: pictureOf(bot(first)), photo: "aGVsbG8=" }), /not a JPEG/);
  await telegram.wearFace({ bot: first, picture: pictureOf(bot(first)), photo });
  assert.deepEqual(looks().map(([method]) => method), ["setMyName", "setMyProfilePhoto"]);
  assert.deepEqual(looks()[0][1], { name: "Nightwatch" });
  assert.deepEqual(looks()[1][1], { photo: { type: "static", photo: "attach://face" } });
  assert.deepEqual(looks()[1][2].face, Buffer.from(photo, "base64"));
  assert.equal(telegram.status().face.done, true);
  // A new name alone leaves the picture as it is.
  bots.handle("/bots/save", { id: first, name: "Night shift", mascot: bot(first).mascot, agent: { id: "claude", mode: "default" }, cwd: "/work", memory: "keep" });
  assert.equal(telegram.status().face.done, false);
  await telegram.wearFace({ bot: first, picture: pictureOf(bot(first)), photo });
  assert.deepEqual(looks().slice(2).map(([method, params]) => [method, params.name]), [["setMyName", "Night shift"]]);
  telegram.pickFace({ bot: second });
  await telegram.wearFace({ bot: first, picture: pictureOf(bot(first)), photo });
  assert.equal(looks().length, 3, "a picture of the one before is not used");
  assert.deepEqual(telegram.status().face, { bot: second, done: false });
  assert.throws(() => telegram.pickFace({ bot: "gone" }), /no longer there/);
  telegram.pickFace({ bot: null });
  assert.deepEqual(telegram.status().face, { bot: null, done: true });
  assert.equal(kept.link.face, null);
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
  const { bots, telegram, clock } = setup();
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
    const { telegram, phone, kept } = setup({ saved: null, relay: address });
    await telegram.start();
    await telegram.connect({});
    const first = telegram.status();
    assert.equal(first.step, "create");
    const code = first.url.split("start=")[1];
    assert.equal(first.check, checkWord(code));
    await relay.onUpdate(start(code));
    const offer = asked.findLast(([method]) => method === "sendMessage")[1];
    assert.ok(offer.text.includes(first.check), "both show the same letters");
    assert.match(offer.reply_markup.keyboard[0][0].request_managed_bot.suggested_username, /^pzzacode_[0-9a-f]{8}_bot$/);
    // Someone else with the same link gets nothing.
    await relay.onUpdate(start(code, { ...OWNER, id: 66 }));
    await relay.onUpdate(made({ ...OWNER, id: 66 }));
    assert.ok(!asked.some(([method]) => method === "getManagedBotToken"));
    await relay.onUpdate(made());
    assert.deepEqual(asked.find(([method]) => method === "setManagedBotAccessSettings")[1], { user_id: 777, is_access_restricted: true });
    await until(() => telegram.status().step === "start", "the token arrived");
    phone.write(`/start ${telegram.status().url.split("start=")[1]}`);
    await until(() => telegram.status().state === "on", "connected");
    assert.equal(kept.token, TOKEN);
    await telegram.stop();
  });
});

test("the relay gives a token only to the secret behind the code, and forgets it", async () => {
  await withRelay(async ({ relay, address }) => {
    const { createHash, randomBytes } = await import("node:crypto");
    const secret = randomBytes(32).toString("base64url");
    const code = createHash("sha256").update(secret).digest("base64url");
    const claim = (key, method = "GET") => fetch(`${address}/claim`, { method, headers: { Authorization: `Bearer ${key}` } });
    await relay.onUpdate(start(code));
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
  await tokens.write(TOKEN);
  assert.equal(await tokens.read(), TOKEN);
  assert.ok(ran.every(line => !line.includes(TOKEN)));
  await assert.rejects(tokens.write('1" -w "x'));
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "pzza-telegram-"));
  const file = createTokenStore({ platform: "linux", file: path.join(folder, "telegram-token") });
  await file.write(TOKEN);
  assert.equal(fs.statSync(path.join(folder, "telegram-token")).mode & 0o777, 0o600);
  const store = createLinkStore(path.join(folder, "telegram.json"));
  store.save({ username: "nightcrew_bot", owner: { id: 42, name: "Sam" }, offset: 9, talk: null, about: [[1, "a"]] });
  assert.equal(store.load().offset, 9);
  store.save(null);
  assert.equal(store.load(), null);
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
