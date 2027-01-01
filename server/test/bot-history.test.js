import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createBotHistory, historyEntry } from "../lib/bot-history.js";
import { createBots } from "../lib/bots.js";

const utc = (text) => Date.parse(`${text}Z`);
const NOW = utc("2026-12-30T12:00");
let made = 0;
const run = (at, more = {}) => ({ id: `run-${made++}`, bot: "a", state: "done", at, end: at + 60000, ask: "Run the tests", said: "All pass.", ...more });
function folder(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pzza-history-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, "bot-history");
}

test("a year of runs is counted by day on the reader's clock, and read again after a restart", (t) => {
  const dir = folder(t);
  const history = createBotHistory(dir, { now: () => NOW });
  history.add(run(utc("2026-01-01T09:00")));
  history.add(run(utc("2026-06-10T09:00")));
  history.add(run(utc("2026-06-10T21:30"), { state: "failed" }));
  history.add(run(utc("2026-06-10T10:00"), { bot: "b" }));
  // It began in June and ended in July, so another file has it.
  history.add(run(utc("2026-06-30T23:30"), { end: utc("2026-07-01T00:20") }));
  for (const read of [history, createBotHistory(dir, { now: () => NOW })]) {
    const days = read.days(2026, "UTC");
    assert.deepEqual(days["2026-06-10"], { a: [2, 1], b: [1, 0] });
    assert.deepEqual([days["2026-01-01"], days["2026-06-30"], days["2026-07-01"]], [{ a: [1, 0] }, { a: [1, 0] }, undefined]);
    assert.deepEqual(read.days(2026, "Asia/Tokyo")["2026-06-11"], { a: [1, 1] }, "half past nine in the evening is the next morning in Tokyo");
    assert.deepEqual(read.days(2025, "UTC"), {});
  }
  assert.equal(fs.statSync(path.join(dir, "2026-06.jsonl")).mode & 0o777, 0o600);
});

test("a new run shows up in a year that was counted already, once", () => {
  const history = createBotHistory(null, { now: () => NOW });
  assert.ok(history.empty());
  const entry = run(utc("2026-12-30T09:00"));
  history.add(entry);
  assert.deepEqual(history.days(2026, "UTC"), { "2026-12-30": { a: [1, 0] } });
  history.add(entry);
  history.add(run(utc("2026-12-30T10:00")));
  assert.deepEqual(history.days(2026, "UTC"), { "2026-12-30": { a: [2, 0] } });
});

test("runs are listed newest first, a page at a time, of one bot or a stretch", () => {
  const history = createBotHistory(null, { now: () => NOW });
  for (let day = 1; day <= 28; day++) for (const month of ["10", "11", "12"]) history.add(run(utc(`2026-${month}-${String(day).padStart(2, "0")}T08:00`), { bot: day % 2 ? "a" : "b" }));
  const first = history.list({ limit: 30 });
  assert.equal(first.runs[0].at, utc("2026-12-28T08:00"));
  assert.ok(first.more && first.runs.every((item, index) => !index || first.runs[index - 1].at > item.at));
  const rest = history.list({ skip: 30, limit: 200 });
  assert.deepEqual([rest.runs.length, rest.more], [54, false]);
  assert.equal(new Set([...first.runs, ...rest.runs].map(item => item.id)).size, 84);
  assert.equal(history.list({ bot: "a", limit: 200 }).runs.length, 42);
  const day = history.list({ from: utc("2026-11-03T00:00"), to: utc("2026-11-04T00:00") });
  assert.deepEqual(day.runs.map(item => item.at), [utc("2026-11-03T08:00")]);
});

test("a deleted bot is forgotten, a cut line is skipped, and years before the last one go", (t) => {
  const dir = folder(t);
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, "2024-12.jsonl"), `${JSON.stringify(run(utc("2024-12-01T08:00")))}\n`);
  fs.writeFileSync(path.join(dir, "2026-11.jsonl"), `${JSON.stringify(run(utc("2026-11-01T08:00")))}\n{"id":"cut`);
  const history = createBotHistory(dir, { now: () => NOW });
  assert.equal(history.list({}).runs.length, 2);
  history.add(run(utc("2026-12-01T08:00"), { bot: "b" }));
  assert.deepEqual(fs.readdirSync(dir).sort(), ["2026-11.jsonl", "2026-12.jsonl"]);
  history.forget("a");
  assert.deepEqual(createBotHistory(dir, { now: () => NOW }).list({}).runs.map(item => item.bot), ["b"]);
});

test("only what a run came to is remembered, in short", () => {
  const ended = { id: "1", botId: "a", jobId: null, prompt: `Look\n at ${"x".repeat(900)}`, state: "done", at: 5, startedAt: 9, endedAt: 20, note: null, said: "Fine.", tail: ["secret screen"] };
  const entry = historyEntry(ended);
  assert.deepEqual([entry.at, entry.end, entry.said, entry.ask.length, "tail" in entry], [9, 20, "Fine.", 240, false]);
  assert.equal(historyEntry({ ...ended, endedAt: null }), null);
  assert.equal(historyEntry({ ...ended, state: "stopped", startedAt: null }), null, "it never began");
  assert.equal(historyEntry({ ...ended, state: "missed", startedAt: null }).at, 5);
});

test("the bots keep their history: past runs start it, ended ones join, a deleted bot leaves", async () => {
  const history = createBotHistory(null, { now: () => NOW });
  const old = { id: "old", botId: "gone", jobId: null, prompt: "Before", state: "done", at: NOW - 90000, startedAt: NOW - 80000, endedAt: NOW - 70000, note: null, tail: ["⏺ Done before."] };
  const sessions = new Map();
  const device = {
    create: async ({ name }) => { sessions.set(name, true); return { agentStarted: true }; }, close: async () => {}, interrupt: async () => {}, extensions: async (_host, list) => Object.fromEntries(list.map(bot => [bot.id, "one"])), paste: async () => {}, screen: async () => [],
    activity: async () => [...sessions.keys()].map(session => ({ session, active: true, command: "claude", launch: { status: "busy" } })), output: async () => [...sessions.keys()].map(session => ({ session, window: 0, activity: 1, command: "claude" })),
  };
  const bots = createBots({ store: { load: () => ({ bots: [], jobs: [], runs: [old] }), save: () => {} }, device, around: { folder: async () => null, extensions: async () => ({ keyed: [], failed: [] }), memory: async () => null }, history, now: () => NOW, log: () => {} });
  assert.deepEqual(history.list({}).runs.map(item => item.id), ["old"]);
  const { id } = bots.handle("/bots/save", { name: "Nightwatch", agent: { id: "claude", mode: "default" }, cwd: "/work", memory: "keep" });
  bots.handle("/bots/ask", { id, prompt: "Go" });
  await bots.tick();
  await bots.handle("/bots/stop", { id: bots.snapshot().runs.find(item => item.botId === id).id });
  assert.deepEqual(bots.handle("/bots/history", { bot: id }).runs.map(item => [item.ask, item.state]), [["Go", "stopped"]]);
  assert.deepEqual(bots.handle("/bots/calendar", { year: 2026, zone: "UTC" }).days["2026-12-30"][id], [1, 0]);
  for (const bad of [{ limit: 0 }, { limit: 9999 }, { skip: -1 }, { from: "x" }, { other: 1 }]) assert.throws(() => bots.handle("/bots/history", bad));
  for (const bad of [{}, { year: "2026" }, { year: 2026, zone: "Mars/Base" }]) assert.throws(() => bots.handle("/bots/calendar", bad));
  await bots.handle("/bots/remove", { id });
  assert.deepEqual(bots.handle("/bots/history", { bot: id }).runs, []);
});
