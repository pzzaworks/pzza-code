import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { CalendarDays, ChevronLeft, ChevronRight, Clock } from "lucide-react";
import { addDays, addMonths, dayDate, monthWeeks, parseTime, timeValue } from "./calendar";
import "./WhenPicker.css";

// The app's own date and time pickers. A choice counts at once; the panel stays
// open so a day and a time can both be picked, and closes on Enter, Escape or a
// click elsewhere.

const EDGE = 8;
const GAP = 5;
const WEEKDAYS = ["Mo", "Tu", "We", "Th", "Fr", "Sa", "Su"];
const HOURS = Array.from({ length: 24 }, (_, hour) => hour);
const MINUTES = Array.from({ length: 12 }, (_, step) => step * 5);

/** A field that opens a panel under it, or above it when there is more room there. */
export function PanelField({ icon, text, label, panelLabel, className = "when-field", panelClassName = "when-panel", children }: { icon: ReactNode; text: string; label: string; panelLabel: string; className?: string; panelClassName?: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const field = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const close = () => { setOpen(false); field.current?.focus({ preventScroll: true }); };
  useLayoutEffect(() => {
    if (!open) return;
    const place = () => {
      const box = panel.current;
      const from = field.current?.getBoundingClientRect();
      if (!box || !from) return;
      box.style.maxHeight = "";
      const below = window.innerHeight - EDGE - GAP - from.bottom;
      const above = from.top - GAP - EDGE;
      const height = box.offsetHeight;
      const up = height > below && above > below;
      const room = Math.max(0, up ? above : below);
      box.style.maxHeight = `${room}px`;
      box.style.top = `${up ? from.top - GAP - Math.min(height, room) : from.bottom + GAP}px`;
      box.style.left = `${Math.max(EDGE, Math.min(from.left, window.innerWidth - EDGE - box.offsetWidth))}px`;
    };
    place();
    // The chosen day, or the chosen hour where there are no days.
    panel.current?.querySelector<HTMLElement>("[data-start]")?.focus({ preventScroll: true });
    // A month with another number of weeks changes the panel's height.
    const resized = new ResizeObserver(place);
    if (panel.current) resized.observe(panel.current);
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => { resized.disconnect(); window.removeEventListener("resize", place); window.removeEventListener("scroll", place, true); };
  }, [open]);
  return (
    <>
      <button ref={field} type="button" className={`${className} ${open ? "is-open" : ""}`} aria-label={`${label}: ${text}`} aria-haspopup="dialog" aria-expanded={open}
        onClick={() => setOpen(!open)} onKeyDown={(event) => { if (event.key === "ArrowDown") { event.preventDefault(); setOpen(true); } }}>
        {icon}{text}
      </button>
      {open ? createPortal(
        // The class of the select lists: dialogs know it as theirs and leave the focus in it.
        <div className="cselect-backdrop pzza-portal" onMouseDown={close}>
          <div ref={panel} className={`cselect-menu ${panelClassName}`} role="dialog" aria-label={panelLabel} onMouseDown={(event) => event.stopPropagation()}
            onKeyDown={(event) => { if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); close(); } else if (event.key === "Enter" && event.target instanceof HTMLInputElement && !event.defaultPrevented) { event.preventDefault(); close(); } }}>
            {children}
          </div>
        </div>, document.body) : null}
    </>
  );
}

/** From `today` on; which day that is depends on the time zone, so it is told. */
function Calendar({ day, today, onPick }: { day: string; today: string; onPick: (day: string) => void }) {
  // The day the arrow keys stand on; its month is the one shown.
  const [at, setAt] = useState(day);
  const grid = useRef<HTMLDivElement>(null);
  const moved = useRef(false);
  useEffect(() => setAt(day), [day]);
  useEffect(() => {
    if (moved.current) grid.current?.querySelector<HTMLElement>("[tabindex='0']")?.focus({ preventScroll: true });
    moved.current = false;
  }, [at]);
  const clamp = (next: string) => (next < today ? today : next);
  const month = at.slice(0, 7);
  const onKeyDown = (event: KeyboardEvent) => {
    const weekday = (dayDate(at).getDay() + 6) % 7;
    const next = event.key === "ArrowLeft" ? addDays(at, -1) : event.key === "ArrowRight" ? addDays(at, 1) : event.key === "ArrowUp" ? addDays(at, -7) : event.key === "ArrowDown" ? addDays(at, 7)
      : event.key === "PageUp" ? addMonths(at, -1) : event.key === "PageDown" ? addMonths(at, 1) : event.key === "Home" ? addDays(at, -weekday) : event.key === "End" ? addDays(at, 6 - weekday) : null;
    if (!next) return;
    event.preventDefault();
    if (clamp(next) === at) return;
    moved.current = true;
    setAt(clamp(next));
  };
  return (
    <div className="when-calendar">
      <div className="when-month">
        <strong aria-live="polite">{dayDate(at).toLocaleDateString("en-GB", { month: "long", year: "numeric" })}</strong>
        <button type="button" className="icon-btn" aria-label="Previous month" title="Previous month" disabled={month <= today.slice(0, 7)} onClick={() => setAt(clamp(addMonths(at, -1)))}><ChevronLeft size={15} aria-hidden="true" /></button>
        <button type="button" className="icon-btn" aria-label="Next month" title="Next month" onClick={() => setAt(addMonths(at, 1))}><ChevronRight size={15} aria-hidden="true" /></button>
      </div>
      <div className="when-weekdays" aria-hidden="true">{WEEKDAYS.map((name) => <span key={name}>{name}</span>)}</div>
      <div ref={grid} className="when-days" role="group" aria-label="Day" onKeyDown={onKeyDown}>
        {monthWeeks(at).flat().map((item) => (
          <button key={item} type="button" tabIndex={item === at ? 0 : -1} data-start={item === at ? "" : undefined} disabled={item < today} aria-pressed={item === day} aria-current={item === today ? "date" : undefined}
            aria-label={dayDate(item).toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long", year: "numeric" })}
            className={item.startsWith(month) ? "" : "is-outside"} onClick={() => onPick(item)}>{Number(item.slice(8))}</button>
        ))}
      </div>
    </div>
  );
}

/** One of a few numbers in rows; Tab reaches the chosen one, the arrow keys move between them. */
function NumberGrid({ label, values, value, columns, start = false, disabled, onPick }: { label: string; values: readonly number[]; value: number; columns: number; start?: boolean; disabled: (value: number) => boolean; onPick: (value: number) => void }) {
  const reach = values.includes(value) && !disabled(value) ? value : values.find((item) => !disabled(item));
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const step = event.key === "ArrowLeft" ? -1 : event.key === "ArrowRight" ? 1 : event.key === "ArrowUp" ? -columns : event.key === "ArrowDown" ? columns : 0;
    if (!step) return;
    event.preventDefault();
    const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>("button")];
    const next = buttons[buttons.findIndex((button) => button === document.activeElement) + step];
    if (next && !next.disabled) next.focus();
  };
  return (
    <div className="when-numbers" role="group" aria-label={label} onKeyDown={onKeyDown}>
      {values.map((item) => (
        <button key={item} type="button" tabIndex={item === reach ? 0 : -1} data-start={start && item === reach ? "" : undefined} disabled={disabled(item)} aria-pressed={item === value} onClick={() => onPick(item)}>{String(item).padStart(2, "0")}</button>
      ))}
    </div>
  );
}

/** `min`: the first time that can be picked, when the day has one. */
function TimeOfDay({ time, min, start = false, onPick }: { time: string; min?: string; start?: boolean; onPick: (time: string) => void }) {
  const [text, setText] = useState(time);
  useEffect(() => setText(time), [time]);
  const [hour, minute] = time.split(":").map(Number);
  const typed = parseTime(text);
  // Escape closes the panel, which takes the focus away: what was typed then does not count.
  const dropped = useRef(false);
  const commit = () => { if (dropped.current) return; if (typed && typed !== time) onPick(typed); setText(typed ?? time); };
  return (
    <div className="when-time">
      <label className="when-typed">
        <span>Time</span>
        <input type="text" inputMode="numeric" value={text} maxLength={8} aria-invalid={!typed} autoComplete="off" spellCheck={false}
          onFocus={(event) => event.target.select()} onChange={(event) => setText(event.target.value)} onBlur={commit}
          onKeyDown={(event) => { if (event.key === "Escape") dropped.current = true; else if (event.key === "Enter") { if (typed) commit(); else event.preventDefault(); } }} />
      </label>
      <h4>Hour</h4>
      <NumberGrid label="Hour" values={HOURS} value={hour} columns={6} start={start} disabled={(item) => !!min && timeValue(item, 59) < min} onPick={(item) => onPick(timeValue(item, minute))} />
      <h4>Minute</h4>
      <NumberGrid label="Minute" values={MINUTES} value={minute} columns={6} disabled={(item) => !!min && timeValue(hour, item) < min} onPick={(item) => onPick(timeValue(hour, item))} />
    </div>
  );
}

export function TimePicker({ value, label, onChange }: { value: string; label: string; onChange: (value: string) => void }) {
  return (
    <PanelField icon={<Clock size={13} aria-hidden="true" />} text={value} label={label} panelLabel={label}>
      <TimeOfDay time={value} start onPick={onChange} />
    </PanelField>
  );
}

/** `value` and `min`, which is now, are "2026-12-31T09:00" on the clock they are picked for. */
export function DateTimePicker({ value, min, label, onChange }: { value: string; min: string; label: string; onChange: (value: string) => void }) {
  const [day, time] = value.split("T");
  const [minDay, minTime] = min.split("T");
  const date = dayDate(day);
  const shown = `${date.toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", ...(day.slice(0, 4) === minDay.slice(0, 4) ? {} : { year: "numeric" }) })}, ${time}`;
  return (
    <PanelField icon={<CalendarDays size={13} aria-hidden="true" />} text={shown} label={label} panelLabel={label}>
      <Calendar day={day} today={minDay} onPick={(next) => onChange(`${next}T${time}`)} />
      <TimeOfDay time={time} min={day === minDay ? minTime : undefined} onPick={(next) => onChange(`${day}T${next}`)} />
    </PanelField>
  );
}
