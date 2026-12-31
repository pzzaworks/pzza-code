// What an agent planned for itself inside its session: Claude Code sets such
// wake-ups there, and they are gone with the conversation. When a bot leaves
// one, those that are still to come become jobs of the bot.
import { BOT_EVERY_MIN } from "./bot-schedule.js";

/** A repeating wake-up ends by itself after this long. */
const LASTS_MS = 30 * 24 * 60 * 60000;

/** The wake-ups of a conversation that would still go off. */
export const wakeupsToCome = (wakeups, now) => wakeups.filter(item => (item.recurring ? now - item.madeAt < LASTS_MS : item.at > now));

/** The weekdays of a cron field, 0 = Sunday, or null for one that is not a plain list of days. */
function weekdays(field) {
  if (field === "*") return [0, 1, 2, 3, 4, 5, 6];
  const days = new Set();
  for (const part of field.split(",")) {
    const [, from, to = from] = /^([0-7])(?:-([0-7]))?$/.exec(part) ?? [];
    if (from === undefined || Number(to) < Number(from)) return null;
    for (let day = Number(from); day <= Number(to); day++) days.add(day % 7);
  }
  return [...days].sort();
}

/** When a bot's job would go off like the wake-up, or null when jobs have no such schedule. */
export function wakeupSchedule({ cron, recurring, at }) {
  if (!recurring) return { kind: "once", at };
  const [minute, hour, day, month, week, ...more] = cron.trim().split(/\s+/);
  if (more.length || week === undefined || day !== "*" || month !== "*") return null;
  const days = weekdays(week);
  const [, every] = /^\*\/(\d+)$/.exec(minute) ?? [];
  if (hour === "*" && week === "*") {
    if (every && Number(every) >= BOT_EVERY_MIN && 60 % Number(every) === 0) return { kind: "every", minutes: Number(every) };
    return /^\d+$/.test(minute) ? { kind: "every", minutes: 60 } : null;
  }
  if (!days || !/^\d+$/.test(minute) || !/^\d+$/.test(hour) || Number(minute) > 59 || Number(hour) > 23) return null;
  return { kind: "weekly", time: `${hour.padStart(2, "0")}:${minute.padStart(2, "0")}`, days };
}
