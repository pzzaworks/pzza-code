import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { agentLastWords, agentReply } from "../lib/agent-last-words.js";
import { BOT_MASCOTS, SOFT_COLORS, freeLook } from "../lib/bot-mascots.js";
import { nextBotRun, readBotSchedule, wallMoment, wallTime } from "../lib/bot-schedule.js";
import { pasteScript, pasteText, screenAsks } from "../lib/bot-terminal.js";
import { newsLine, workThrough } from "../lib/bots-service.js";
import { BOT_LIMITS, botMessage, botSessionName, createBots, createBotStore } from "../lib/bots.js";

const at = (year, month, day, hour = 0, minute = 0) => new Date(year, month - 1, day, hour, minute).getTime();
const MINUTE = 60000;

// ------------------------------------------------------------------ schedule

test("schedules accept only their own shape", () => {
  assert.deepEqual(readBotSchedule({ kind: "weekly", time: "09:00", days: [5, 1, 1] }), { kind: "weekly", time: "09:00", days: [1, 5] });
  for (const bad of [null, {}, { kind: "weekly", time: "24:00", days: [1] }, { kind: "weekly", time: "09:00", days: [] }, { kind: "weekly", time: "09:00", days: [7] },
    { kind: "every", minutes: 4 }, { kind: "every", minutes: 5.5 }, { kind: "once", at: "soon" }, { kind: "once", at: 5, extra: 1 }]) assert.equal(readBotSchedule(bad), null);
});

test("a schedule keeps to its own time zone, through its clock changes", () => {
  const utc = (text) => Date.parse(`${text}Z`);
  const daily = (time, zone) => ({ kind: "weekly", time, days: [0, 1, 2, 3, 4, 5, 6], zone });
  // New York goes from UTC-5 to UTC-4 on 14 March 2027.
  assert.equal(nextBotRun(daily("09:00", "America/New_York"), utc("2027-03-13T00:00")), utc("2027-03-13T14:00"));
  assert.equal(nextBotRun(daily("09:00", "America/New_York"), utc("2027-03-13T14:00")), utc("2027-03-14T13:00"));
  // The weekday is the zone's: Monday 08:00 in Tokyo is still Sunday in UTC.
  assert.equal(nextBotRun({ kind: "weekly", time: "08:00", days: [1], zone: "Asia/Tokyo" }, utc("2026-12-30T12:00")), utc("2027-01-03T23:00"));
  // A time the clock skips runs that much later, one that comes twice runs once, at the first.
  assert.equal(wallMoment("2027-03-28T02:30", "Europe/Berlin"), utc("2027-03-28T01:30"));
  assert.equal(wallMoment("2027-03-14T02:30", "America/New_York"), utc("2027-03-14T07:30"));
  assert.equal(wallMoment("2027-10-31T02:30", "Europe/Berlin"), utc("2027-10-31T00:30"));
  assert.equal(nextBotRun(daily("02:30", "Europe/Berlin"), utc("2027-10-31T00:30")), utc("2027-11-01T01:30"));
  for (const zone of ["UTC", "Asia/Kathmandu", "America/St_Johns", "Pacific/Kiritimati", undefined]) {
    assert.equal(wallMoment(wallTime(utc("2026-07-04T12:34"), zone), zone), utc("2026-07-04T12:34"), String(zone));
  }
});

test("a time zone is a known name, and optional", () => {
  assert.deepEqual(readBotSchedule({ kind: "once", at: 5, zone: "Europe/Istanbul" }), { kind: "once", at: 5, zone: "Europe/Istanbul" });
  assert.deepEqual(readBotSchedule({ kind: "weekly", time: "09:00", days: [1], zone: "UTC" }), { kind: "weekly", time: "09:00", days: [1], zone: "UTC" });
  for (const zone of ["", "Mars/Base", "+03:00", null, 3, "../etc"]) assert.equal(readBotSchedule({ kind: "once", at: 5, zone }), null, String(zone));
  assert.equal(readBotSchedule({ kind: "every", minutes: 60, zone: "UTC" }), null);
});

test("a weekly job runs later today, or on the next chosen day", () => {
  const weekdays = { kind: "weekly", time: "09:00", days: [1, 2, 3, 4, 5] };
  // 2026-12-30 is a Wednesday, 2027-01-01 a Friday.
  assert.equal(nextBotRun(weekdays, at(2026, 12, 30, 8)), at(2026, 12, 30, 9));
  assert.equal(nextBotRun(weekdays, at(2026, 12, 30, 9)), at(2026, 12, 31, 9));
  assert.equal(nextBotRun(weekdays, at(2027, 1, 1, 10)), at(2027, 1, 4, 9));
  assert.equal(nextBotRun({ kind: "weekly", time: "09:00", days: [3] }, at(2026, 12, 30, 9)), at(2027, 1, 6, 9));
});

test("an interval keeps its rhythm and never replays what it missed", () => {
  const start = at(2026, 12, 30, 8);
  assert.equal(nextBotRun({ kind: "every", minutes: 30 }, start), start + 30 * MINUTE);
  assert.equal(nextBotRun({ kind: "every", minutes: 30 }, start + 95 * MINUTE, start), start + 120 * MINUTE);
  assert.equal(nextBotRun({ kind: "once", at: start }, start), null);
});

// ------------------------------------------------------------------ messages and screens

test("a session name comes from any bot name", () => {
  assert.equal(botSessionName("Gece Bekçisi"), "Gece Bekcisi");
  assert.equal(botSessionName("Zo\u00eb \u0131"), "Zoe i");
  assert.equal(botSessionName("夜"), "Bot");
  assert.equal(botSessionName("pzza-quick-chat"), "Bot pzza-quick-chat");
});

test("an agent without a system prompt reads it once, and never before a slash command", () => {
  const bot = { agent: { id: "opencode" }, brief: "Never commit." };
  assert.equal(botMessage(bot, "Run the tests", true), "Your standing instructions: Never commit.\n\nYour task now: Run the tests");
  assert.equal(botMessage(bot, "Run the tests", false), "Run the tests");
  assert.equal(botMessage(bot, "/review", true), "/review");
  assert.equal(botMessage({ ...bot, agent: { id: "claude" } }, "Run the tests", true), "Run the tests");
});

test("a message cannot leave the bracketed paste or reach the script text", () => {
  assert.equal(pasteText("a\u001b[201~\r\nb\u0003"), "a[201~\nb");
  assert.ok(!pasteScript("", "My bot", "buffer").includes("undefined"));
  assert.ok(pasteScript("", "it's", "buffer").includes(`'=it'\\''s:'`));
});

test("a question on screen is told apart from an answer and the user's own message", () => {
  assert.equal(screenAsks(["Do you want to proceed?", " ❯ 1. Yes", "   2. No, and tell the agent why"]), true);
  assert.equal(screenAsks(["Overwrite config? (y/n)"]), true);
  assert.equal(screenAsks(["> yes, run the tests again", "", "All 14 tests pass."]), false);
  assert.equal(screenAsks(["1. Yes, the build is green", "2. No failures", "❯ "]), false);
});

// ------------------------------------------------------------------ the bots

function setup({ time = at(2026, 12, 30, 8), store, onNews } = {}) {
  const clock = { now: time };
  const saved = { bots: [], jobs: [], runs: [] };
  const world = { sessions: new Map(), calls: [], down: false };
  const device = {
    create: async (body) => {
      world.calls.push(["create", body]);
      world.sessions.set(body.name, { command: body.agent.id, status: body.agent.prompt ? "busy" : "idle", epoch: 1, screen: ["ready"] });
      return { ok: true, agentStarted: true };
    },
    close: async (session) => { world.calls.push(["close", session]); world.sessions.delete(session); },
    activity: async () => [...world.sessions].map(([session, item]) => ({ session, active: true, command: item.command, ...(item.status ? { launch: { status: item.status, conversation: item.conversation } } : {}) })),
    output: async () => { if (world.down) throw new Error("down"); return [...world.sessions].map(([session, item]) => ({ session, window: 0, activity: item.epoch, command: item.command })); },
    paste: async (_host, session, text) => { world.calls.push(["paste", session, text]); Object.assign(world.sessions.get(session), { status: "busy", epoch: world.sessions.get(session).epoch + 1 }); },
    screen: async (_host, session) => world.sessions.get(session).screen,
    interrupt: async (_host, session) => { world.calls.push(["interrupt", session]); },
  };
  const bots = createBots({ store: store ?? { load: () => saved, save: () => {} }, device, now: () => clock.now, log: () => {}, onNews });
  const step = async (ms = 4000) => { clock.now += ms; await bots.tick(); };
  const runs = () => bots.snapshot().runs;
  const add = (extra = {}) => bots.handle("/bots/save", { name: "Nightwatch", agent: { id: "claude", mode: "default" }, cwd: "/work", memory: "keep", ...extra }).id;
  return { bots, clock, world, step, runs, add };
}

test("a changed system prompt begins a new conversation, the same one does not", async () => {
  const { bots, world, step, add } = setup();
  const id = add({ brief: "- Never commit.\n- Never push." });
  const work = async (prompt) => {
    bots.handle("/bots/ask", { id, prompt });
    await bots.tick();
    await step();
    Object.assign(world.sessions.get("Nightwatch"), { status: "idle", epoch: 9, screen: ["⏺ Done."] });
    await step();
    await step();
  };
  await work("Run the tests");
  assert.deepEqual([world.calls[0][1].agent.system, world.calls[0][1].agent.prompt], ["- Never commit.\n- Never push.", "Run the tests"], "lines in it do not keep the order off the command line");
  add({ id, brief: "- Never commit.\n- Never push." });
  await work("Again");
  assert.equal(world.calls.at(-1)[0], "paste", "the same text changes nothing");
  add({ id, brief: "Never push." });
  await work("Once more");
  const last = world.calls.at(-1);
  assert.deepEqual([last[0], last[1].agent.system, last[1].agent.session], ["create", "Never push.", undefined]);
  assert.throws(() => add({ id, brief: "x".repeat(8001) }), /at most 8000/);
});

test("a system prompt all bots had becomes part of each bot's own", () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "pzza-bots-"));
  try {
    const file = path.join(folder, "bots.json");
    const bot = (id, brief) => ({ id, name: id, agent: { id: "claude", mode: "default" }, host: "", cwd: "/work", brief, memory: "keep", createdAt: 1 });
    fs.writeFileSync(file, JSON.stringify({ version: 1, system: "Be brief.", bots: [bot("One", "Never push."), bot("Two", "")], jobs: [], runs: [] }));
    const state = createBotStore(file).load();
    assert.deepEqual([state.bots.map(item => item.brief), "system" in state], [["Be brief.\n\nNever push.", "Be brief."], false]);
  } finally { fs.rmSync(folder, { recursive: true, force: true }); }
});

test("a session is opened for a bot that has none, and its first order goes there", async () => {
  const { bots, world, step, add } = setup();
  const id = add({ brief: "Never push." });
  const both = await Promise.all([bots.handle("/bots/open", { id }), bots.handle("/bots/open", { id })]);
  assert.deepEqual(both, [{ session: "Nightwatch" }, { session: "Nightwatch" }]);
  assert.deepEqual(world.calls.map(([what]) => what), ["create"], "asked twice, started once");
  assert.deepEqual(world.calls[0][1].agent, { id: "claude", mode: "default", system: "Never push." });
  assert.equal(bots.snapshot().bots[0].session, "Nightwatch");
  bots.handle("/bots/ask", { id, prompt: "Run the tests" });
  await bots.tick(); await step();
  assert.deepEqual(world.calls.at(-1), ["paste", "Nightwatch", "Run the tests"]);
  world.sessions.clear();
  await bots.handle("/bots/open", { id });
  assert.equal(world.calls.at(-1)[0], "create", "a closed one is started again");
  world.down = true;
  await assert.rejects(bots.handle("/bots/open", { id }), /does not answer/);
});

test("an agent without a system prompt of its own reads it with the first order in an opened session", async () => {
  const { bots, world, step, add } = setup();
  const id = add({ brief: "Never push.", agent: { id: "opencode", mode: "default" } });
  await bots.handle("/bots/open", { id });
  const told = async (prompt) => {
    const before = world.calls.length;
    bots.handle("/bots/ask", { id, prompt });
    for (let turn = 0; turn < 4 && world.calls.length === before; turn++) await step();
    Object.assign(world.sessions.get("Nightwatch"), { status: "idle", epoch: 9 + before, screen: ["Done."] });
    await step(); await step();
    return world.calls.at(-1)[2];
  };
  assert.equal(await told("/models"), "/models");
  assert.equal(await told("Lint"), "Your standing instructions: Never push.\n\nYour task now: Lint", "a slash command goes alone, so it is read after that");
  assert.equal(await told("Run the tests"), "Run the tests");
});

test("asking a bot starts its session, and the next message goes to the same one", async () => {
  const { bots, world, step, runs, add } = setup();
  const id = add({ brief: "Never commit." });
  bots.handle("/bots/ask", { id, prompt: "Run the tests" });
  await bots.tick();
  assert.equal(world.calls[0][0], "create");
  assert.deepEqual([world.calls[0][1].agent.system, world.calls[0][1].agent.prompt], ["Never commit.", "Run the tests"]);
  await step();
  assert.equal(runs()[0].state, "working");
  Object.assign(world.sessions.get("Nightwatch"), { status: "idle", epoch: 2, screen: ["⏺ All 14 tests pass."] });
  await step();
  await step();
  assert.equal(runs()[0].state, "done");
  assert.deepEqual([runs()[0].said, runs()[0].output, runs()[0].tail], ["All 14 tests pass.", true, undefined], "the list has its last words, not its screen");
  assert.deepEqual(bots.handle("/bots/output", { id: runs()[0].id }), { lines: ["⏺ All 14 tests pass."] });
  bots.handle("/bots/ask", { id, prompt: "Now lint" });
  await bots.tick();
  assert.deepEqual(world.calls.at(-1), ["paste", "Nightwatch", "Now lint"]);
  assert.equal(world.calls.filter(([kind]) => kind === "create").length, 1);
});

test("a bot does one thing at a time", async () => {
  const { bots, runs, add, step } = setup();
  const id = add();
  bots.handle("/bots/ask", { id, prompt: "First" });
  bots.handle("/bots/ask", { id, prompt: "Second" });
  await bots.tick();
  await step();
  assert.deepEqual(runs().map(run => run.state), ["working", "queued"]);
});

test("a bot that starts over closes its idle session first, never a busy one", async () => {
  const { bots, world, step, runs, add } = setup();
  const id = add({ memory: "fresh" });
  bots.handle("/bots/ask", { id, prompt: "First" });
  await bots.tick();
  world.sessions.get("Nightwatch").status = "idle";
  await step(); await step(16000);
  assert.equal(runs()[0].state, "done");
  world.sessions.get("Nightwatch").status = "busy"; // the user took over
  bots.handle("/bots/ask", { id, prompt: "Second" });
  await step();
  assert.equal(runs()[1].state, "queued");
  assert.equal(world.calls.some(([kind]) => kind === "close"), false);
  world.sessions.get("Nightwatch").status = "idle";
  await step();
  assert.deepEqual(world.calls.slice(-2).map(([kind]) => kind), ["close", "create"]);
});

test("a session with the same name that is not the bot's is left alone", async () => {
  const { bots, world, add } = setup();
  world.sessions.set("Nightwatch", { command: "zsh", epoch: 1, screen: [] });
  const id = add();
  bots.handle("/bots/ask", { id, prompt: "Hello" });
  await bots.tick();
  assert.deepEqual(world.calls.map(([kind]) => kind), ["create"]);
  assert.equal(bots.snapshot().bots[0].session, "Nightwatch 2");
});

test("a prompt that cannot go on the command line is typed once the agent is ready", async () => {
  const { bots, world, step, add } = setup();
  const id = add();
  bots.handle("/bots/ask", { id, prompt: "Find C:\\temp" });
  await bots.tick();
  assert.equal(world.calls[0][1].agent.prompt, undefined);
  await step(); await step(); await step();
  assert.deepEqual(world.calls.at(-1), ["paste", "Nightwatch", "Find C:\\temp"]);
});

test("an agent that does not report its turns is done when it goes quiet, and waits when it asks", async () => {
  const { bots, world, step, runs, add } = setup();
  const id = add({ agent: { id: "codex", mode: "default" } });
  bots.handle("/bots/ask", { id, prompt: "Tidy up" });
  await bots.tick();
  const session = world.sessions.get("Nightwatch");
  session.status = undefined;
  for (let turn = 0; turn < 5; turn++) { session.epoch++; await step(); }
  assert.equal(runs()[0].state, "working");
  session.screen = ["Allow this command?", "› 1. Yes, proceed", "  2. No"];
  for (let turn = 0; turn < 4; turn++) await step();
  assert.equal(runs()[0].state, "waiting");
  session.epoch++; session.screen = ["Tidied."];
  await step();
  assert.equal(runs()[0].state, "working");
  for (let turn = 0; turn < 4; turn++) await step();
  assert.equal(runs()[0].state, "done");
});

test("a due job runs once, keeps its schedule, and is skipped while paused", async () => {
  const { bots, clock, runs, add } = setup();
  const id = add();
  bots.handle("/bots/ask", { id, prompt: "Morning report", when: { kind: "weekly", time: "09:00", days: [0, 1, 2, 3, 4, 5, 6] } });
  await bots.tick();
  assert.equal(runs().length, 0);
  clock.now = at(2026, 12, 30, 9, 0) + 2000;
  await bots.tick();
  assert.equal(runs().length, 1);
  assert.equal(bots.snapshot().jobs[0].nextAt, at(2026, 12, 31, 9));
  bots.handle("/bots/pause", { id, paused: true });
  clock.now = at(2027, 1, 1, 9, 1);
  await bots.tick();
  assert.equal(runs().length, 1);
});

test("a job missed while the app was closed runs once on return, or is noted as missed", async () => {
  const { bots, clock, runs, add } = setup();
  const id = add();
  const when = { kind: "every", minutes: 60 };
  bots.handle("/bots/ask", { id, prompt: "Catch up", when });
  bots.handle("/bots/ask", { id, prompt: "Let it go", when, catchUp: false });
  clock.now += 5.5 * 60 * MINUTE;
  await bots.tick();
  assert.deepEqual(runs().map(run => [run.prompt, run.state === "missed"]).sort(), [["Catch up", false], ["Let it go", true]]);
});

test("a closed session ends the run, an unreachable device does not", async () => {
  const { bots, world, step, runs, add } = setup();
  const id = add();
  bots.handle("/bots/ask", { id, prompt: "Work" });
  await bots.tick();
  world.down = true;
  for (let turn = 0; turn < 6; turn++) await step();
  assert.equal(runs()[0].state, "starting", "nothing has seen its agent yet");
  world.down = false;
  await step();
  assert.equal(runs()[0].state, "working");
  world.sessions.clear();
  for (let turn = 0; turn < 4; turn++) await step();
  assert.deepEqual([runs()[0].state, runs()[0].note], ["failed", "Its session was closed."]);
});

test("stopping interrupts the agent, and a renamed session keeps its bot", async () => {
  const { bots, world, runs, add } = setup();
  const id = add();
  bots.handle("/bots/ask", { id, prompt: "Work" });
  await bots.tick();
  world.sessions.set("Renamed", world.sessions.get("Nightwatch"));
  world.sessions.delete("Nightwatch");
  bots.sessionRenamed("", "Nightwatch", "Renamed");
  await bots.handle("/bots/stop", { id: runs()[0].id });
  assert.deepEqual(world.calls.at(-1), ["interrupt", "Renamed"]);
  assert.equal(runs()[0].state, "stopped");
});

test("invalid bots and jobs are refused", () => {
  const { bots, add } = setup();
  const id = add();
  const refuse = (route, body) => assert.throws(() => bots.handle(route, body));
  refuse("/bots/save", { name: "nightwatch", agent: { id: "claude", mode: "default" }, cwd: "/work", memory: "keep" });
  refuse("/bots/save", { name: "A", agent: { id: "claude", mode: "nope" }, cwd: "/work", memory: "keep" });
  refuse("/bots/save", { name: "A", agent: { id: "claude", mode: "default" }, cwd: "work", memory: "keep" });
  refuse("/bots/save", { name: "A", agent: { id: "claude", mode: "default" }, cwd: "/work", memory: "keep", host: "-oProxyCommand=x" });
  refuse("/bots/ask", { id, prompt: "  " });
  refuse("/bots/ask", { id, prompt: "x", when: { kind: "once", at: 5 } });
  refuse("/bots/ask", { id: "gone", prompt: "x" });
});

test("the saved file is private, survives a restart and is never lost when unreadable", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pzza-bots-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "bots.json");
  const first = setup({ store: createBotStore(file) });
  const id = first.add();
  first.bots.handle("/bots/ask", { id, prompt: "Later", when: { kind: "every", minutes: 60 } });
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const again = createBotStore(file).load();
  assert.deepEqual([again.bots[0].name, again.jobs[0].prompt], ["Nightwatch", "Later"]);
  fs.writeFileSync(file, "{broken");
  assert.deepEqual(createBotStore(file).load().bots, []);
  assert.equal(fs.readdirSync(dir).filter(name => name.includes("unreadable")).length, 1);
});

test("every bot looks like nobody else: the mascot and color picked, else ones by chance that are free", (t) => {
  const { bots, add } = setup();
  const first = add(), second = add({ name: "Paperboy" }), picked = add({ name: "Gardener", mascot: "basil" });
  const looks = () => bots.snapshot().bots.map(bot => bot.mascot);
  const [, paperboy] = looks();
  assert.equal(new Set(looks().slice(0, 2)).size, 2);
  assert.equal(looks()[2], "basil");
  add({ id: first, mascot: "agent" });
  add({ id: second, name: "Paperboy" });
  assert.deepEqual(looks(), ["agent", paperboy, "basil"], "a change of something else keeps it");
  const everyone = [];
  for (let index = 0; index < BOT_MASCOTS.length; index++) everyone.push(freeLook(everyone));
  assert.equal(new Set(everyone.map(look => look.mascot)).size, BOT_MASCOTS.length);
  assert.equal(new Set(everyone.map(look => look.color)).size, BOT_MASCOTS.length);
  assert.ok(new Set(Array.from({ length: 60 }, () => freeLook([]).mascot)).size > 1, "by chance");
  assert.throws(() => add({ id: picked, name: "Gardener", mascot: "raisin" }), /mascots/);
  assert.throws(() => add({ id: picked, name: "Gardener", color: "url(x)" }), /colors/);
  const colors = () => bots.snapshot().bots.map(bot => bot.color);
  assert.ok(colors().every(color => SOFT_COLORS.includes(color)) && new Set(colors()).size === 3);
  add({ id: picked, name: "Gardener", color: null });
  assert.equal(colors()[2], null, "white when it is picked");
  // Bots saved without a mascot, or with one that is gone, get one each when they are read.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pzza-bots-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "bots.json");
  const saved = bots.snapshot().bots.map(({ mascot, ...bot }, index) => (index === 1 ? { ...bot, mascot } : index === 2 ? { ...bot, mascot: "raisin" } : bot));
  fs.writeFileSync(file, JSON.stringify({ version: 1, bots: saved, jobs: [], runs: [] }));
  assert.deepEqual(createBotStore(file).load().bots.map(bot => bot.mascot).map((mascot, index) => (index === 1 ? mascot === paperboy : BOT_MASCOTS.includes(mascot))), [true, true, true]);
});

test("a reply is read whole from the screen, without the terminal around it", () => {
  const screen = [
    "❯ Your task now: check the build", "",
    "⏺ Bash(npm test)", "  ⎿  14 passing", "",
    "⏺ The build passes, and I found two things worth a look before you ship", "  it:", "",
    "  - the lock file is older than package.json, so a fresh install may pull", "    something else",
    "  - two tests are skipped", "",
    "  ┌──────┬────┐", "  │ file │ ms │", "  └──────┴────┘", "",
    "✻ Churned for 3s", "", "─".repeat(72), "❯ ", "─".repeat(72), "  ? for shortcuts",
  ];
  assert.deepEqual(agentReply(screen, "claude"), [
    { fixed: false, text: "The build passes, and I found two things worth a look before you ship it:\n\n- the lock file is older than package.json, so a fresh install may pull something else\n- two tests are skipped" },
    { fixed: true, text: "┌──────┬────┐\n│ file │ ms │\n└──────┴────┘" },
  ]);
  assert.equal(agentLastWords(screen, "claude", 60), "The build passes, and I found two things worth a look befor…");
  assert.deepEqual(agentReply(["❯ hey", "", "✻ Churned for 3s"], "claude"), []);
});

test("an unchanged list is answered with its revision only, and old runs are dropped", async () => {
  const { bots, runs, add } = setup();
  const id = add();
  const { rev } = bots.snapshot();
  assert.deepEqual(bots.snapshot(rev), { rev });
  for (let index = 0; index < BOT_LIMITS.runs + 5; index++) {
    bots.handle("/bots/ask", { id, prompt: `Job ${index}` });
    await bots.handle("/bots/stop", { id: runs().find(run => run.endedAt === null).id });
  }
  assert.ok(runs().length <= BOT_LIMITS.runs + 1);
  assert.ok(bots.snapshot(rev).bots);
});

// ------------------------------------------------------------------ while PzzaCode is closed

test("an order of several lines reaches the agent with its lines", async () => {
  const { bots, world, step, add } = setup();
  const id = add();
  bots.handle("/bots/ask", { id, prompt: "Check these:\n- the login\n- the logout" });
  await bots.tick();
  assert.equal(world.calls[0][1].agent.prompt, undefined);
  await step(); await step(); await step();
  assert.deepEqual(world.calls.at(-1), ["paste", "Nightwatch", "Check these:\n- the login\n- the logout"]);
});

test("the next work is now, a planned time, or nothing", async () => {
  const { bots, clock, world, step, add } = setup();
  const id = add();
  assert.equal(bots.nextWork(), null);
  const at = clock.now + 3 * 3600000;
  bots.handle("/bots/ask", { id, prompt: "Later", when: { kind: "once", at } });
  assert.equal(bots.nextWork(), at);
  bots.handle("/bots/pause", { id, paused: true });
  assert.equal(bots.nextWork(), null);
  bots.handle("/bots/ask", { id, prompt: "Now" });
  assert.equal(bots.nextWork(), clock.now);
  await bots.tick();
  Object.assign(world.sessions.get("Nightwatch"), { status: undefined, screen: ["Do you want to proceed?", " ❯ 1. Yes", "   2. No"] });
  for (let index = 0; index < 6; index++) await step();
  assert.equal(bots.snapshot().runs[0].state, "waiting");
  assert.ok(bots.nextWork() > clock.now + 60000, "only the user can answer, so nothing is worth watching closely");
});

test("news comes once per question and once at the end", async () => {
  const news = [];
  const { bots, world, step, add } = setup({ onNews: (item) => news.push(item) });
  const id = add();
  bots.handle("/bots/ask", { id, prompt: "Go" });
  await bots.tick();
  const session = world.sessions.get("Nightwatch");
  Object.assign(session, { status: undefined, screen: ["Do you want to proceed?", " ❯ 1. Yes", "   2. No"] });
  for (let index = 0; index < 8; index++) await step();
  Object.assign(session, { epoch: 9, screen: ["All done."] });
  for (let index = 0; index < 6; index++) await step();
  assert.deepEqual(news.map(item => item.state), ["waiting", "done"]);
  assert.deepEqual(newsLine(news[1]), { title: "Nightwatch is done", body: "Go", state: "done" });
});

test("stopping lets the step under way finish and takes no other", async () => {
  const { bots, world, add } = setup();
  const id = add();
  bots.handle("/bots/ask", { id, prompt: "Go" });
  await bots.stop();
  assert.equal(bots.snapshot().bots[0].session, "Nightwatch");
  bots.handle("/bots/ask", { id, prompt: "Another" });
  await bots.tick();
  assert.equal(world.calls.length, 1);
});

test("the background worker stays while something is close and says when to come back", async () => {
  const { bots, clock, runs, add } = setup();
  const id = add({ memory: "fresh" });
  const soon = clock.now + 30000;
  bots.handle("/bots/ask", { id, prompt: "Soon", when: { kind: "every", minutes: 60 } });
  bots.handle("/bots/ask", { id, prompt: "Sooner", when: { kind: "once", at: soon } });
  let ended = false, pauses = 0;
  const next = await workThrough(bots, { now: () => clock.now, ended: () => ended, pause: async (ms) => { clock.now += ms; pauses++; if (runs().length) ended = true; } });
  assert.ok(pauses >= 7, "it waited for the job due within the minute");
  assert.equal(runs()[0].prompt, "Sooner");
  assert.equal(next, clock.now, "a run is still going on");
  const idle = setup();
  const quiet = idle.add();
  idle.bots.handle("/bots/ask", { id: quiet, prompt: "Later", when: { kind: "every", minutes: 60 } });
  assert.equal(await workThrough(idle.bots, { now: () => idle.clock.now, pause: async () => assert.fail("nothing to wait for") }), idle.clock.now + 3600000);
});

test("an order given while the agent asks something waits for the answer instead of being it", async () => {
  const { bots, world, step, runs, add } = setup();
  const id = add();
  bots.handle("/bots/ask", { id, prompt: "First" });
  await bots.tick();
  await step();
  Object.assign(world.sessions.get("Nightwatch"), { status: "idle", epoch: 5, screen: ["⏺ Done."] });
  await step(); await step(16000);
  assert.equal(runs()[0].state, "done");
  world.sessions.get("Nightwatch").screen = ["Do you want to proceed?", " ❯ 1. Yes", "   2. No"];
  bots.handle("/bots/ask", { id, prompt: "Second" });
  await step();
  assert.equal(runs()[1].state, "waiting");
  assert.ok(!world.calls.some(([kind]) => kind === "paste"));
});

test("a long reply is kept from its first line on", async () => {
  const { bots, world, step, runs, add } = setup();
  const id = add();
  bots.handle("/bots/ask", { id, prompt: "Explain" });
  await bots.tick();
  await step();
  const reply = ["⏺ The first line.", ...Array.from({ length: 120 }, (_, index) => `  Line ${index} of the explanation.`)];
  Object.assign(world.sessions.get("Nightwatch"), { status: "idle", epoch: 9, screen: ["❯ Explain", "", ...reply] });
  await step(); await step();
  const { lines } = bots.handle("/bots/output", { id: runs()[0].id });
  assert.ok(lines.includes("⏺ The first line.") && lines.includes("  Line 119 of the explanation."));
});
