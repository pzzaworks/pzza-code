import { nextBotRun, wallMoment } from "../../server/lib/bot-schedule.js";
import { addDays, dayDate, dayValue } from "../ui/calendar";
import type { BotJob } from "./botApi";

// What is still to come on each day, worked out from the jobs: a year of them
// without walking through every run of a job that comes every five minutes.

const MINUTE = 60000;
/** How many times each bot is due on each day, by day and bot. */
export type PlannedDays = Map<string, Map<string, number>>;

export function dayStart(day: string): number {
  const [year, month, date] = day.split("-").map(Number);
  return new Date(year, month - 1, date).getTime();
}
export const dayEnd = (day: string) => dayStart(addDays(day, 1));

/** Every day from `first` to `last`, both included. */
export function daysBetween(first: string, last: string): string[] {
  const days: string[] = [];
  for (let day = first; day <= last; day = addDays(day, 1)) days.push(day);
  return days;
}

/** How often the jobs that are on come up on each day from `first` to `last`. */
export function plannedDays(jobs: readonly BotJob[], first: string, last: string): PlannedDays {
  const planned: PlannedDays = new Map();
  const add = (day: string, bot: string, count: number) => {
    if (count <= 0 || day < first || day > last) return;
    const bots = planned.get(day) ?? new Map<string, number>();
    bots.set(bot, (bots.get(bot) ?? 0) + count);
    planned.set(day, bots);
  };
  const days = daysBetween(first, last);
  for (const { botId, when, nextAt, enabled } of jobs) {
    if (!enabled || nextAt === null) continue;
    if (when.kind === "once") add(dayValue(new Date(nextAt)), botId, 1);
    else if (when.kind === "every") {
      const step = when.minutes * MINUTE;
      const before = (at: number) => Math.max(0, Math.ceil((at - nextAt) / step));
      for (const day of days) add(day, botId, before(dayEnd(day)) - before(dayStart(day)));
    } else {
      // The weekday is the one in the job's own zone; the day it is shown on is this machine's.
      for (const day of [addDays(first, -1), ...days, addDays(last, 1)]) {
        if (!when.days.includes(dayDate(day).getDay())) continue;
        const at = wallMoment(`${day}T${when.time}`, when.zone);
        if (at >= nextAt) add(dayValue(new Date(at)), botId, 1);
      }
    }
  }
  return planned;
}

/** Every time a job is due in a stretch of time, `most` at the most. */
export function dueTimes(job: BotJob, from: number, until: number, most = 300): number[] {
  const times: number[] = [];
  let at = job.nextAt;
  if (at !== null && at < from) at = nextBotRun(job.when, from - 1, at);
  while (at !== null && at < until && times.length < most) {
    times.push(at);
    at = nextBotRun(job.when, at, at);
  }
  return times;
}

/** How strong a day is drawn, 0 to 4, next to the busiest one. */
export const dayLevel = (count: number, busiest: number): number => (count <= 0 ? 0 : Math.max(1, Math.ceil((count / Math.max(busiest, 4)) * 4)));
