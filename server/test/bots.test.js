import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { agentLastWords, agentReply, endsWithHousekeeping, replyWords, turnSoFar, writtenReply } from "../lib/agent-last-words.js";
import { BOT_MASCOTS, SOFT_COLORS, freeLook } from "../lib/bot-mascots.js";
import { nextBotRun, readBotSchedule, wallMoment, wallTime } from "../lib/bot-schedule.js";
import { answersTo, findConversation } from "../lib/bot-replies.js";
import { wakeupSchedule, wakeupsToCome } from "../lib/bot-wakeups.js";
import { screenAsks } from "../lib/agent-questions.js";
import { pasteScript, pasteText } from "../lib/bot-terminal.js";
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
  assert.equal(screenAsks(["This conversation is open in another app        r to retry", "Close it there and press R to continue here.", "", "r retry   f fork"]), true);
  assert.equal(screenAsks(["What is new in this version", "", "enter continue · esc back · ⌃c quit"]), true);
  assert.equal(screenAsks(["> yes, run the tests again", "", "All 14 tests pass."]), false);
  assert.equal(screenAsks(["1. Yes, the build is green", "2. No failures", "❯ "]), false);
  const answered = ["  Run this command?", "› 1. Yes, proceed", "  2. No, and tell it what to do", "", "  Press enter to confirm or esc to cancel", "", "• It is done.", "  All 14 tests pass.", ""];
  assert.equal(screenAsks([...answered, "› Ask anything", "", "  ? for shortcuts"]), false, "one that was answered stands above the input again");
  assert.equal(screenAsks([...answered, "› "]), false);
});

// ------------------------------------------------------------------ the bots

function setup({ time = at(2026, 12, 30, 8), store, onNews, files, around } = {}) {
  const clock = { now: time };
  const saved = { bots: [], jobs: [], runs: [] };
  const world = { sessions: new Map(), calls: [], down: false };
  files ??= { takeAlong: async (...args) => { world.calls.push(["out", ...args.slice(0, 1), args[2]]); }, bringBack: async (...args) => { world.calls.push(["back", ...args.slice(0, 1), args[2]]); return 0; } };
  around = {
    folder: async (sides) => { world.brought = [["folder", sides]]; return null; }, extensions: async () => { world.brought.push(["extensions"]); return { keyed: [], failed: [] }; },
    memory: async ({ from }) => { world.brought.push(["memory"]); return from.conversation ? { conversation: from.conversation } : null; }, ...around,
  };
  const device = {
    create: async (body, { replace = false } = {}) => {
      world.calls.push([replace ? "replace" : "create", body]);
      world.sessions.set(body.name, { command: body.agent.id, status: body.agent.prompt ? "busy" : "idle", epoch: 1, screen: ["ready"], ...world.fresh });
      return { ok: true, agentStarted: true };
    },
    close: async (session) => { world.calls.push(["close", session]); world.sessions.delete(session); },
    activity: async () => [...world.sessions].map(([session, item]) => ({ session, active: true, command: item.command, ...(item.system === undefined ? {} : { system: item.system }), ...(item.status ? { launch: { status: item.status, conversation: item.conversation } } : {}) })),
    output: async () => { if (world.down) throw new Error("down"); return [...world.sessions].map(([session, item]) => ({ session, window: 0, activity: item.epoch, command: item.command })); },
    paste: async (_host, session, text) => { world.calls.push(["paste", session, text]); Object.assign(world.sessions.get(session), { status: "busy", epoch: world.sessions.get(session).epoch + 1 }); },
    screen: async (_host, session) => world.sessions.get(session).screen,
    interrupt: async (_host, session) => { world.calls.push(["interrupt", session]); },
    extensions: async (host, list, updateMs = 0) => { if (updateMs) world.looks = (world.looks ?? 0) + 1; return Object.fromEntries(list.map(bot => [bot.id, world.mark ?? "one"])); },
    conversation: async (host, query) => { world.read = [host, query]; if (!world.written) throw new Error("no store"); return world.written; },
  };
  const bots = createBots({ store: store ?? { load: () => saved, save: () => {} }, device, now: () => clock.now, log: () => {}, onNews, files, around, browserHere: () => true, pause: async () => {} });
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
  assert.deepEqual(bots.handle("/bots/output", { id: runs()[0].id }), { lines: ["⏺ All 14 tests pass."], reply: [{ fixed: false, text: "All 14 tests pass." }] });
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
  bots.handle("/bots/ask", { id, prompt: "Find these:\n- the log\n- C:\\temp" });
  await bots.tick();
  assert.equal(world.calls[0][1].agent.prompt, undefined);
  await step(); await step(); await step();
  assert.deepEqual(world.calls.at(-1), ["paste", "Nightwatch", "Find these:\n- the log\n- C:\\temp"]);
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

const SURVEY = ["✻ Churned for 3s", "", "⏺ How is Claude doing this session? (optional)", "  1: Bad    2: Fine   3: Good   0: Dismiss", "", "─".repeat(72), "❯ ", "─".repeat(72)];

test("a question about the session itself is not what the agent said", () => {
  const screen = ["❯ any news?", "", "⏺ Two new comments, both answered.", "", ...SURVEY];
  assert.deepEqual(agentReply(screen, "claude"), [{ fixed: false, text: "Two new comments, both answered." }]);
  assert.equal(agentLastWords(screen, "claude"), "Two new comments, both answered.");
  assert.deepEqual(agentReply(["  the end of a long reply.", "", ...SURVEY], "claude"), []);
  assert.equal(endsWithHousekeeping(["⏺ Compacted the conversation", "", ...SURVEY]), true);
});

test("an agent that does not mark its messages answers below the order, whole", () => {
  const box = ["╭" + "─".repeat(50) + "╮", "│ >" + " ".repeat(48) + "│", "╰" + "─".repeat(50) + "╯", "  ? for help"];
  const screen = ["> fix the parser and", "  run the tests", "", "✔ Read src/parser.ts", "", "$ npm test", "14 passing", "", "● The parser is fixed.", "",
    "  - it skips comments", "  - Updated the docs to match, so the next reader finds", "    it", "", "  Want me to commit?", "", "  Thought for 3s · 1.2k tokens", "", ...box];
  const whole = "The parser is fixed.\n\n- it skips comments\n- Updated the docs to match, so the next reader finds it\n\nWant me to commit?";
  assert.deepEqual(agentReply(screen, "droid", "Please fix the parser and run the tests"), [{ fixed: false, text: whole }]);
  assert.equal(agentLastWords(screen, "droid"), "Want me to commit?");
  const codex = ["› Reply with one word.", "", "", "• Sure.", "", "  Worked for <1s • 16:16", "", "─".repeat(80), "› Ask anything", "─".repeat(80), "  default · ~/site"];
  assert.deepEqual([agentReply(codex, "codex", "Reply with one word."), agentLastWords(codex, "codex")], [[{ fixed: false, text: "Sure." }], "Sure."]);
  const bordered = ["  ┃  Any news?", "", "     Nothing yet.", "", "     It is quiet.", "", "     Build · Big Pickle · 2.9s · 244.9 tok/s", "", "  ┃", "  ┃", "  ┃", "  ┃  Build · Big Pickle", "  ╹▀▀▀", "  ~/site  14.6K (7%) · $0.00  ctrl+p commands"];
  assert.deepEqual(agentReply(bordered, "opencode", "Any news?"), [{ fixed: false, text: "Nothing yet.\n\nIt is quiet." }]);
  assert.deepEqual(agentReply(["> go", "", "● Ran npm test", "  └ 14 passing", "", ...box], "droid", "go"), [], "a step is not an answer");
});

test("the conversation of an agent that does not name it is the one with the bot's newest order", async () => {
  const talk = (asked, reply) => ({ turns: [{ role: "user", text: asked }, { role: "agent", text: reply }], reply: { id: "r", text: reply, done: true } });
  const store = { a: talk("Something else", "No."), b: talk("Standing orders.\n\nRun  the\ntests", "Green."), old: talk("Run the tests", "Red.") };
  const asked = [];
  const io = { read: async (host, query) => { asked.push([host, query]); return store[query.id] ?? null; }, list: async (host, query) => { asked.push(["list", query]); return { sessions: [{ id: "a" }, { id: "b" }, { id: "old" }] }; } };
  const about = { agent: "codex", cwd: "/work", order: "Run the tests", since: 5e9 };
  assert.deepEqual(await findConversation("studio", about, io), { id: "b", reply: store.b.reply });
  assert.deepEqual(asked[0], ["list", { agent: "codex", cwd: "/work", since: 5e9 - 600000, limit: 6, fresh: true }]);
  asked.length = 0;
  await findConversation("", about, io);
  assert.equal(asked.findLast(([kind]) => kind === "list")[1].since, 5e9 - 1000, "yesterday's with the same order is not it");
  asked.length = 0;
  assert.equal((await findConversation("", { ...about, id: "old" }, io)).id, "old");
  assert.equal(asked.length, 1, "the one it was in is looked at first, and is enough");
  assert.equal((await findConversation("", { ...about, id: "a" }, io)).id, "b", "the user went on in another one");
  assert.equal(await findConversation("", { ...about, order: "Never asked" }, io), null);
  assert.equal(await findConversation("", { ...about, agent: "droid" }, io), null, "it keeps no records that can be read");
  assert.equal(await findConversation("", { agent: "aider", cwd: "~/work", order: "x", since: 5e9 }, io), null);
  assert.equal(answersTo({ turns: [] }, "x"), false);
});

test("a reply as its agent wrote it reads like the one on the screen", () => {
  assert.deepEqual(writtenReply("## Done\n\n- **api**: see [the run](https://ci.example.com/1)\n- `npm test` passes, 2 * 3 * 4\n\n\n\n| file | ms |\n|---|---|\n| **a.ts** | 12 |\n\n```sh\nnpm run **x**\n```\nThat is all."), [
    { fixed: false, text: "Done\n\n- api: see the run (https://ci.example.com/1)\n- npm test passes, 2 * 3 * 4" },
    { fixed: true, text: "file  ms\na.ts  12" }, { fixed: true, text: "npm run **x**" }, { fixed: false, text: "That is all." },
  ]);
  assert.equal(replyWords(writtenReply("**Both** pass.\n\n```\nlog\n```")), "Both pass.");
  assert.deepEqual(writtenReply(""), []);
});

test("an answer the agent wrote down ends the run at once, whole, whatever the screen shows", async () => {
  const news = [];
  const { bots, world, step, runs, add } = setup({ onNews: (item) => news.push(item) });
  const id = add();
  const pane = () => world.sessions.get("Nightwatch");
  bots.handle("/bots/ask", { id, prompt: "Run the tests" });
  await bots.tick();
  assert.equal(bots.pace(), 1000, "it is looked at closely while it works");
  Object.assign(pane(), { conversation: "7f3c2a10-4b5d-4e6f-8a9b-0c1d2e3f4a5b" });
  world.written = { reply: null };
  await step(1000);
  // The survey keeps drawing, and the pane has lost the start of the reply.
  Object.assign(pane(), { status: "idle", epoch: 2, screen: ["  and the last line of it.", "", ...SURVEY] });
  world.written = { reply: { id: "m1", text: "**First** line.\n\nAnd the last line of it." } };
  await step(1000);
  assert.equal(runs()[0].state, "working", "a reading this early may be from before the order");
  pane().epoch++;
  await step(1000);
  assert.deepEqual([runs()[0].state, runs()[0].said], ["done", "First line. And the last line of it."]);
  assert.deepEqual(world.read, ["", { agent: "claude", account: undefined, cwd: "/work", id: "7f3c2a10-4b5d-4e6f-8a9b-0c1d2e3f4a5b" }]);
  const reply = [{ fixed: false, text: "First line.\n\nAnd the last line of it." }];
  assert.deepEqual([news.at(-1).state, news.at(-1).reply, bots.handle("/bots/output", { id: runs()[0].id }).reply], ["done", reply, reply]);
  assert.ok(!("before" in runs()[0]) && !("reply" in runs()[0]), "the list stays small");
  assert.equal(bots.pace(), 4000);

  // The next order: the last answer is still there, and is not taken for the new one.
  bots.handle("/bots/ask", { id, prompt: "Again" });
  await bots.tick();
  const second = () => runs().find(run => run.prompt === "Again");
  Object.assign(pane(), { status: "idle" });
  for (let look = 0; look < 5; look++) { pane().epoch++; await step(1000); }
  assert.equal(second().state, "working");
  world.written = { reply: { id: "m2", text: "Still green." } };
  pane().epoch++;
  await step(1000);
  assert.deepEqual([second().state, second().said], ["done", "Still green."]);
});

test("an agent that never says it is done ends its run by its records, and is asked again at once", async () => {
  const { bots, world, step, runs, add } = setup();
  const id = add({ agent: { id: "codex", mode: "default" } });
  const pane = () => world.sessions.get("Nightwatch");
  const talk = "7f3c2a10-4b5d-4e6f-8a9b-0c1d2e3f4a5b";
  bots.handle("/bots/ask", { id, prompt: "Run the tests" });
  await bots.tick();
  Object.assign(pane(), { status: undefined, screen: ["› Run the tests", "", "• Working"] });
  world.written = { id: talk, reply: null };
  for (let look = 0; look < 30; look++) await step(1000);
  assert.equal(runs()[0].state, "working", "its records have the order and no answer: a long step, not the end");
  assert.deepEqual([world.read[1].order, world.read[1].id], ["Run the tests", talk]);
  // It says something, and may go on.
  world.written = { id: talk, reply: { id: "m1", text: "Looking at it.", done: false } };
  for (let look = 0; look < 6; look++) { pane().epoch++; await step(1000); }
  assert.equal(runs()[0].state, "working");
  world.written = { id: talk, reply: { id: "m2", text: "All green.", done: true } };
  pane().epoch++;
  await step(2000);
  assert.deepEqual([runs()[0].state, runs()[0].said], ["done", "All green."]);
  assert.equal(bots.snapshot().bots[0].conversation, talk, "so it can go on in it later");
  bots.handle("/bots/ask", { id, prompt: "Again" });
  await bots.tick();
  assert.equal(world.calls.at(-1)[0], "paste");
  // An agent whose turns have no end in its records is done when it stays quiet.
  world.written = { id: talk, reply: { id: "m3", text: "Still green.", done: false } };
  Object.assign(pane(), { status: undefined, epoch: 90 });
  await step(4000); await step(2000); await step(2000);
  assert.equal(runs().find(run => run.prompt === "Again").said, "Still green.");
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

test("an agent that was opened again without its system prompt gets it back with the next job", async () => {
  const { bots, world, step, add, runs } = setup();
  const id = add({ brief: "Never push." });
  const talk = "7f3c2a10-4b5d-4e6f-8a9b-0c1d2e3f4a5b";
  const work = async (prompt) => {
    bots.handle("/bots/ask", { id, prompt });
    await bots.tick();
    for (let look = 0; look < 6 && runs().find(run => run.prompt === prompt).state !== "done"; look++) {
      Object.assign(world.sessions.get("Nightwatch"), { status: "idle", epoch: 9, screen: ["⏺ Done."] });
      await step();
    }
  };
  await work("Run the tests");
  Object.assign(world.sessions.get("Nightwatch"), { system: true, conversation: talk });
  world.calls.length = 0;
  await work("Second");
  assert.deepEqual(world.calls.map(([kind]) => kind), ["paste"], "it has it");
  world.sessions.get("Nightwatch").system = false; // an update opened it again
  world.calls.length = 0;
  world.fresh = { system: false };
  await work("Third");
  assert.deepEqual(world.calls.map(([kind]) => kind), ["replace", "paste"]);
  assert.deepEqual([world.calls[0][1].name, world.calls[0][1].agent.system, world.calls[0][1].agent.session], ["Nightwatch", "Never push.", talk], "the same conversation goes on in the same terminal");
  world.calls.length = 0;
  await work("Fourth");
  assert.deepEqual(world.calls.map(([kind]) => kind), ["paste"], "never again and again for an agent that does not show it");
});

test("an agent opened again without its system prompt gets it back while it rests", async () => {
  const { bots, world, step, add } = setup();
  const id = add({ brief: "Never push." });
  bots.handle("/bots/ask", { id, prompt: "Hello" });
  await bots.tick();
  await step();
  const talk = "7f3c2a10-4b5d-4e6f-8a9b-0c1d2e3f4a5b";
  Object.assign(world.sessions.get("Nightwatch"), { status: "idle", epoch: 9, system: true, conversation: talk, screen: ["⏺ Hi."] });
  await step(); await step(); await step(20000);
  world.calls.length = 0;
  Object.assign(world.sessions.get("Nightwatch"), { system: false, status: "busy" });
  for (let look = 0; look < 4; look++) await step(20000);
  assert.deepEqual(world.calls, [], "not while it works");
  Object.assign(world.sessions.get("Nightwatch"), { status: "idle", epoch: 10 });
  world.fresh = { system: true, conversation: talk };
  for (let look = 0; look < 4; look++) await step(20000);
  assert.deepEqual(world.calls.map(([kind, body]) => [kind, body.name, body.agent.session, body.agent.system, body.agent.prompt]), [["replace", "Nightwatch", talk, "Never push.", undefined]]);
  await step(20000);
  Object.assign(world.sessions.get("Nightwatch"), { system: false, epoch: 20 }); // and once more
  world.fresh = { system: false, conversation: talk };
  for (let look = 0; look < 8; look++) await step(20000);
  assert.equal(world.calls.length, 2, "every time it is lost, but not again and again when it does not show");
});

test("new plugins, skills or MCP servers are loaded while a bot rests, in the same conversation", async () => {
  const { bots, world, step, add } = setup();
  const id = add({ brief: "Never push." });
  bots.handle("/bots/ask", { id, prompt: "Hello" });
  await bots.tick(); await step();
  const talk = "7f3c2a10-4b5d-4e6f-8a9b-0c1d2e3f4a5b", pane = () => world.sessions.get("Nightwatch");
  world.fresh = { system: true, conversation: talk };
  Object.assign(pane(), { status: "idle", epoch: 9, system: true, conversation: talk, screen: ["⏺ Hi."] });
  const minutes = async (count) => { for (let look = 0; look < count * 3; look++) await step(20000); };
  await minutes(6);
  world.calls.length = 0;
  await minutes(6);
  assert.deepEqual(world.calls, [], "nothing new, nothing started");
  world.mark = "two";
  Object.assign(pane(), { status: "busy" });
  await minutes(8);
  assert.deepEqual(world.calls, [], "not while it works");
  Object.assign(pane(), { status: "idle", epoch: 10, screen: ["Do you want to proceed?", " ❯ 1. Yes", "   2. No, and tell the agent why"] });
  await minutes(4);
  assert.deepEqual(world.calls, [], "nor while it asks something");
  Object.assign(pane(), { screen: ["⏺ Hi."] });
  await minutes(4);
  assert.deepEqual(world.calls.map(([kind, body]) => [kind, body.name, body.agent.session, body.agent.system, body.agent.prompt]), [["replace", "Nightwatch", talk, "Never push.", undefined]]);
  await minutes(10);
  assert.equal(world.calls.length, 1, "once");
  world.mark = "three";
  await minutes(8);
  assert.equal(world.calls.length, 1, "and not again right away");
  await minutes(20);
  assert.equal(world.calls.length, 2);
  assert.ok(!("extensions" in bots.snapshot().bots[0]));
});

test("a file its texts name that is not wanted stays so, until it is chosen", () => {
  const { bots, add } = setup();
  const id = add({ declined: ["~/notes/drafts/"] }), kept = () => bots.snapshot().bots[0].declined;
  assert.deepEqual(kept(), ["~/notes/drafts"]);
  add({ id, brief: "Look into ~/notes/drafts." });
  assert.deepEqual(kept(), ["~/notes/drafts"], "left out, it stays");
  add({ id, declined: [] });
  assert.deepEqual(kept(), []);
  assert.throws(() => add({ id, declined: ["/etc"] }), /inside your home folder/);
});

test("an order given before a bot rested starts its agent with the new extensions", async () => {
  const { bots, world, step, add } = setup();
  const id = add();
  bots.handle("/bots/ask", { id, prompt: "Hello" });
  await bots.tick(); await step();
  const talk = "7f3c2a10-4b5d-4e6f-8a9b-0c1d2e3f4a5b", pane = () => world.sessions.get("Nightwatch");
  Object.assign(pane(), { status: "idle", epoch: 9, conversation: talk, screen: ["⏺ Hi."] });
  await step(); await step(); await step(120000);
  world.mark = "two";
  world.fresh = { conversation: talk };
  // Something is drawn all the time, so it never counts as resting.
  for (let look = 0; look < 5; look++) { pane().epoch++; await step(120000); }
  world.calls.length = 0;
  bots.handle("/bots/ask", { id, prompt: "Run the tests" });
  for (let look = 0; look < 5; look++) await step();
  assert.deepEqual(world.calls.map(([kind, body, text]) => [kind, kind === "paste" ? text : body.agent.session]), [["replace", talk], ["paste", "Run the tests"]]);
});

test("an agent that cannot go back to its conversation keeps it", async () => {
  const { bots, world, step, add } = setup();
  const id = add({ agent: { id: "copilot", mode: "default" } });
  bots.handle("/bots/ask", { id, prompt: "Hello" });
  await bots.tick(); await step();
  Object.assign(world.sessions.get("Nightwatch"), { status: "idle", epoch: 9, screen: ["Done."] });
  for (let look = 0; look < 6; look++) await step(20000);
  world.calls.length = 0;
  world.mark = "two";
  for (let look = 0; look < 30; look++) await step(20000);
  assert.deepEqual(world.calls, []);
  assert.ok(world.looks > 3, "its device still updates them");
});

test("what an agent planned for itself becomes a job when its bot leaves the conversation", async () => {
  const { bots, clock, world, step, add } = setup();
  const id = add();
  bots.handle("/bots/ask", { id, prompt: "Hello" });
  await bots.tick();
  await step();
  const old = world.sessions.get("Nightwatch"), later = clock.now + 5 * 3600000;
  const wake = { id: "a", cron: "24 17 31 12 *", recurring: false, at: later, madeAt: clock.now, prompt: "Publish it" };
  Object.assign(old, { status: "idle", epoch: 5, conversation: "7f3c2a10-4b5d-4e6f-8a9b-0c1d2e3f4a5b", screen: ["⏺ Hi."] });
  await step(); await step(); await step();
  add({ id, host: "studio" });
  const closed = () => world.calls.some(([kind]) => kind === "close"), look = async () => { for (let turn = 0; turn < 5; turn++) await step(30000); };
  await look();
  assert.equal(closed(), false, "not while its plans cannot be read");
  world.written = { id: "x", reply: null, wakeups: [wake, { ...wake, id: "b", cron: "0 9 1 * *", recurring: true }] };
  await look();
  assert.equal(closed(), false, "a plan no job can follow keeps it open");
  world.written.wakeups = [wake, { ...wake, id: "c", at: clock.now - 1000, prompt: "Done already" }];
  await look();
  assert.equal(closed(), true);
  assert.deepEqual(bots.snapshot().jobs.map(job => [job.prompt, job.when, job.nextAt, job.enabled]), [["Publish it", { kind: "once", at: later }, later, true]]);
});

test("a repeating wake-up becomes the same schedule, or none", () => {
  const when = (cron) => wakeupSchedule({ cron, recurring: true, at: 1 });
  assert.deepEqual([when("*/15 * * * *"), when("7 * * * *")], [{ kind: "every", minutes: 15 }, { kind: "every", minutes: 60 }]);
  assert.deepEqual(when("5 9 * * 1-5"), { kind: "weekly", time: "09:05", days: [1, 2, 3, 4, 5] });
  assert.deepEqual(when("0 20 * * 7,3"), { kind: "weekly", time: "20:00", days: [0, 3] });
  for (const cron of ["*/7 * * * *", "0 9 1 * *", "0 */2 * * *", "0 9 * 3 *", "", "*/2 * * * *", "0 25 * * *"]) assert.equal(when(cron), null, cron);
  assert.deepEqual(wakeupsToCome([{ at: 5, recurring: false }, { at: 20, recurring: false }, { at: 5, madeAt: 0, recurring: true }], 10).length, 2);
});

test("an agent that takes a system prompt only for a new conversation is told it with the next order", async () => {
  const { bots, world, step, add, runs } = setup();
  const id = add({ agent: { id: "codex", mode: "default" }, brief: "Never push." });
  const pane = () => world.sessions.get("Nightwatch");
  const work = async (prompt) => {
    world.calls.length = 0;
    bots.handle("/bots/ask", { id, prompt });
    await bots.tick();
    for (let look = 0; look < 6 && runs().find(run => run.prompt === prompt).state !== "done"; look++) {
      Object.assign(pane(), { status: "idle", epoch: 9, screen: ["• Done."] });
      await step();
    }
  };
  await work("First");
  assert.equal(world.calls[0][1].agent.system, "Never push.");
  Object.assign(pane(), { system: false, conversation: "7f3c2a10-4b5d-4e6f-8a9b-0c1d2e3f4a5b" }); // opened again by an update
  await work("Second");
  assert.deepEqual(world.calls, [["paste", "Nightwatch", "Your standing instructions: Never push.\n\nYour task now: Second"]]);
  await work("Third");
  assert.deepEqual(world.calls, [["paste", "Nightwatch", "Third"]]);
  world.sessions.delete("Nightwatch"); // the user closed it
  await work("Fourth");
  assert.deepEqual(world.calls.map(([kind]) => kind), ["create", "paste"]);
  assert.deepEqual([world.calls[0][1].agent.session, "system" in world.calls[0][1].agent], ["7f3c2a10-4b5d-4e6f-8a9b-0c1d2e3f4a5b", false], "its conversation would stay locked");
  assert.equal(world.calls[1][2], "Your standing instructions: Never push.\n\nYour task now: Fourth");
  add({ id, agent: { id: "codex", mode: "default" }, brief: "Never commit." });
  await work("Fifth");
  assert.deepEqual([world.calls[1][1].agent.system, world.calls[1][1].agent.prompt], ["Never commit.", "Fifth"], "a new prompt begins a new conversation");
  assert.equal("retell" in bots.snapshot().bots[0], false);
});

// ------------------------------------------------------------------ another device

test("the session a bot leaves on another device is closed once it is quiet", async () => {
  const { bots, world, step, add } = setup();
  const id = add();
  bots.handle("/bots/ask", { id, prompt: "Hello" });
  await bots.tick();
  await step();
  const old = world.sessions.get("Nightwatch");
  Object.assign(old, { status: "idle", epoch: 5, screen: ["⏺ Hi."] });
  await step(); await step(); await step();
  const closed = () => world.calls.filter(([kind]) => kind === "close").map(([, session]) => session);
  add({ id, host: "studio" });
  assert.equal("left" in bots.snapshot().bots[0], false);
  old.status = "busy"; // the user went on in it
  for (let look = 0; look < 5; look++) await step(30000);
  assert.deepEqual(closed(), []);
  Object.assign(old, { status: "idle", screen: ["Overwrite config? (y/n)"] });
  for (let look = 0; look < 5; look++) await step(30000);
  assert.deepEqual(closed(), [], "it asks something");
  bots.sessionRenamed("", "Nightwatch", "Old one");
  world.sessions.delete("Nightwatch");
  world.sessions.set("Old one", { ...old, screen: ["⏺ Hi."] });
  for (let look = 0; look < 5; look++) await step(30000);
  assert.deepEqual(closed(), ["Old one"]);
});

const settle = async (step, turns = 6) => { for (let turn = 0; turn < turns; turn++) { await step(); await new Promise(resolve => setImmediate(resolve)); } };

test("a bot that moves takes its files along and is opened there at once", async () => {
  const { bots, world, step, runs, add } = setup();
  const home = os.homedir();
  const id = add({ brief: `Read ${home}/notes.md first.` });
  add({ id, brief: `Read ${home}/notes.md first.`, host: "box", files: ["~/drafts"] });
  assert.deepEqual(bots.snapshot().bots[0].setup, { state: "copying", note: null });
  assert.equal("move" in bots.snapshot().bots[0], false);
  assert.throws(() => bots.handle("/bots/open", { id }), /still getting ready on its device/);
  await settle(step);
  assert.deepEqual(world.calls[0], ["out", "box", ["~/drafts"]]);
  const [, created] = world.calls.find(([what]) => what === "create");
  assert.deepEqual([created.host, created.agent], ["box", { id: "claude", mode: "default", system: "Read ~/notes.md first.", browser: true }]);
  assert.equal(bots.snapshot().bots[0].setup, null);

  bots.handle("/bots/ask", { id, prompt: `Check ${home}/drafts/a.md` });
  world.calls.length = 0;
  await settle(step, 3);
  assert.deepEqual(world.calls, [["out", "box", ["~/drafts"]], ["paste", "Nightwatch", "Check ~/drafts/a.md"]], "the newest files go first");
  Object.assign(world.sessions.get("Nightwatch"), { status: "idle", epoch: 9, screen: ["⏺ Done."] });
  await settle(step, 3);
  assert.equal(runs()[0].state, "done");
  assert.deepEqual(world.calls.at(-1), ["back", "box", ["~/drafts"]], "what it changed comes back");

  world.calls.length = 0;
  add({ id, host: "", files: ["~/drafts"] });
  await settle(step);
  assert.deepEqual(world.calls, [["back", "box", ["~/drafts"]]], "coming home brings back the rest and opens nothing");
  assert.deepEqual([bots.snapshot().bots[0].setup, bots.nextWork()], [null, null]);
});

test("the files of a system prompt are named in it, go along and start a new conversation", async () => {
  const { bots, world, step, runs, add } = setup();
  const home = os.homedir();
  const id = add({ brief: "Never push.", reads: [`${home}/style.md`] });
  assert.deepEqual(bots.snapshot().bots[0].reads, ["~/style.md"]);
  bots.handle("/bots/ask", { id, prompt: "Run the tests" });
  await bots.tick();
  const told = (list) => `Never push.\n\nThese files belong to your instructions. Read them before you start, and look into a folder when a job needs it:\n${list}`;
  assert.equal(world.calls[0][1].agent.system, told(`- ${home}/style.md`));
  await step();
  Object.assign(world.sessions.get("Nightwatch"), { status: "idle", epoch: 9, screen: ["⏺ Done."] });
  await settle(step, 3);
  assert.equal(runs()[0].state, "done");

  world.calls.length = 0;
  add({ id, brief: "Never push.", host: "box", files: ["~/drafts"], reads: ["~/style.md", "~/drafts/rules.md"] });
  await settle(step);
  assert.deepEqual(world.calls[0], ["out", "box", ["~/drafts", "~/style.md"]], "one in a folder that goes along is not copied twice");
  assert.equal(world.calls.find(([what]) => what === "create")[1].agent.system, told("- ~/style.md\n- ~/drafts/rules.md"));
  add({ id, brief: "Never push.", host: "box" });
  assert.deepEqual(bots.snapshot().bots[0].reads, ["~/style.md", "~/drafts/rules.md"], "left out, they stay");
  assert.throws(() => add({ id, reads: ["~/.ssh/config"] }), /stays here/);
  assert.throws(() => add({ id, reads: Array.from({ length: 11 }, (_, index) => `~/${index}.md`) }), /at most 10/);
  const bot = { brief: "", reads: ["~/style.md"], host: "box", agent: { id: "gemini" } };
  assert.match(botMessage(bot, "Run the tests", true), /^Your standing instructions: These files [^]*\n- ~\/style\.md\n\nYour task now: Run the tests$/);
});

test("a question on the new device is shown before the first job, until it is answered", async () => {
  const { bots, world, step, add } = setup();
  const id = add();
  world.fresh = { status: undefined, screen: ["Do you trust this folder?", " ❯ 1. Yes", "   2. No, exit"] };
  add({ id, host: "box" });
  await settle(step);
  assert.deepEqual(bots.snapshot().bots[0].setup, { state: "asks", note: null });
  world.sessions.get("Nightwatch").screen = ["ready"];
  await step();
  assert.equal(bots.snapshot().bots[0].setup, null);
});

test("files that cannot be copied stop the job, not the bot", async () => {
  let refuse = true;
  const { bots, world, step, runs, add } = setup({ files: { takeAlong: async () => { if (refuse) throw new Error("The disk there is full."); }, bringBack: async () => 0 } });
  const id = add({ host: "box", files: ["~/drafts"] });
  await settle(step, 2);
  assert.deepEqual(bots.snapshot().bots[0].setup, { state: "failed", note: "The disk there is full." });
  assert.equal(world.sessions.size, 0);
  bots.handle("/bots/ask", { id, prompt: "Go" });
  await settle(step, 3);
  assert.deepEqual([runs()[0].state, runs()[0].note], ["failed", "The disk there is full."]);
  refuse = false;
  bots.handle("/bots/setup", { id });
  await settle(step, 3);
  assert.deepEqual([bots.snapshot().bots[0].setup, world.sessions.size], [null, 1]);
});

test("a last device that is out of reach does not keep a bot from coming home", async () => {
  const { bots, world, step, runs, add } = setup({ files: { takeAlong: async () => {}, bringBack: async () => { throw new Error("no answer"); } } });
  const cwd = `${os.homedir()}/work`;
  const id = add({ host: "box", files: ["~/drafts"], cwd });
  assert.equal(bots.snapshot().bots[0].cwd, "~/work", "the same folder there");
  await settle(step);
  world.sessions.clear();
  add({ id, cwd });
  bots.handle("/bots/ask", { id, prompt: "Go" });
  await settle(step, 3);
  assert.equal(runs()[0].state, "working");
  assert.match(bots.snapshot().bots[0].setup.note, /stayed there/);
  bots.handle("/bots/setup", { id });
  assert.equal(bots.snapshot().bots[0].setup, null);
});

test("a move the app did not finish goes on after a restart", async () => {
  const never = { takeAlong: (_host, _id, _files, { signal }) => new Promise((_, reject) => { signal.addEventListener("abort", () => reject(new Error("stopped"))); }), bringBack: async () => 0 };
  let kept = null;
  const store = { load: () => (kept ? JSON.parse(kept) : { bots: [], jobs: [], runs: [] }), save: (state) => { kept = JSON.stringify(state); } };
  const first = setup({ store, files: never });
  first.add({ host: "box", files: ["~/drafts"] });
  await settle(first.step, 2);
  await first.bots.stop();
  const second = setup({ store });
  assert.equal(second.bots.nextWork(), second.clock.now);
  await settle(second.step);
  assert.deepEqual(second.world.calls.map(([what]) => what), ["out", "create"]);
});

test("files left out of a request stay, and only good ones are taken", () => {
  const { bots, add } = setup();
  const id = add({ files: ["~/drafts", "~/drafts/old"] });
  add({ id, memory: "fresh" });
  assert.deepEqual(bots.snapshot().bots[0].files, ["~/drafts"]);
  assert.throws(() => add({ id, files: ["~/.ssh"] }), /stays here/);
});

test("a session that cannot be closed on the last device does not keep a bot from living on its new one for good", async () => {
  const { bots, world, step, add, clock } = setup();
  const id = add();
  bots.handle("/bots/ask", { id, prompt: "Hello" });
  await bots.tick();
  await step();
  // The user opened an editor in it.
  Object.assign(world.sessions.get("Nightwatch"), { command: "vim", status: undefined });
  bots.handle("/bots/stop", { id: bots.snapshot().runs[0].id });
  await new Promise(resolve => setImmediate(resolve));
  add({ id, host: "studio", home: "studio" });
  const waits = () => bots.snapshot().bots[0].waits;
  await settle(step);
  assert.match(waits(), /last session is still closing/);
  clock.now += 11 * MINUTE;
  await settle(step);
  assert.equal(waits(), null);
  assert.deepEqual(world.calls.filter(([kind]) => kind === "close"), [], "the user keeps it");
});

test("a turn under way says what its agent said and does since it was asked", () => {
  const box = ["", "✻ Cooking… (12s · esc to interrupt)", "", "─".repeat(80), "❯ ", "─".repeat(80), "  ⏵⏵ accept edits on"];
  const before = ["❯ First order", "", "⏺ All done with the first.", ""];
  assert.deepEqual(turnSoFar([...before, "❯ Run the tests", ...box], "claude", "Run the tests"), { reply: [], step: null }, "the answer before it is not this one's");
  assert.deepEqual(turnSoFar([...before, "❯ Run the tests", "", "⏺ I will run them first.", "", "⏺ Bash(npm test)", "  ⎿  Running…", ...box], "claude", "Run the tests"),
    { reply: [{ fixed: false, text: "I will run them first." }], step: "Running npm test" });
  assert.deepEqual(turnSoFar([...before, "❯ [Pasted text #1 +20 lines]", "", "⏺ Read(src/app.ts)", "  ⎿  Read 40 lines", "", "⏺ Two of them fail.", ...box], "claude", "Something that was pasted"),
    { reply: [{ fixed: false, text: "Two of them fail." }], step: null }, "what it says after a step is where it is");
  const named = ["❯ Go", "", "⏺ The tests come first.", "", "⏺ Run the settings tests", "  ⎿  $ npm test -- settings", "     (timeout 50s)"];
  assert.deepEqual(turnSoFar([...named, ...box], "claude", "Go"), { reply: [{ fixed: false, text: "The tests come first." }], step: "Run the settings tests" }, "a step in words is no answer");
  assert.equal(agentLastWords([...named, ...box], "claude"), "The tests come first.");
  assert.equal(turnSoFar(["❯ Go", "", "⏺ mcp__company__list_leads(limit: 5)", ...box], "claude", "Go").step, "Using company list leads");
  assert.equal(turnSoFar(["> go", "", "● Ran npm test", "  └ 14 passing", ""], "droid", "go").step, "Ran npm test");
});

// ------------------------------------------------------------------ what goes along on a move

const TALK = "7f3c2a10-4b5d-4e6f-8a9b-0c1d2e3f4a5b";
/** A bot that did one job here, in a conversation. */
async function worked(given) {
  const made = setup(given);
  const id = made.add({ cwd: `${os.homedir()}/work` });
  made.bots.handle("/bots/ask", { id, prompt: "Go" });
  await made.bots.tick();
  await made.step();
  Object.assign(made.world.sessions.get("Nightwatch"), { status: "idle", epoch: 9, conversation: TALK, screen: ["⏺ Done."] });
  await settle(made.step, 4);
  assert.equal(made.runs()[0].state, "done");
  made.world.calls.length = 0;
  return { ...made, id, move: (extra) => made.add({ id, cwd: "~/work", ...extra }), bot: () => made.bots.snapshot().bots[0], opened: () => made.world.calls.find(([what]) => what === "create")?.[1] };
}

test("a bot goes on in the same conversation on its new device, and on its way back", async () => {
  const { bots, world, step, move, bot, opened, id } = await worked();
  move({ host: "box" });
  await settle(step);
  assert.deepEqual(world.brought.map(([what]) => what), ["folder", "extensions", "memory"]);
  const [[, { from, to }]] = world.brought;
  assert.deepEqual([from.host, from.cwd, from.conversation, from.session, to.host, to.cwd], ["", `${os.homedir()}/work`, TALK, "Nightwatch", "box", "~/work"]);
  assert.deepEqual([opened().host, opened().agent.session], ["box", TALK]);
  assert.deepEqual([bot().setup, "handed" in bot(), "remark" in bot()], [null, false, false]);

  move({ host: "" });
  await settle(step);
  assert.deepEqual([world.brought[0][1].from.host, world.brought[0][1].from.conversation], ["box", TALK]);
  world.calls.length = 0;
  bots.handle("/bots/ask", { id, prompt: "Go on" });
  await settle(step, 2);
  assert.deepEqual([opened().host, opened().agent.session], ["", TALK]);
});

test("an agent that cannot go back to its conversation reads what was said, once and not before a slash command", async () => {
  const { bots, world, step, move, opened, id } = await worked({ around: { memory: async () => ({ handed: "/home/dev/past.md" }) } });
  move({ host: "box" });
  await settle(step);
  assert.equal(opened().agent.session, undefined);
  const said = async (prompt) => {
    world.calls.length = 0;
    bots.handle("/bots/ask", { id, prompt });
    await settle(step, 3);
    const session = world.sessions.get(bots.snapshot().bots[0].session);
    Object.assign(session, { status: "idle", epoch: session.epoch + 1, screen: ["⏺ Done."] });
    await settle(step, 4);
    return world.calls.find(([what]) => what === "paste")[2];
  };
  assert.equal(await said("/review"), "/review");
  assert.match(await said("Run the tests"), /past\.md\. Read it first\.\n\nRun the tests$/);
  assert.equal(await said("And again"), "And again");
});

test("what stayed behind is said until the user has seen it, and keeps the bot from nothing", async () => {
  const { bots, step, move, bot, runs, id } = await worked({ around: {
    folder: async () => ({ env: true }), extensions: async () => ({ keyed: ["notes"], failed: ["a@shop"] }), memory: async () => { throw new Error("The disk there is full."); },
  } });
  move({ host: "box" });
  await settle(step);
  assert.equal(bot().setup.state, "remark");
  for (const part of [/\.env files of ~\/work/, /hold a key, so add them there yourself: notes\./, /could not be added there: a@shop\./, /begins a new one\. The disk there is full\./]) assert.match(bot().setup.note, part);
  bots.handle("/bots/ask", { id, prompt: "Go" });
  await settle(step, 3);
  assert.ok(runs().some(run => run.state === "working"));
  bots.handle("/bots/setup", { id });
  assert.equal(bot().setup, null);
});

test("a folder that cannot be brought along stops the move, and trying again finishes it with the conversation", async () => {
  let refuse = true;
  const { bots, world, step, move, bot, opened, id } = await worked({ around: { folder: async () => { if (refuse) throw new Error("No room."); return null; }, extensions: async () => ({ keyed: [], failed: [] }), memory: async ({ from }) => ({ conversation: from.conversation }) } });
  move({ host: "box" });
  await settle(step);
  assert.deepEqual([bot().setup, opened()], [{ state: "failed", note: "No room." }, undefined]);
  refuse = false;
  bots.handle("/bots/setup", { id });
  await settle(step);
  assert.deepEqual([bot().setup, opened().agent.session, world.sessions.size > 0], [null, TALK, true]);
});

test("an agent that is not on the new device is said at once", async () => {
  const { bots, world, step, move, bot, id } = await worked();
  world.fresh = { command: "zsh", status: undefined };
  move({ host: "box" });
  await settle(step);
  assert.equal(bot().setup.state, "failed");
  assert.match(bot().setup.note, /^Claude Code did not start there\. Install it/);
  assert.equal(bot().session, null);
  world.fresh = {};
  world.calls.length = 0;
  bots.handle("/bots/setup", { id });
  await settle(step);
  assert.deepEqual([bot().setup, world.calls.find(([what]) => what === "create")[1].agent.session], [null, TALK]);
});

test("a move survives a restart with what it has to bring", async () => {
  let kept = null;
  const store = { load: () => (kept ? JSON.parse(kept) : { bots: [], jobs: [], runs: [] }), save: (state) => { kept = JSON.stringify(state); } };
  const first = await worked({ store, around: { folder: () => new Promise(() => {}) } });
  first.move({ host: "box" });
  await settle(first.step, 2);
  assert.equal(first.bot().setup.state, "folder");
  const second = setup({ store });
  await settle(second.step);
  assert.deepEqual([second.world.brought[0][1].from.conversation, second.world.calls.find(([what]) => what === "create")[1].agent.session], [TALK, TALK]);
});
