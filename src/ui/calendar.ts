// Days and times as the pickers write them: "2026-12-31", "09:00", and both
// joined by a T, on whichever clock they are picked for.

const two = (value: number) => String(value).padStart(2, "0");
export const dayValue = (date: Date) => `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}`;
export const timeValue = (hour: number, minute: number) => `${two(hour)}:${two(minute)}`;
/** Noon, so a clock change never moves it to the day before or after. */
export function dayDate(day: string): Date {
  const [year, month, date] = day.split("-").map(Number);
  return new Date(year, month - 1, date, 12);
}
export function addDays(day: string, count: number): string {
  const date = dayDate(day);
  date.setDate(date.getDate() + count);
  return dayValue(date);
}
/** The same day `count` months on, or that month's last day when it has no such day. */
export function addMonths(day: string, count: number): string {
  const date = dayDate(day);
  const last = new Date(date.getFullYear(), date.getMonth() + count + 1, 0, 12);
  last.setDate(Math.min(date.getDate(), last.getDate()));
  return dayValue(last);
}
/** The weeks that hold this day's month, Monday first, with the days around it that fill them up. */
export function monthWeeks(day: string): string[][] {
  const date = dayDate(day);
  const first = `${day.slice(0, 7)}-01`;
  const lead = (dayDate(first).getDay() + 6) % 7;
  const length = new Date(date.getFullYear(), date.getMonth() + 1, 0).getDate();
  return Array.from({ length: Math.ceil((lead + length) / 7) }, (_, week) => Array.from({ length: 7 }, (_, at) => addDays(first, week * 7 + at - lead)));
}

/** A time as people type it: "9", "930", "9:30", "21.05", "9:30 pm". Null when it is none. */
export function parseTime(text: string): string | null {
  const match = /^(\d{1,2})(?:[:. ]?(\d{2}))?\s*([ap])?\.?(?:m\.?)?$/i.exec(text.trim());
  if (!match) return null;
  const minute = Number(match[2] ?? 0);
  let hour = Number(match[1]);
  if (match[3]) {
    if (hour < 1 || hour > 12) return null;
    hour = (hour % 12) + (match[3].toLowerCase() === "p" ? 12 : 0);
  }
  return hour < 24 && minute < 60 ? timeValue(hour, minute) : null;
}
