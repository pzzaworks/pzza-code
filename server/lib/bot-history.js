// Everything the bots ever did, one line a run, kept long after a run itself
// (its order in full and its screen, see bots.js) is gone: what the calendar in
// the Bots window shows. A file per month, only ever added to, so a new line
// costs the same in December as in January and a year is read once.
import fs from "node:fs";
import path from "node:path";
import { wallTime } from "./bot-schedule.js";

const ASK_MAX = 240, SAID_MAX = 320;
const MONTH = /^\d{4}-\d{2}$/;
const STATES = new Set(["done", "failed", "stopped", "missed"]);
const monthOf = (at) => new Date(at).toISOString().slice(0, 7);
const short = (text, max) => { const flat = text.replace(/\s+/g, " ").trim(); return flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}…` : flat; };
const isMoment = (value) => Number.isSafeInteger(value) && value > 0;

/** A run as it is remembered, or null for one that never began. `at` is when it did. */
export function historyEntry(run) {
  if (run.endedAt === null || (run.startedAt === null && run.state !== "missed")) return null;
  return {
    id: run.id, bot: run.botId, ...(run.jobId ? { job: run.jobId } : {}), state: run.state, at: run.startedAt ?? run.at, end: run.endedAt,
    ask: short(run.prompt, ASK_MAX), ...(run.note ?? run.said ? { said: short(run.note ?? run.said, SAID_MAX) } : {}),
  };
}

function readLine(line) {
  try { return readEntry(JSON.parse(line)); } catch { return null; } // a line cut short by a crash
}
function readEntry(value) {
  return typeof value?.id === "string" && typeof value.bot === "string" && STATES.has(value.state) && isMoment(value.at) && isMoment(value.end) && typeof value.ask === "string" ? value : null;
}

/** `dir` null keeps nothing on disk. */
export function createBotHistory(dir = null, { now = Date.now } = {}) {
  const files = new Map();
  const counted = new Map();
  let known = null;

  const fileOf = (month) => path.join(dir, `${month}.jsonl`);
  /** The months there are, oldest first. */
  function months() {
    if (!known) {
      known = new Set();
      if (dir) try { for (const name of fs.readdirSync(dir)) if (name.endsWith(".jsonl") && MONTH.test(name.slice(0, -6))) known.add(name.slice(0, -6)); } catch { /* none yet */ }
    }
    return [...known].sort();
  }
  function read(month) {
    if (!files.has(month)) {
      let text = "";
      if (dir) try { text = fs.readFileSync(fileOf(month), "utf8"); } catch { /* none that month */ }
      files.set(month, text.split("\n").map(readLine).filter(Boolean));
    }
    return files.get(month);
  }

  function add(entry) {
    const month = monthOf(entry.end);
    const list = read(month);
    if (list.some(item => item.id === entry.id)) return;
    const fresh = !months().includes(month);
    if (dir) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      fs.appendFileSync(fileOf(month), `${JSON.stringify(entry)}\n`, { mode: 0o600 });
    }
    list.push(entry);
    known.add(month);
    for (const key of counted.keys()) if (key.startsWith(month)) counted.delete(key);
    if (fresh) prune();
  }

  /** This year and the one before it stay. */
  function prune() {
    const first = `${new Date(now()).getUTCFullYear() - 1}-01`;
    for (const month of months()) if (month < first) { if (dir) fs.rmSync(fileOf(month), { force: true }); known.delete(month); files.delete(month); }
  }

  /** All there is of one bot, for the device it moves to. */
  const of = (bot) => months().flatMap(month => read(month).filter(entry => entry.bot === bot));
  /** Takes in what another device remembered of a bot. */
  function take(bot, entries) {
    const byMonth = new Map();
    for (const entry of entries.map(readEntry)) if (entry?.bot === bot) {
      const month = monthOf(entry.end);
      byMonth.set(month, [...(byMonth.get(month) ?? []), entry]);
    }
    for (const [month, added] of byMonth) {
      const known = read(month), ids = new Set(known.map(entry => entry.id));
      write(month, [...known, ...added.filter(entry => !ids.has(entry.id))].sort((a, b) => a.end - b.end));
    }
    counted.clear();
    prune();
  }
  /** A month as a whole. */
  function write(month, list) {
    if (dir) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const next = `${fileOf(month)}.${process.pid}.tmp`;
      fs.writeFileSync(next, list.map(entry => `${JSON.stringify(entry)}\n`).join(""), { mode: 0o600 });
      fs.renameSync(next, fileOf(month));
    }
    files.set(month, list);
    known.add(month);
  }

  /** A deleted bot is forgotten here too. */
  function forget(bot) {
    for (const month of months()) {
      const list = read(month), left = list.filter(entry => entry.bot !== bot);
      if (left.length === list.length) continue;
      write(month, left);
    }
    counted.clear();
  }

  /** The files a stretch of time can be in: a run is filed by when it ended. */
  const within = (from, to) => months().filter(month => month >= monthOf(from) && (to >= now() || month <= monthOf(to + 31 * 86400000)));

  /** How many runs each bot had on each day of a year, on the clock of `zone`: { "2026-12-30": { bot: [runs, failed] } }. */
  function days(year, zone) {
    const result = {};
    for (const month of within(Date.UTC(year, 0, 0), Date.UTC(year + 1, 0, 2))) {
      const key = `${month}:${zone ?? ""}`;
      if (!counted.has(key)) {
        const own = {};
        for (const { bot, at, state } of read(month)) {
          const count = (own[wallTime(at, zone).slice(0, 10)] ??= {})[bot] ??= [0, 0];
          count[0]++;
          if (state === "failed" || state === "missed") count[1]++;
        }
        counted.set(key, own);
      }
      // A run over midnight at a month's end is filed in the next one.
      for (const [day, bots] of Object.entries(counted.get(key))) if (day.startsWith(`${year}-`)) {
        const sum = result[day] ??= {};
        for (const [bot, [runs, failed]] of Object.entries(bots)) sum[bot] = [(sum[bot]?.[0] ?? 0) + runs, (sum[bot]?.[1] ?? 0) + failed];
      }
    }
    return result;
  }

  /** Runs that began in a stretch of time, newest first, `limit` of them after the first `skip`. Reads no month it does not need. */
  function list({ bot, from = 1, to = now() + 1, skip = 0, limit = 50 }) {
    const found = [];
    for (const month of within(from, to).reverse()) {
      found.push(...read(month).filter(entry => (!bot || entry.bot === bot) && entry.at >= from && entry.at < to));
      if (found.length > skip + limit) break;
    }
    found.sort((a, b) => b.at - a.at || (a.id < b.id ? 1 : -1));
    return { runs: found.slice(skip, skip + limit), more: found.length > skip + limit };
  }

  return { add, forget, of, take, days, list, empty: () => !months().length };
}
