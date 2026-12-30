// When a bot's job runs, shared by the device agent (which runs it) and the
// app (which shows what is coming up). Clock times are those of the schedule's
// time zone, or this machine's own when it names none, so "09:00 on weekdays"
// stays 09:00 there through a daylight saving change.
//
//   { kind: "once", at, zone? }       one moment (epoch ms), shown in that zone
//   { kind: "every", minutes }        a fixed interval
//   { kind: "weekly", time, days, zone? }  a clock time on some weekdays (0 = Sunday)

export const BOT_EVERY_MIN = 5;
export const BOT_EVERY_MAX = 7 * 24 * 60;
const TIME = /^([01]\d|2[0-3]):([0-5]\d)$/;

const ZONE = /^[A-Za-z][A-Za-z0-9_+-]*(\/[A-Za-z0-9_+-]+)*$/;
const DAY_MS = 24 * 60 * 60 * 1000;

const clocks = new Map();
function clockOf(zone) {
  let clock = clocks.get(zone);
  if (!clock) {
    clock = new Intl.DateTimeFormat("en-US", { timeZone: zone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" });
    clocks.set(zone, clock);
  }
  return clock;
}

/** A name of the time zone database this runtime knows, such as "Europe/Istanbul". */
export function isTimeZone(value) {
  if (typeof value !== "string" || value.length > 64 || !ZONE.test(value)) return false;
  try { clockOf(value); return true; } catch { return false; }
}

// The zone's clock at a moment, as if it were UTC.
function clockAsUtc(at, zone) {
  const parts = {};
  for (const { type, value } of clockOf(zone).formatToParts(at)) parts[type] = Number(value);
  return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
}
const offsetAt = (at, zone) => clockAsUtc(at, zone) - Math.floor(at / 1000) * 1000;

/** What a clock shows at a moment, "2026-12-31T09:00"; this machine's own without a zone. */
export function wallTime(at, zone) {
  if (zone) return new Date(clockAsUtc(at, zone)).toISOString().slice(0, 16);
  const date = new Date(at);
  return new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate(), date.getHours(), date.getMinutes())).toISOString().slice(0, 16);
}

/**
 * The moment a clock shows this time. As with local dates, a time that comes
 * twice is the first one, and one the clock skips is that much later.
 */
export function wallMoment(wall, zone) {
  if (!zone) return new Date(wall).getTime();
  const asUtc = Date.parse(`${wall}:00Z`);
  const before = offsetAt(asUtc - DAY_MS, zone);
  const after = offsetAt(asUtc + DAY_MS, zone);
  for (const offset of [before, after]) if (offsetAt(asUtc - offset, zone) === offset) return asUtc - offset;
  return asUtc - before;
}

const only = (value, keys) => Object.keys(value).every(key => keys.includes(key));

/** The schedule in its normal form, or null when it is not one. */
export function readBotSchedule(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  if (value.zone !== undefined && !isTimeZone(value.zone)) return null;
  const zone = value.zone === undefined ? {} : { zone: value.zone };
  if (value.kind === "once") {
    return only(value, ["kind", "at", "zone"]) && Number.isSafeInteger(value.at) && value.at > 0 ? { kind: "once", at: value.at, ...zone } : null;
  }
  if (value.kind === "every") {
    return only(value, ["kind", "minutes"]) && Number.isInteger(value.minutes) && value.minutes >= BOT_EVERY_MIN && value.minutes <= BOT_EVERY_MAX
      ? { kind: "every", minutes: value.minutes } : null;
  }
  if (value.kind === "weekly") {
    if (!only(value, ["kind", "time", "days", "zone"]) || typeof value.time !== "string" || !TIME.test(value.time) || !Array.isArray(value.days)) return null;
    const days = [...new Set(value.days)].sort((a, b) => a - b);
    return days.length && days.every(day => Number.isInteger(day) && day >= 0 && day <= 6) ? { kind: "weekly", time: value.time, days, ...zone } : null;
  }
  return null;
}

/**
 * The first run strictly after `after`, or null when there is none. `anchor`
 * is a time an interval already ran (or was due) at, so it keeps its rhythm.
 */
export function nextBotRun(schedule, after, anchor = after) {
  if (schedule.kind === "once") return schedule.at > after ? schedule.at : null;
  if (schedule.kind === "every") {
    const step = schedule.minutes * 60000;
    return anchor > after ? anchor : anchor + (Math.floor((after - anchor) / step) + 1) * step;
  }
  const today = Date.parse(`${wallTime(after, schedule.zone).slice(0, 10)}T00:00:00Z`);
  // Eight days reach the same weekday next week when today's time has passed.
  for (let offset = 0; offset <= 7; offset++) {
    const day = new Date(today + offset * DAY_MS);
    if (!schedule.days.includes(day.getUTCDay())) continue;
    const at = wallMoment(`${day.toISOString().slice(0, 10)}T${schedule.time}`, schedule.zone);
    if (at > after) return at;
  }
  return null;
}
