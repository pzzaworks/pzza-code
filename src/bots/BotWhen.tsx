import { Segmented } from "../ui/Segmented";
import { Select } from "../ui/Select";
import { Switch } from "../ui/Switch";
import { DateTimePicker, TimePicker } from "../ui/WhenPicker";
import { addDays } from "../ui/calendar";
import { LOCAL_ZONE, zoneOptions } from "../ui/timeZones";
import { nextBotRun, wallMoment, wallTime, type BotSchedule } from "../../server/lib/bot-schedule.js";
import { DAY_NAMES, WEEK, dayAndTime, intervalWords } from "./botWords";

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

const MODES = [{ value: "now", label: "Now" }, { value: "later", label: "Later" }, { value: "repeat", label: "Repeat" }] as const;
const INTERVALS = [15, 30, 60, 120, 180, 240, 360, 480, 720];

export function BotWhen({ plan, onChange, now, scheduleOnly = false }: { plan: BotPlan; onChange: (plan: BotPlan) => void; now: number; scheduleOnly?: boolean }) {
  const set = (change: Partial<BotPlan>) => onChange({ ...plan, ...change });
  const quick = [
    { label: "In an hour", at: wallTime(now + 3600000, plan.zone || undefined) },
    ...(wallTime(now, plan.zone || undefined).slice(11) < "21:00" ? [{ label: "Tonight 22:00", at: dayAt(now, plan.zone, 0, "22:00") }] : []),
    { label: "Tomorrow 09:00", at: dayAt(now, plan.zone, 1, "09:00") },
  ];
  const { when } = planSchedule(plan, now);
  const next = when && plan.zone && plan.zone !== LOCAL_ZONE ? nextBotRun(when, now) : null;
  const zone = (
    <span className="bot-zone">
      <Select value={plan.zone} ariaLabel="Time zone" title="Time zone" className="ns-pill" options={zoneOptions(plan.zone)} onChange={(value) => set({ zone: value })} />
      {next !== null ? <span className="bot-here" aria-live="polite">{dayAndTime(next, now)} here</span> : null}
    </span>
  );
  // A job saved with another interval keeps it pickable.
  const intervals = [...new Set([...INTERVALS, plan.minutes])].sort((a, b) => a - b);
  return (
    <div className="bot-when">
      <Segmented value={plan.mode} options={scheduleOnly ? MODES.slice(1) : MODES} onChange={(mode) => set({ mode })} ariaLabel="When" />
      {plan.mode === "later" ? (
        <>
          <DateTimePicker value={plan.at} min={wallTime(now, plan.zone || undefined)} label="Day and time" onChange={(at) => set({ at })} />
          {zone}
          {quick.map((item) => <button key={item.label} type="button" className="bot-quick" onClick={() => set({ at: item.at })}>{item.label}</button>)}
        </>
      ) : null}
      {plan.mode === "repeat" ? (
        <>
          <Select value={plan.repeat} ariaLabel="How it repeats" className="ns-pill" options={[{ value: "days", label: "On days" }, { value: "every", label: "At an interval" }]} onChange={(value) => set({ repeat: value === "every" ? "every" : "days" })} />
          {plan.repeat === "every" ? (
            <Select value={String(plan.minutes)} ariaLabel="Interval" className="ns-pill" onChange={(value) => set({ minutes: Number(value) })}
              options={intervals.map((minutes) => ({ value: String(minutes), label: intervalWords(minutes) }))} />
          ) : (
            <>
              <div className="bot-days" role="group" aria-label="Days">
                {WEEK.map((day) => {
                  const on = plan.days.includes(day);
                  return <button key={day} type="button" aria-pressed={on} aria-label={DAY_NAMES[day]} title={DAY_NAMES[day]} className={on ? "on" : ""}
                    onClick={() => set({ days: on ? plan.days.filter((item) => item !== day) : [...plan.days, day] })}>{DAY_NAMES[day][0]}</button>;
                })}
              </div>
              <TimePicker value={plan.time} label="Time" onChange={(time) => set({ time })} />
              {zone}
            </>
          )}
        </>
      ) : null}
      {plan.mode === "now" ? null : (
        <span className="bot-catchup" title="When the Mac is asleep or off at that time, the job runs once as soon as it can.">
          <Switch small on={plan.catchUp} title="Run late if it missed its time" onToggle={() => set({ catchUp: !plan.catchUp })} />Run late if it missed its time
        </span>
      )}
    </div>
  );
}
