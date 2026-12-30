export type BotSchedule =
  | { kind: "once"; at: number; zone?: string }
  | { kind: "every"; minutes: number }
  | { kind: "weekly"; time: string; days: number[]; zone?: string };
export const BOT_EVERY_MIN: number;
export const BOT_EVERY_MAX: number;
export function isTimeZone(value: unknown): value is string;
export function wallTime(at: number, zone?: string): string;
export function wallMoment(wall: string, zone?: string): number;
export function readBotSchedule(value: unknown): BotSchedule | null;
export function nextBotRun(schedule: BotSchedule, after: number, anchor?: number): number | null;
