import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import { createBotHomes } from "../lib/bot-homes.js";
import { createBots } from "../lib/bots.js";
import { createTelegram } from "../lib/telegram.js";

const TOKEN = `123456789:${"A".repeat(35)}`;
const HOUR = 3600000;
const until = async (done, what) => { for (let tries = 0; tries < 400; tries++) { if (done()) return; await new Promise(resolve => setTimeout(resolve, 5)); } assert.fail(`never: ${what}`); };

/** One device's agent, with the sessions of the device both of them reach. */
function agent(clock, sessions, { host = "", request = async () => { throw new Error("nobody there"); } } = {}) {
  const world = { calls: [], copied: [], listening: new Set(), said: [], saved: { bots: [], jobs: [], runs: [] }, homes: {} };
  const device = {
    create: async (body) => { world.calls.push(["create", body.host, body]); sessions.set(body.name, { status: "idle", epoch: 1, screen: ["ready"] }); return { agentStarted: true }; },
    close: async (name) => { world.calls.push(["close", name]); sessions.delete(name); },
    activity: async () => [...sessions].map(([session, item]) => ({ session, active: true, command: "claude", launch: { status: item.status } })),
    output: async () => [...sessions].map(([session, item]) => ({ session, window: 0, activity: item.epoch, command: "claude" })),
    paste: async (_host, name, text) => { world.calls.push(["paste", name, text]); Object.assign(sessions.get(name), { status: "busy", epoch: sessions.get(name).epoch + 1 }); },
    screen: async (_host, name) => sessions.get(name).screen, interrupt: async () => {}, press: async () => {},
    extensions: async (_host, list) => Object.fromEntries(list.map(bot => [bot.id, "one"])),
    conversation: async () => { throw new Error("no store"); },
  };
  const files = { takeAlong: async (to, _id, list) => { world.copied.push([to, list]); }, bringBack: async () => 0 };
  const links = { value: {} }, tokens = new Map();
  const bots = createBots({ store: { load: () => world.saved, save: () => {} }, device, files, around: { folder: async () => null, extensions: async () => ({ keyed: [], failed: [] }), memory: async () => null }, now: () => clock.now, log: () => {}, browserHere: () => host !== "", pause: async () => {}, settleScreen: async () => {} });
  const telegram = createTelegram({
    bots, log: () => {}, wait: () => new Promise(resolve => setTimeout(resolve, 2)),
    store: { load: () => ({ links: structuredClone(links.value), crew: null }), save: (value) => { links.value = structuredClone(value); } },
    tokens: { read: async (bot) => tokens.get(bot) ?? null, write: async (bot, token) => { tokens.set(bot, token); }, remove: async (bot) => { tokens.delete(bot); } },
    call: async (_token, method, body, { signal } = {}) => {
      if (method === "sendMessage") { world.said.push(body.text); return {}; }
      if (method !== "getUpdates") return {};
      world.listening.add(signal);
      return new Promise((_, reject) => signal.addEventListener("abort", () => { world.listening.delete(signal); reject(new Error("aborted")); }));
    },
  });
  const homes = createBotHomes({ bots, telegram, request, files, now: () => clock.now, log: () => {}, store: { load: () => world.homes, save: (value) => { world.homes = structuredClone(value); } } });
  const call = (route, body) => homes.answer(body ? "POST" : "GET", new URL(route, "http://x"), async () => structuredClone(body));
  return { world, bots, telegram, homes, call, links, tokens };
}

/** This device and "box", whose agent answers unless `net` says otherwise. */
function pair() {
  const clock = { now: Date.parse("2026-12-30T08:00Z") }, sessions = new Map(), net = { down: false, loseAnswerOf: null, old: false };
  const box = agent(clock, sessions);
  const here = agent(clock, sessions, {
    host: "box",
    request: async (host, endpoint, { body } = {}) => {
      assert.equal(host, "box");
      if (net.down) throw new Error("unreachable");
      if (net.old) throw Object.assign(new Error("no"), { status: 404, detail: "not found" });
      let value;
      try { value = await box.call(endpoint, body); }
      catch (error) { throw Object.assign(new Error("no"), { status: error.status ?? 503, detail: error.message }); }
      if (net.loseAnswerOf === endpoint) { net.loseAnswerOf = null; throw new Error("cut off"); }
      return structuredClone(value);
    },
  });
  const add = async (extra = {}) => (await here.call("/bots/save", { name: "Nightwatch", agent: { id: "claude", mode: "default" }, host: "box", home: "box", cwd: "~/work", memory: "keep", ...extra })).id;
  /** Time passes: both engines take a step and this device looks after moves. */
  const step = async (ms = 6000) => { clock.now += ms; await here.bots.tick(); await new Promise(resolve => setTimeout(resolve, 5)); await box.bots.tick(); await here.homes.look(); };
  const owners = (id) => [here, box].map(side => side.bots.snapshot().bots.some(bot => bot.id === id && !bot.away));
  const shown = async () => (await here.call("/bots")).bots;
  return { clock, sessions, net, box, here, add, step, owners, shown };
}
const connected = async ({ here }, id) => { here.links.value = { [id]: { username: "nightcrew_bot", owner: { id: 42, name: "Sam" }, offset: 7, face: true, worn: {} } }; here.tokens.set(id, TOKEN); await here.telegram.start(); };

test("a bot moves in with all it has, and its old device does nothing more", async () => {
  const both = pair(), { here, box, add, step, owners, shown, sessions } = both;
  const id = await add({ files: ["~/drafts"] });
  const { jobId } = await here.call("/bots/ask", { id, prompt: "Look around", when: { kind: "weekly", time: "09:00", days: [0, 1, 2, 3, 4, 5, 6] } });
  await connected(both, id);
  assert.match((await shown())[0].waits, /getting ready|about to move/);
  await step(); await step();
  assert.deepEqual(owners(id), [false, true]);
  const [bot] = await shown();
  assert.deepEqual([bot.host, bot.home, bot.session, bot.waits, bot.setup], ["box", "box", "Nightwatch", null, null]);
  assert.ok(sessions.has("Nightwatch"), "its session goes on");
  assert.ok(!here.world.calls.some(([kind]) => kind === "close"));
  const own = box.bots.snapshot();
  assert.equal(own.bots[0].host, "", "to its new home it is a bot like any other");
  assert.deepEqual([own.jobs[0].id, own.jobs[0].when.zone], [jobId, Intl.DateTimeFormat().resolvedOptions().timeZone], "its times stay those of the old clock");
  assert.deepEqual(here.world.copied.at(-1), ["box", ["~/drafts"]]);
  assert.deepEqual([here.links.value, here.tokens.size, box.tokens.get(id), box.links.value[id].offset], [{}, 0, TOKEN, 7]);
  assert.deepEqual([here.world.listening.size, box.world.listening.size], [0, 1], "only one listens");
  assert.deepEqual(here.world.said, [], "Telegram hears nothing of it");
  assert.equal((await here.call("/telegram")).bots[0].bot, id);
  await Promise.all([here, box].map(side => side.telegram.stop()));
});

test("what is asked here is done there, also while this device sleeps", async () => {
  const both = pair(), { here, box, add, step, clock, sessions, shown } = both;
  const id = await add();
  await step(); await step();
  await here.call("/bots/ask", { id, prompt: "Run the tests" });
  await box.bots.tick(); await box.bots.tick();
  assert.deepEqual(box.world.calls.at(-1).slice(0, 1), ["paste"]);
  Object.assign(sessions.get("Nightwatch"), { status: "idle", epoch: 9, screen: ["⏺ Done."] });
  // Nobody here: only the other device's engine goes on.
  for (let i = 0; i < 4; i++) { clock.now += 4000; await box.bots.tick(); }
  await step();
  // The list is answered at once and read again behind it.
  await here.call("/bots");
  await new Promise(resolve => setTimeout(resolve, 5));
  const { runs } = await here.call("/bots");
  assert.deepEqual([runs[0].prompt, runs[0].state], ["Run the tests", "done"]);
  assert.equal((await here.call("/bots/history", {})).runs[0].ask, "Run the tests");
  assert.deepEqual((await here.call("/bots/output", { id: runs[0].id })).reply.map(part => part.text), ["Done."]);
  await here.call("/bots/pause", { id, paused: true });
  assert.equal((await shown())[0].paused, true);
  await assert.rejects(add({ host: "", home: "", cwd: "/work" }), /already a bot called Nightwatch/);
});

test("an answer that got lost never leaves a bot in two places, or in none", async () => {
  for (const down of [false, true]) {
    const both = pair(), { here, add, step, owners, net } = both;
    const id = await add();
    await here.bots.tick(); await new Promise(resolve => setTimeout(resolve, 5));
    // The new home took it in and the answer was cut off, or it never heard of it.
    if (down) net.down = true; else net.loseAnswerOf = "/bots/adopt";
    await step();
    assert.deepEqual(owners(id), [false, !down], "nobody works on it until that is known");
    await assert.rejects(here.call("/bots/ask", { id, prompt: "Now" }), /moving to another device/);
    await step();
    assert.deepEqual(owners(id), [false, !down]);
    net.down = false;
    await step(HOUR); await step(HOUR);
    assert.deepEqual(owners(id), [false, true]);
  }
});

test("a device that cannot have it says why, and the bot stays", async () => {
  const both = pair(), { add, step, owners, shown, net } = both;
  const id = await add();
  net.old = true;
  await step(); await step();
  assert.deepEqual(owners(id), [true, false]);
  assert.match((await shown())[0].waits, /too old for this/);
});

test("a bot whose Telegram chat cannot move stays whole in one place", async () => {
  const both = pair(), { here, box, add, step, owners, shown } = both;
  const id = await add();
  await connected(both, id);
  const keepThere = box.tokens.set;
  box.tokens.set = () => { throw new Error("The bot's token could not be kept in the Keychain."); };
  await step(); await step();
  assert.deepEqual(owners(id), [true, false], "it works here only");
  assert.match((await shown())[0].waits, /could not be kept in the Keychain/);
  await until(() => here.world.listening.size === 1 && box.world.listening.size === 0, "Telegram is heard here");
  box.tokens.set = keepThere;
  await step(HOUR); await step();
  assert.deepEqual(owners(id), [false, true], "and it moves once that works");
  // The same on the way back.
  here.tokens.set = () => { throw new Error("The bot's token could not be kept in the Keychain."); };
  await assert.rejects(add({ id, home: "" }), /could not be kept in the Keychain/);
  assert.deepEqual(owners(id), [false, true]);
  await Promise.all([here, box].map(side => side.telegram.stop()));
});

test("a device out of reach leaves its bots on the list as they were", async () => {
  const both = pair(), { here, add, step, clock, net, shown } = both;
  const id = await add();
  await step(); await step();
  net.down = true;
  clock.now += 5000;
  await shown();
  await new Promise(resolve => setTimeout(resolve, 5));
  const [bot] = await shown();
  assert.deepEqual([bot.id, bot.setup.state], [id, "offline"]);
  assert.match(bot.setup.note, /box does not answer/);
  await assert.rejects(here.call("/bots/ask", { id, prompt: "Now" }), /box does not answer/);
  assert.equal(here.world.homes.box.bots[0].id, id, "and is known after a restart");
});

test("a bot comes back with what it did, and an edit there stays there", async () => {
  const both = pair(), { here, box, add, step, owners, shown, net } = both;
  const id = await add();
  await connected(both, id);
  await step(); await step();
  await add({ id, brief: "Never push.", files: ["~/notes"] });
  assert.deepEqual([box.bots.snapshot().bots[0].brief, owners(id)], ["Never push.", [false, true]]);
  assert.deepEqual(here.world.copied.at(-1), ["box", ["~/notes"]]);
  await add({ id, brief: "Never push.", files: ["~/notes"], reads: [`${os.homedir()}/style.md`] });
  assert.deepEqual([here.world.copied.at(-1), box.bots.snapshot().bots[0].reads], [["box", ["~/style.md"]], ["~/style.md"]], "its files go there with the edit");
  net.loseAnswerOf = "/bots/drop";
  await add({ id, home: "", brief: "Never push.", files: ["~/notes"] });
  assert.deepEqual(owners(id), [true, false]);
  assert.deepEqual([(await shown())[0].host, (await shown())[0].home], ["box", ""], "it still works there");
  assert.deepEqual([here.tokens.get(id), box.tokens.size], [TOKEN, 0]);
  await until(() => here.world.listening.size === 1 && box.world.listening.size === 0, "Telegram is heard here again");
  await step(HOUR);
  assert.equal(box.bots.snapshot().bots.length, 0);
  assert.deepEqual(here.world.homes, {}, "nobody lives there any more");
  await Promise.all([here, box].map(side => side.telegram.stop()));
});

test("a bot at work is not moved", async () => {
  const both = pair(), { here, add, step, owners } = both;
  const id = await add({ home: "" });
  await step();
  await here.call("/bots/ask", { id, prompt: "Run the tests" });
  await here.bots.tick();
  await add({ id });
  await step();
  assert.deepEqual(owners(id), [true, false]);
  await assert.rejects(here.call("/bots/release", { id }), /cannot move yet\. It is still at work/);
  await assert.rejects(add({ id, host: "", home: "box" }), /only live on this device or on the one it works on/);
});
