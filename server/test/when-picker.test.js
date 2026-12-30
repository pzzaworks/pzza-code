import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";

const built = await build({ entryPoints: ["src/ui/calendar.ts"], bundle: true, write: false, format: "esm", platform: "node", logLevel: "silent" });
const { addDays, addMonths, monthWeeks, parseTime } = await import(`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString("base64")}`);

test("a typed time is read however people write it", () => {
  const read = { "9": "09:00", "930": "09:30", "0930": "09:30", "9:30": "09:30", "21.05": "21:05", "9 pm": "21:00", "12am": "00:00", "12:15 PM": "12:15", "9:30 p.m.": "21:30", "23:59": "23:59" };
  for (const [text, time] of Object.entries(read)) assert.equal(parseTime(text), time, text);
  for (const text of ["", "24:00", "9:60", "13 pm", "0am", "noon", "9:5", "-9"]) assert.equal(parseTime(text), null, text);
});

test("days and months step over their ends", () => {
  assert.equal(addDays("2026-12-31", 1), "2027-01-01");
  assert.equal(addDays("2028-03-01", -1), "2028-02-29");
  assert.equal(addMonths("2026-12-31", 2), "2027-02-28");
  assert.equal(addMonths("2027-01-15", -1), "2026-12-15");
});

test("a month is whole weeks from Monday, every day once", () => {
  const december = monthWeeks("2026-12-30");
  assert.deepEqual([december[0][0], december.at(-1)[6], december.length], ["2026-11-30", "2027-01-03", 5]);
  // February 2027 starts on a Monday and fills exactly four weeks.
  assert.deepEqual([monthWeeks("2027-02-10").length, monthWeeks("2027-02-10")[0][0]], [4, "2027-02-01"]);
  for (let day = "2026-01-15"; day < "2029-01-01"; day = addMonths(day, 1)) {
    const days = monthWeeks(day).flat();
    assert.equal(new Set(days).size, days.length);
    assert.equal(days.filter((item) => item.startsWith(day.slice(0, 7))).length, new Date(Number(day.slice(0, 4)), Number(day.slice(5, 7)), 0).getDate());
  }
});
