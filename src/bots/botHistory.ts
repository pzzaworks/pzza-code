import { useEffect, useState } from "react";
import { LOCAL_ZONE } from "../ui/timeZones";
import { fetchBotCalendar, fetchBotHistory, type BotDays, type BotPast } from "./botApi";
import { useBots } from "./botStore";

// What the bots did beyond the runs of the list: read from the device agent a
// stretch at a time, and again only once a run has ended.

const PAGE = 200;
const NONE: BotDays = new Map();
/** Changes when there is something new to read. */
const useStamp = () => useBots((state) => state.runs.reduce((latest, run) => Math.max(latest, run.endedAt ?? 0), state.bots.length));

/** The runs of each day of these years, by day and bot; none are read for no years. */
export function useBotDays(years: readonly number[]): BotDays {
  const stamp = useStamp();
  const [read, setRead] = useState<BotDays>(NONE);
  const wanted = years.join();
  useEffect(() => {
    if (!wanted) return;
    let current = true;
    // A missed reading keeps what is shown; the next run that ends reads again.
    void Promise.all(wanted.split(",").map((year) => fetchBotCalendar(Number(year), LOCAL_ZONE)))
      .then((parts) => { if (current) setRead(new Map(parts.flatMap((part) => [...part]))); }, () => {});
    return () => { current = false; };
  }, [wanted, stamp]);
  return read;
}

export interface PastRuns { runs: BotPast[]; more: boolean; loaded: boolean }
/** The newest `count` runs that began in a stretch of time; none are read while `count` is 0. */
export function useBotHistory({ bot, from, to, count }: { bot?: string; from?: number; to?: number; count: number }): PastRuns {
  const stamp = useStamp();
  const [read, setRead] = useState<PastRuns & { of: string }>({ runs: [], more: false, loaded: false, of: "" });
  const of = [bot, from, to].join();
  useEffect(() => {
    if (!count) return;
    let current = true;
    void (async () => {
      const runs: BotPast[] = [];
      let more = true;
      while (current && more && runs.length < count) {
        const page = await fetchBotHistory({ bot, from, to, skip: runs.length, limit: Math.min(PAGE, count - runs.length) });
        runs.push(...page.runs);
        more = page.more && page.runs.length > 0;
      }
      if (current) setRead({ runs, more, loaded: true, of });
    })().catch(() => {});
    return () => { current = false; };
  }, [of, bot, from, to, count, stamp]);
  // Another stretch never shows the runs of the one before it.
  return read.of === of ? read : { runs: [], more: false, loaded: false };
}
