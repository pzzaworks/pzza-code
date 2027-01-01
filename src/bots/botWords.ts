import { wallTime, type BotSchedule } from "../../server/lib/bot-schedule.js";
import { dayDate } from "../ui/calendar";
import { LOCAL_ZONE, cityOf } from "../ui/timeZones";
import type { BotRun } from "./botApi";

// Times and schedules in words.

const DAY_MS = 24 * 60 * 60 * 1000;
/** Monday first, as the day picker shows them; 0 is Sunday. */
export const WEEK = [1, 2, 3, 4, 5, 6, 0] as const;
export const DAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"] as const;

export const clock = (at: number) => { const date = new Date(at); return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`; };

/** "today 09:00", "tomorrow 09:00", "Friday 09:00", "12 Mar 09:00", on this machine's clock or a zone's. */
export function dayAndTime(at: number, now: number, zone?: string): string {
  const [day, time] = wallTime(at, zone).split("T");
  const date = dayDate(day);
  const days = Math.round((date.getTime() - dayDate(wallTime(now, zone).slice(0, 10)).getTime()) / DAY_MS);
  const name = days === 0 ? "today" : days === 1 ? "tomorrow" : days === -1 ? "yesterday" : days > 1 && days < 7 ? DAY_NAMES[date.getDay()]
    : date.toLocaleDateString("en-GB", { day: "numeric", month: "short" });
  return `${name} ${time}`;
}

/** When it was, as short as it can be said: "14:02", "yesterday", "Friday", "12 Mar". */
export function shortWhen(at: number, now: number): string {
  const name = dayAndTime(at, now).replace(/ [\d:]+$/, "");
  const days = (now - at) / DAY_MS;
  return name === "today" || days < 0 ? clock(at) : days < 6 && name !== "yesterday" ? DAY_NAMES[new Date(at).getDay()] : name;
}

export const sentence = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** Whose clock a time is on, " New York time"; nothing when it is this machine's. */
const zoneWords = (zone?: string) => (!zone || zone === LOCAL_ZONE ? "" : zone === "UTC" ? " UTC" : ` ${cityOf(zone)} time`);

/** "in 5m", "in 3h"; anything further off by its day and time. */
export function untilWords(at: number, now: number): string {
  const minutes = Math.ceil((at - now) / 60000);
  if (minutes <= 1) return "in a minute";
  if (minutes < 60) return `in ${minutes}m`;
  return minutes < 6 * 60 ? `in ${Math.round(minutes / 60)}h` : dayAndTime(at, now);
}

export function intervalWords(minutes: number): string {
  if (minutes % 1440 === 0) return minutes === 1440 ? "every day" : `every ${minutes / 1440} days`;
  if (minutes % 60 === 0) return minutes === 60 ? "every hour" : `every ${minutes / 60} hours`;
  return `every ${minutes} minutes`;
}

function daysWords(days: readonly number[]): string {
  const has = (list: readonly number[]) => days.length === list.length && list.every((day) => days.includes(day));
  if (days.length === 7) return "every day";
  if (has([1, 2, 3, 4, 5])) return "weekdays";
  if (has([0, 6])) return "weekends";
  if (days.length === 1) return `every ${DAY_NAMES[days[0]]}`;
  return WEEK.filter((day) => days.includes(day)).map((day) => DAY_NAMES[day].slice(0, 3)).join(", ");
}

/** "weekdays at 09:00", "every 2 hours", "tomorrow 09:00 New York time". */
export function scheduleWords(when: BotSchedule, now: number): string {
  if (when.kind === "once") return `${dayAndTime(when.at, now, when.zone)}${zoneWords(when.zone)}`;
  return when.kind === "every" ? intervalWords(when.minutes) : `${daysWords(when.days)} at ${when.time}${zoneWords(when.zone)}`;
}

export function lengthWords(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  return minutes < 60 ? `${minutes}m${seconds % 60 ? ` ${seconds % 60}s` : ""}` : `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

export const RUN_WORDS: Record<BotRun["state"], string> = {
  queued: "Up next", starting: "Waking up", working: "Working", waiting: "Needs you", done: "Done", failed: "Failed", stopped: "Stopped", missed: "Missed",
};
/** The Tasks tones, so a state has one color in both windows. */
export const RUN_TONE: Record<BotRun["state"], string> = {
  queued: "muted", starting: "working", working: "working", waiting: "needs-you", done: "review", failed: "danger", stopped: "muted", missed: "muted",
};
