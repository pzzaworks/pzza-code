import { useMemo, useState } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { StatusDot } from "../tasks/TaskParts";
import { Segmented } from "../ui/Segmented";
import { addDays, addMonths, dayDate, dayValue, monthWeeks } from "../ui/calendar";
import type { Bot, BotDays, BotJob, BotPast } from "./botApi";
import { dayEnd, dayLevel, dayStart, dueTimes, plannedDays, type PlannedDays } from "./botCalendar";
import { BotFace } from "./BotFace";
import { useBotDays, useBotHistory } from "./botHistory";
import { MoreLines } from "./MoreLines";
import { activeRun, useBots, useBotsUi } from "./botStore";
import { RUN_TONE, RUN_WORDS, WEEK, DAY_NAMES, clock, dayAndTime, lengthWords, scheduleWords } from "./botWords";

// What the bots did and will do: a day with a lane per bot, a month with who
// worked on each day, a year with all its months. Past days come from the
// history the device keeps, days ahead from the jobs.

type Span = "day" | "month" | "year";
const SPANS = [{ value: "day", label: "Day" }, { value: "month", label: "Month" }, { value: "year", label: "Year" }] as const;
const DAY_MS = 24 * 60 * 60 * 1000;
/** Two days of a job that comes every five minutes. */
const DAY_RUNS = 600;
const LIST_FIRST = 6, LIST_STEP = 20, CELL_BOTS = 3;

const worded = (day: string, options: Intl.DateTimeFormatOptions) => dayDate(day).toLocaleDateString("en-GB", options);
const times = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;
const jobsAhead = (jobs: readonly BotJob[], bots: readonly Bot[]) => jobs.filter((job) => job.enabled && bots.some((bot) => bot.id === job.botId && !bot.paused));

export function BotsCalendar({ now }: { now: number }) {
  const today = dayValue(new Date(now));
  const [span, setSpan] = useState<Span>("day");
  // None is today, also once midnight has passed.
  const [picked, setPicked] = useState<string | null>(null);
  const day = picked ?? today;
  const year = Number(day.slice(0, 4)), thisYear = Number(today.slice(0, 4));
  const show = (next: string) => setPicked(next === today ? null : next);
  const step = (count: number) => (span === "day" ? addDays(day, count) : addMonths(day, span === "month" ? count : count * 12));
  // The history holds this year and the one before it; plans are shown up to the end of the next.
  const reachable = (next: string) => Math.abs(Number(next.slice(0, 4)) - thisYear) <= 1;
  const title = span === "year" ? String(year) : span === "month" ? worded(day, { month: "long", year: "numeric" })
    : worded(day, { weekday: "long", day: "numeric", month: "long", ...(year === thisYear ? {} : { year: "numeric" }) });
  const here = span === "day" ? day === today : span === "month" ? day.slice(0, 7) === today.slice(0, 7) : year === thisYear;
  return (
    <section className="bot-calendar" aria-label="Calendar">
      <header>
        <h3 aria-live="polite">{title}</h3>
        <button type="button" className="icon-btn" aria-label={`Previous ${span}`} title={`Previous ${span}`} disabled={!reachable(step(-1))} onClick={() => show(step(-1))}><ChevronLeft size={16} aria-hidden="true" /></button>
        <button type="button" className="icon-btn" aria-label={`Next ${span}`} title={`Next ${span}`} disabled={!reachable(step(1))} onClick={() => show(step(1))}><ChevronRight size={16} aria-hidden="true" /></button>
        {here ? null : <button type="button" className="bot-quick" onClick={() => setPicked(null)}>Today</button>}
        <Segmented<Span> size="sm" value={span} options={SPANS} onChange={setSpan} ariaLabel="Show a day, a month or a year" />
      </header>
      {span === "day" ? <Day key={day} day={day} today={today} now={now} />
        : span === "month" ? <Month day={day} today={today} onDay={(next) => { show(next); setSpan("day"); }} />
        : <Year year={year} today={today} onDay={(next) => { show(next); setSpan("day"); }} onMonth={(next) => { show(next); setSpan("month"); }} />}
    </section>
  );
}

// ------------------------------------------------------------------- a day

function Day({ day, today, now }: { day: string; today: string; now: number }) {
  const { bots, jobs, runs } = useBots();
  const { go } = useBotsUi.getState();
  const from = dayStart(day), until = dayEnd(day), length = until - from;
  // A day further back for what ran on past midnight.
  const read = useBotHistory({ from: from - DAY_MS, to: until, count: day <= today ? DAY_RUNS : 0 });
  const place = (at: number) => `${Math.min(100, Math.max(0, ((at - from) / length) * 100))}%`;
  const hours = Array.from({ length: 7 }, (_, index) => new Date(from).setHours((index + 1) * 3, 0, 0, 0));
  const ahead = day < today ? [] : jobsAhead(jobs, bots).map((job) => ({ job, due: dueTimes(job, Math.max(from, now), until) })).filter(({ due }) => due.length);
  const did = read.runs.filter((run) => run.startedAt >= from && bots.some((bot) => bot.id === run.botId));
  const lanes = bots.map((bot) => {
    const active = day <= today ? activeRun(runs, bot.id) : undefined;
    const bars: { id: string; state: BotPast["state"]; start: number; end: number; prompt: string }[] = read.runs.filter((run) => run.botId === bot.id && run.endedAt > from)
      .map((run) => ({ id: run.id, state: run.state, start: run.startedAt, end: run.endedAt, prompt: run.prompt }));
    if (active?.startedAt && active.startedAt < until && now > from) bars.push({ id: active.id, state: active.state, start: active.startedAt, end: Math.min(now, until), prompt: active.prompt });
    return { bot, bars, due: ahead.filter(({ job }) => job.botId === bot.id) };
  }).filter((lane) => lane.bars.length || lane.due.length);
  return (
    <>
      {lanes.length ? (
        <div className={`bot-day ${day === today ? "is-today" : ""}`} style={{ ["--now-part" as string]: (now - from) / length }}>
          <div className="bot-hours" aria-hidden="true"><div>{hours.map((at) => <span key={at} style={{ left: place(at) }}>{clock(at)}</span>)}</div></div>
          {lanes.map(({ bot, bars, due }) => {
            const count = due.reduce((sum, item) => sum + item.due.length, 0);
            return (
              <button key={bot.id} type="button" className={`bot-lane ${bot.paused ? "is-paused" : ""}`} aria-label={`${bot.name}: ${times(bars.length, "run")}, ${count} ahead`} onClick={() => go({ kind: "bot", id: bot.id })}>
                <span className="bot-lane-name">{bot.name}</span>
                <span className="bot-lane-track">
                  {hours.map((at) => <span key={at} className="bot-lane-hour" style={{ left: place(at) }} />)}
                  {bars.map(({ id, state, start, end, prompt }) => (
                    <span key={id} className={`bot-bar task-tone-${RUN_TONE[state]} ${state === "missed" ? "is-missed" : ""}`} title={`${clock(start)} ${RUN_WORDS[state]}: ${prompt.slice(0, 120)}`}
                      style={{ left: place(start), width: `calc(${(Math.max(0, Math.min(end, until) - Math.max(start, from)) / length) * 100}% + 4px)` }} />
                  ))}
                  {due.flatMap(({ job, due: all }) => all.map((at) => <span key={`${job.id}:${at}`} className="bot-due" title={`${clock(at)}: ${job.prompt.slice(0, 120)}`} style={{ left: place(at) }} />))}
                </span>
              </button>
            );
          })}
        </div>
      ) : read.loaded || day > today ? <p className="bot-none">{day < today ? "The bots had this day off." : day > today ? "Nothing is planned for this day." : "Nothing ran today, and nothing more is planned."}</p> : null}
      {ahead.length ? <Ahead items={ahead} now={now} /> : null}
      {day === today ? <Lately now={now} /> : did.length ? <Done title="What they did" runs={did} now={now} /> : null}
    </>
  );
}

/** The jobs still to come that day, one line each however often they run. */
function Ahead({ items, now }: { items: readonly { job: BotJob; due: number[] }[]; now: number }) {
  const bots = useBots((state) => state.bots);
  const { go } = useBotsUi.getState();
  const [all, setAll] = useState(false);
  const sorted = [...items].sort((a, b) => a.due[0] - b.due[0]);
  return (
    <section aria-labelledby="bots-ahead">
      <h3 id="bots-ahead" className="bot-heading">Coming up</h3>
      <ul className="bot-lines">
        {(all ? sorted : sorted.slice(0, LIST_FIRST)).map(({ job, due }) => {
          const bot = bots.find((item) => item.id === job.botId);
          return bot ? (
            <li key={job.id}>
              <BotFace agent={bot.agent.id} mascot={bot.mascot} color={bot.color} mood="awake" size={bot.mascot === "agent" ? 24 : 32} />
              <button type="button" className="bot-line" onClick={() => go({ kind: "bot", id: bot.id })}><strong>{bot.name}</strong><span>{job.prompt}</span></button>
              <span className="bot-next" title={scheduleWords(job.when, now)}>{clock(due[0])}{due.length > 1 ? `, then ${due.length - 1} more` : ""}</span>
            </li>
          ) : null;
        })}
      </ul>
      {sorted.length > LIST_FIRST ? <MoreLines onClick={() => setAll(!all)}>{all ? "Show fewer" : `Show all ${sorted.length} jobs`}</MoreLines> : null}
    </section>
  );
}

/** The newest runs of any day. */
function Lately({ now }: { now: number }) {
  const [shown, setShown] = useState(LIST_FIRST);
  const { runs, more, loaded } = useBotHistory({ count: shown });
  return loaded ? <Runs title="Lately" runs={runs} now={now} more={more} shown={shown} onShow={setShown} /> : null;
}
/** The runs of one day, all of them read already. */
function Done({ title, runs, now }: { title: string; runs: readonly BotPast[]; now: number }) {
  const [shown, setShown] = useState(LIST_FIRST);
  return <Runs title={title} runs={runs.slice(0, shown)} now={now} more={runs.length > shown} shown={shown} onShow={setShown} />;
}

function Runs({ title, runs, now, more, shown, onShow }: { title: string; runs: readonly BotPast[]; now: number; more: boolean; shown: number; onShow: (count: number) => void }) {
  const bots = useBots((state) => state.bots);
  const { go } = useBotsUi.getState();
  return (
    <section aria-labelledby="bots-did">
      <h3 id="bots-did" className="bot-heading">{title}</h3>
      {runs.length ? (
        <ul className="bot-lines">
          {runs.map((run) => {
            const bot = bots.find((item) => item.id === run.botId);
            return bot ? (
              <li key={run.id}>
                <BotFace agent={bot.agent.id} mascot={bot.mascot} color={bot.color} mood="awake" size={bot.mascot === "agent" ? 24 : 32} />
                <button type="button" className="bot-line" title={run.prompt} onClick={() => go({ kind: "bot", id: bot.id })}>
                  <strong>{bot.name}{run.state === "done" ? null : <StatusDot tone={RUN_TONE[run.state]} label={RUN_WORDS[run.state]} />}</strong>
                  <span>{run.said ?? run.prompt}</span>
                </button>
                <time className="bot-next" dateTime={new Date(run.endedAt).toISOString()} title={run.state === "missed" ? undefined : `Took ${lengthWords(run.endedAt - run.startedAt)}`}>{dayAndTime(run.endedAt, now)}</time>
              </li>
            ) : null;
          })}
        </ul>
      ) : <p className="bot-none">Nothing done yet.</p>}
      {more ? <MoreLines onClick={() => onShow(shown === LIST_FIRST ? LIST_STEP : shown + LIST_STEP)}>Show more</MoreLines>
        : runs.length > LIST_FIRST ? <MoreLines onClick={() => onShow(LIST_FIRST)}>Show fewer</MoreLines> : null}
    </section>
  );
}

// ------------------------------------------------------- a month and a year

interface DayBot { bot: Bot; runs: number; failed: number; planned: number }
/** Who did or will do something on a day, the busiest first. */
function dayBots(day: string, bots: readonly Bot[], did: BotDays, planned: PlannedDays): DayBot[] {
  return bots.map((bot) => ({ bot, ...(did.get(day)?.get(bot.id) ?? { runs: 0, failed: 0 }), planned: planned.get(day)?.get(bot.id) ?? 0 }))
    .filter((item) => item.runs || item.planned).sort((a, b) => b.runs + b.planned - (a.runs + a.planned));
}
const total = (items: readonly DayBot[], key: "runs" | "failed" | "planned") => items.reduce((sum, item) => sum + item[key], 0);
function dayWords(items: readonly DayBot[]): string {
  const runs = total(items, "runs"), failed = total(items, "failed"), planned = total(items, "planned");
  return [runs ? times(runs, "run") : "", failed ? `${failed} went wrong` : "", planned ? `${planned} planned` : ""].filter(Boolean).join(", ") || "nothing";
}

/** How often on a day: done as a number, red when one went wrong, still to come in an open mark. */
function Counts({ items }: { items: readonly DayBot[] }) {
  const runs = total(items, "runs"), planned = total(items, "planned");
  return <>{runs ? <b className={total(items, "failed") ? "task-tone-danger" : ""}>{runs}</b> : null}{planned ? <i>{planned}</i> : null}</>;
}

function usePlanned(first: string, last: string, today: string): PlannedDays {
  const { bots, jobs } = useBots();
  return useMemo(() => (last < today ? new Map() : plannedDays(jobsAhead(jobs, bots), first < today ? today : first, last)), [bots, jobs, first, last, today]);
}

function Month({ day, today, onDay }: { day: string; today: string; onDay: (day: string) => void }) {
  const bots = useBots((state) => state.bots);
  const month = day.slice(0, 7);
  const days = useMemo(() => monthWeeks(`${month}-01`).flat(), [month]);
  const did = useBotDays([...new Set([days[0], days[days.length - 1]].map((item) => Number(item.slice(0, 4))))]);
  const planned = usePlanned(days[0], days[days.length - 1], today);
  return (
    <div className="bot-month">
      {WEEK.map((weekday) => <span key={weekday} className="bot-weekday" aria-hidden="true">{DAY_NAMES[weekday].slice(0, 3)}</span>)}
      {days.map((item) => {
        const here = dayBots(item, bots, did, planned);
        return (
          <button key={item} type="button" className={`bot-date ${item.startsWith(month) ? "" : "is-outside"} ${item === today ? "is-today" : ""}`} aria-current={item === today ? "date" : undefined}
            aria-label={`${worded(item, { weekday: "long", day: "numeric", month: "long" })}: ${dayWords(here)}`} title={here.map(({ bot, ...counts }) => `${bot.name}: ${dayWords([{ bot, ...counts }])}`).join("\n") || undefined} onClick={() => onDay(item)}>
            <span className="bot-date-day">{Number(item.slice(8))}</span>
            {here.length ? <span className="bot-date-bot bot-date-sum"><Counts items={here} /></span> : null}
            {here.slice(0, here.length > CELL_BOTS ? CELL_BOTS - 1 : CELL_BOTS).map((item) => <span key={item.bot.id} className="bot-date-bot"><span>{item.bot.name}</span><Counts items={[item]} /></span>)}
            {here.length > CELL_BOTS ? <span className="bot-date-more">{here.length - CELL_BOTS + 1} more</span> : null}
          </button>
        );
      })}
    </div>
  );
}

function Year({ year, today, onDay, onMonth }: { year: number; today: string; onDay: (day: string) => void; onMonth: (day: string) => void }) {
  const bots = useBots((state) => state.bots);
  const did = useBotDays([year]);
  const planned = usePlanned(`${year}-01-01`, `${year}-12-31`, today);
  const { months, busiest } = useMemo(() => {
    const list = Array.from({ length: 12 }, (_, index) => {
      const first = `${year}-${String(index + 1).padStart(2, "0")}-01`;
      const days = monthWeeks(first).flat().map((day) => (day.slice(0, 7) === first.slice(0, 7) ? { day, here: dayBots(day, bots, did, planned) } : null));
      return { first, days, all: days.flatMap((item) => item?.here ?? []) };
    });
    return { months: list, busiest: Math.max(0, ...list.flatMap(({ days }) => days.map((item) => (item ? total(item.here, "runs") : 0)))) };
  }, [year, bots, did, planned]);
  return (
    <>
      <div className="bot-year">
        {months.map(({ first, days, all }) => (
          <section key={first} aria-label={worded(first, { month: "long", year: "numeric" })}>
            <button type="button" className="bot-year-month" onClick={() => onMonth(first)}><strong>{worded(first, { month: "long" })}</strong><span>{total(all, "runs") ? times(total(all, "runs"), "run") : total(all, "planned") ? `${total(all, "planned")} planned` : ""}</span></button>
            <div className="bot-year-days">
              {days.map((item, index) => {
                if (!item) return <span key={index} />;
                const { day, here } = item;
                const level = dayLevel(total(here, "runs"), busiest);
                const words = `${worded(day, { weekday: "short", day: "numeric", month: "long" })}: ${dayWords(here)}`;
                // The keyboard goes by month; its days are buttons there.
                return <button key={day} type="button" tabIndex={-1} aria-label={words} title={words} onClick={() => onDay(day)}
                  className={`level-${level} ${total(here, "failed") ? "is-wrong task-tone-danger" : ""} ${!level && total(here, "planned") ? "is-planned" : ""} ${day === today ? "is-today" : ""}`} />;
              })}
            </div>
          </section>
        ))}
      </div>
      <p className="bot-year-key" aria-hidden="true">
        <span><i className="level-1" /><i className="level-2" /><i className="level-3" /><i className="level-4" />more runs</span>
        <span><i className="level-4 is-wrong task-tone-danger" />something went wrong</span>
        <span><i className="is-planned" />planned</span>
      </p>
    </>
  );
}
