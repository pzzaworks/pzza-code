import { CalendarClock } from "lucide-react";
import { Segmented } from "../ui/Segmented";
import { Select } from "../ui/Select";
import { Switch } from "../ui/Switch";
import { DateTimePicker, PanelField, TimePicker } from "../ui/WhenPicker";
import { addDays, dayDate } from "../ui/calendar";
import { LOCAL_ZONE, zoneOptions } from "../ui/timeZones";
import { nextBotRun, wallMoment, wallTime, type BotSchedule } from "../../server/lib/bot-schedule.js";
import { DAY_NAMES, WEEK, dayAndTime, intervalWords, scheduleWords, sentence } from "./botWords";

// When a job runs: now, once later, or again and again.

export interface BotPlan {
  mode: "now" | "later" | "repeat";
  /** Whose clock the times are on; empty for this Mac's, wherever it is. */
  zone: string;
  /** Later: the date and time there, "2026-12-31T09:00". */
  at: string;
  repeat: "days" | "every";
  time: string;
  days: number[];
  minutes: number;
  /** Run once as soon as it can when the time passed with nothing there to run it. */
  catchUp: boolean;
}

const dayAt = (now: number, zone: string, days: number, time: string) => `${addDays(wallTime(now, zone || undefined).slice(0, 10), days)}T${time}`;

export function planFrom(when: BotSchedule | undefined, catchUp = true, now = Date.now()): BotPlan {
  const base: BotPlan = { mode: "now", zone: "", at: dayAt(now, "", 1, "09:00"), repeat: "days", time: "09:00", days: [1, 2, 3, 4, 5], minutes: 60, catchUp };
  if (!when) return base;
  if (when.kind === "once") return { ...base, mode: "later", zone: when.zone ?? "", at: wallTime(when.at, when.zone) };
  return when.kind === "every" ? { ...base, mode: "repeat", repeat: "every", minutes: when.minutes } : { ...base, mode: "repeat", zone: when.zone ?? "", time: when.time, days: when.days };
}

/** The schedule a plan stands for; nothing for now, a problem when it is not complete. */
export function planSchedule(plan: BotPlan, now: number): { when?: BotSchedule; problem?: string } {
  if (plan.mode === "now") return {};
  const zone = plan.zone ? { zone: plan.zone } : {};
  if (plan.mode === "later") {
    const at = wallMoment(plan.at, plan.zone || undefined);
    return at > now ? { when: { kind: "once", at, ...zone } } : { problem: "That time has passed." };
  }
  if (plan.repeat === "every") return { when: { kind: "every", minutes: plan.minutes } };
  return plan.days.length ? { when: { kind: "weekly", time: plan.time, days: plan.days, ...zone } } : { problem: "Pick at least one day." };
}

const KINDS = [{ value: "now", label: "Now" }, { value: "later", label: "Once" }, { value: "days", label: "On days" }, { value: "every", label: "Interval" }] as const;
const INTERVALS = [15, 30, 60, 120, 180, 240, 360, 480, 720];
const DAY_SETS = [{ label: "Every day", days: [1, 2, 3, 4, 5, 6, 0] }, { label: "Weekdays", days: [1, 2, 3, 4, 5] }, { label: "Weekend", days: [6, 0] }];
const sameDays = (a: readonly number[], b: readonly number[]) => a.length === b.length && a.every((day) => b.includes(day));

/** When a job runs, in a few words on one button; everything there is to pick is in the panel it opens. */
export function BotWhen({ plan, onChange, now, allowNow = false }: { plan: BotPlan; onChange: (plan: BotPlan) => void; now: number; allowNow?: boolean }) {
  const { when, problem } = planSchedule(plan, now);
  const words = problem ?? (when ? sentence(scheduleWords(when, now)) : "Now");
  return (
    <PanelField icon={<CalendarClock size={14} aria-hidden="true" />} text={words} label="When" panelLabel="When" className={`bot-when ${problem ? "is-wrong" : ""}`} panelClassName="bot-when-panel">
      <PlanPanel plan={plan} onChange={onChange} now={now} when={when} allowNow={allowNow} />
    </PanelField>
  );
}

function PlanPanel({ plan, onChange, now, when, allowNow }: { plan: BotPlan; onChange: (plan: BotPlan) => void; now: number; when?: BotSchedule; allowNow: boolean }) {
  const set = (change: Partial<BotPlan>) => onChange({ ...plan, ...change });
  const zoned = plan.zone || undefined;
  const today = wallTime(now, zoned);
  const untilMonday = (8 - dayDate(today.slice(0, 10)).getDay()) % 7 || 7;
  const quick = [
    { label: "In an hour", at: wallTime(now + 3600000, zoned) },
    ...(today.slice(11) < "21:00" ? [{ label: "Tonight", at: dayAt(now, plan.zone, 0, "22:00") }] : []),
    { label: "Tomorrow morning", at: dayAt(now, plan.zone, 1, "09:00") },
    ...(untilMonday > 1 ? [{ label: "Monday morning", at: dayAt(now, plan.zone, untilMonday, "09:00") }] : []),
  ];
  const kind = plan.mode === "repeat" ? plan.repeat : plan.mode;
  const next = when && plan.zone && plan.zone !== LOCAL_ZONE ? nextBotRun(when, now) : null;
  // A job saved with another interval keeps it pickable.
  const intervals = [...new Set([...INTERVALS, plan.minutes])].sort((a, b) => a - b);
  return (
    <>
      <Segmented value={kind} options={allowNow ? KINDS : KINDS.slice(1)} ariaLabel="How often" onChange={(value) => set(value === "now" || value === "later" ? { mode: value } : { mode: "repeat", repeat: value })} />
      {kind === "later" ? (
        <>
          <div className="bot-when-quick">
            {quick.map((item, at) => {
              const on = plan.mode === "later" && plan.at === item.at;
              return (
                <button key={item.label} type="button" aria-pressed={on} data-start={at === 0 ? "" : undefined} onClick={() => set({ mode: "later", at: item.at })}>
                  {item.label}<span>{item.at.slice(0, 10) === today.slice(0, 10) ? item.at.slice(11) : `${DAY_NAMES[dayDate(item.at.slice(0, 10)).getDay()].slice(0, 3)} ${item.at.slice(11)}`}</span>
                </button>
              );
            })}
          </div>
          <div className="bot-when-row"><span>Another time</span><DateTimePicker value={plan.at} min={today} label="Day and time" onChange={(at) => set({ mode: "later", at })} /></div>
        </>
      ) : null}
      {kind === "days" ? (
        <>
          <div className="bot-when-sets">
            {DAY_SETS.map((item, at) => <button key={item.label} type="button" aria-pressed={sameDays(plan.days, item.days)} data-start={at === 0 ? "" : undefined} onClick={() => set({ days: item.days })}>{item.label}</button>)}
          </div>
          <div className="bot-days" role="group" aria-label="Days">
            {WEEK.map((day) => {
              const on = plan.days.includes(day);
              return <button key={day} type="button" aria-pressed={on} aria-label={DAY_NAMES[day]} title={DAY_NAMES[day]}
                onClick={() => set({ days: on ? plan.days.filter((item) => item !== day) : [...plan.days, day] })}>{DAY_NAMES[day].slice(0, 2)}</button>;
            })}
          </div>
          <div className="bot-when-row"><span>At</span><TimePicker value={plan.time} label="Time" onChange={(time) => set({ time })} /></div>
        </>
      ) : null}
      {kind === "every" ? (
        <div className="bot-when-steps" role="group" aria-label="Interval">
          {intervals.map((minutes, at) => <button key={minutes} type="button" aria-pressed={plan.minutes === minutes} data-start={at === 0 ? "" : undefined} onClick={() => set({ minutes })}>{sentence(intervalWords(minutes))}</button>)}
        </div>
      ) : null}
      {kind === "now" ? <p className="bot-when-note">It starts as soon as the bot is made.</p> : <div className="bot-when-more">
        {kind === "every" ? null : (
          <div className="bot-when-row">
            <span>Time zone{next !== null ? <small aria-live="polite">{sentence(dayAndTime(next, now))} here</small> : null}</span>
            <Select value={plan.zone} ariaLabel="Time zone" title="Time zone" className="ns-pill" options={zoneOptions(plan.zone)} onChange={(value) => set({ zone: value })} />
          </div>
        )}
        <div className="bot-when-row">
          <span>Catch up<small>If this Mac was asleep, run once it is back</small></span>
          <Switch small on={plan.catchUp} title="Run late if it missed its time" onToggle={() => set({ catchUp: !plan.catchUp })} />
        </div>
      </div>}
    </>
  );
}
