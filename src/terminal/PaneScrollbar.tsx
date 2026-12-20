import { useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type RefObject } from "react";
import type { PaneScroll } from "../serverApi";
import { paneScroll, type PaneTarget } from "./paneMode";
import type { PaneModeGate } from "./paneModeGate";

// A session's scrollbar. tmux keeps the history (the attached terminal shows
// only the visible rows), so the bar shows tmux's own scroll: the pane's
// history, its visible rows and how far copy-mode is scrolled up. Dragging or
// clicking the track scrolls copy-mode there; back at the bottom it leaves
// copy-mode, so typing reaches the program again.

/** What the terminal tells the bar: a wheel over it, or new output. */
export type PaneActivity = "wheel" | "output";
export type PaneActivityListeners = Set<(activity: PaneActivity) => void>;

// A wheel may have scrolled copy-mode: read soon after it stops. Output only
// grows the history, so it is read at most this often while it streams.
const WHEEL_SETTLE_MS = 150;
const OUTPUT_READ_MS = 1000;
// Under a full-screen program (an agent's view) the bar scrolls the program
// instead; output there is only checked now and then for the program to end.
const FULLSCREEN_READ_MS = 4000;
const MIN_THUMB_PX = 24;

interface Props {
  target: PaneTarget;
  activity: PaneActivityListeners;
  gate: RefObject<PaneModeGate | null>;
  program: RefObject<ProgramScroll | null>;
}

const sameScroll = (a: PaneScroll | null, b: PaneScroll) =>
  a !== null && a.history === b.history && a.height === b.height && a.position === b.position && a.alternate === b.alternate;

// Thumb size and travel for a track `track` pixels tall.
function geometry(scroll: PaneScroll, track: number) {
  const total = scroll.history + scroll.height;
  const thumb = Math.min(track, Math.max(MIN_THUMB_PX, track * scroll.height / total));
  return { thumb, travel: Math.max(0, track - thumb) };
}

export function PaneScrollbar({ target, activity, gate, program }: Props) {
  const [scroll, setScroll] = useState<PaneScroll | null>(null);
  // While dragging, the thumb follows the pointer at once; tmux catches up.
  const [dragPosition, setDragPosition] = useState<number | null>(null);
  const trackRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef(scroll);
  scrollRef.current = scroll;
  const { host, session, window } = target;

  // One request at a time. A scroll waiting behind it replaces any earlier
  // wait (only the latest drag position matters); a read never replaces a scroll.
  const busy = useRef(false);
  const next = useRef<{ to?: number } | null>(null);
  const mounted = useRef(true);
  const run = useCallback((to?: number) => {
    if (busy.current) {
      if (to !== undefined || !next.current) next.current = { to };
      return;
    }
    busy.current = true;
    const paneGate = gate.current;
    // Leaving at the bottom settles the gate only if nothing entered a mode since.
    const generation = paneGate?.generation();
    if (to !== undefined && to > 0) paneGate?.scrolledIn();
    paneScroll({ host, session, window }, to).then(result => {
      if (to === 0 && paneGate && generation !== undefined) paneGate.settle(generation, false);
      // A newer scroll is about to land: don't flash this one's place first.
      // An unchanged state keeps the bar as it is, without a render.
      if (mounted.current && next.current?.to === undefined) setScroll(previous => sameScroll(previous, result) ? previous : result);
    }, () => { /* An unreachable pane keeps the last state; the next read retries. */ }).finally(() => {
      busy.current = false;
      const queued = next.current;
      next.current = null;
      if (queued && mounted.current) run(queued.to);
    });
  }, [gate, host, session, window]);

  useEffect(() => {
    mounted.current = true;
    run();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const listener = (kind: PaneActivity) => {
      if (kind === "wheel") clearTimeout(timer);
      else if (timer !== undefined) return;
      const wait = kind === "wheel" ? WHEEL_SETTLE_MS : scrollRef.current?.alternate ? FULLSCREEN_READ_MS : OUTPUT_READ_MS;
      timer = setTimeout(() => { timer = undefined; run(); }, wait);
    };
    activity.add(listener);
    return () => {
      mounted.current = false;
      activity.delete(listener);
      clearTimeout(timer);
    };
  }, [activity, run]);

  // The scroll position (rows above the bottom) for a thumb top at `top` px.
  const positionAt = (top: number, current: PaneScroll) => {
    const track = trackRef.current?.clientHeight ?? 0;
    const { travel } = geometry(current, track);
    if (travel <= 0) return 0;
    const fraction = Math.min(1, Math.max(0, top / travel));
    return Math.round((1 - fraction) * current.history);
  };

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    const current = scrollRef.current;
    const track = trackRef.current;
    if (event.button !== 0 || !current || !track || current.history === 0) return;
    event.preventDefault();
    event.stopPropagation();
    const box = track.getBoundingClientRect();
    const { thumb, travel } = geometry(current, box.height);
    const thumbTop = current.history > 0 ? travel * (1 - (dragPosition ?? current.position) / current.history) : travel;
    const y = event.clientY - box.top;
    // Grabbing the thumb keeps the pointer where it took hold; the bare track
    // jumps the thumb's middle to the pointer first.
    const grab = y >= thumbTop && y <= thumbTop + thumb ? y - thumbTop : thumb / 2;
    // Pointer moves land once per frame, and only a new row is sent: tmux
    // redraws the pane for each one, so a burst of moves would queue redraws.
    let frame: number | null = null;
    let latestY = event.clientY;
    let sent: number | null = null;
    const apply = () => {
      frame = null;
      const position = positionAt(latestY - box.top - grab, current);
      if (position === sent) return;
      sent = position;
      setDragPosition(position);
      run(position);
    };
    track.setPointerCapture(event.pointerId);
    apply();
    const onMove = (move: PointerEvent) => {
      latestY = move.clientY;
      if (frame === null) frame = requestAnimationFrame(apply);
    };
    const onEnd = () => {
      if (frame !== null) cancelAnimationFrame(frame);
      apply();
      track.removeEventListener("pointermove", onMove);
      track.removeEventListener("pointerup", onEnd);
      track.removeEventListener("pointercancel", onEnd);
      setDragPosition(null);
    };
    track.addEventListener("pointermove", onMove);
    track.addEventListener("pointerup", onEnd);
    track.addEventListener("pointercancel", onEnd);
  };

  if (!scroll) return null;
  if (scroll.alternate) return <ProgramScrollbar program={program} />;
  // With no history yet the thumb fills the track, as any scrollbar's does.
  const position = dragPosition ?? scroll.position;
  const thumbHeight = `max(${MIN_THUMB_PX}px, ${(100 * scroll.height / (scroll.history + scroll.height)).toFixed(3)}%)`;
  const fromTop = scroll.history > 0 ? 1 - position / scroll.history : 0;
  return (
    <div
      ref={trackRef}
      className={`term-scrollbar${dragPosition !== null ? " is-dragging" : ""}${position > 0 ? " is-scrolled" : ""}`}
      role="scrollbar"
      aria-label="Session history"
      aria-orientation="vertical"
      aria-valuemin={0}
      aria-valuemax={scroll.history}
      aria-valuenow={scroll.history - position}
      onPointerDown={onPointerDown}
    >
      <div
        className="term-scrollbar-thumb"
        style={{ height: thumbHeight, top: `calc((100% - ${thumbHeight}) * ${fromTop.toFixed(5)})` }}
      />
    </div>
  );
}

/** One scroll step (-1 up, 1 down) sent to the full-screen program in the pane. */
export type ProgramScroll = (direction: -1 | 1) => void;

// Thumb travel per step while dragging it.
const DRAG_STEP_PX = 6;
// Drag steps waiting to go out, at most; past CATCH_UP_STEPS two go a frame.
const MAX_QUEUED_STEPS = 48;
const CATCH_UP_STEPS = 8;
// Held against an end, the thumb scrolls on its own: from the first speed,
// growing to the second over EDGE_RAMP_MS, in steps a second.
const EDGE_START_STEPS_PER_S = 15;
const EDGE_MAX_STEPS_PER_S = 90;
const EDGE_RAMP_MS = 1500;
// Holding the track repeats steps after a pause, like a scrollbar's arrows.
const REPEAT_DELAY_MS = 300;
const REPEAT_MS = 45;
const PROGRAM_THUMB_PX = 72;

// A full-screen program (an agent's view) keeps its own scroll and never says
// where it is, so its bar cannot show a place. Its thumb rests in the middle:
// dragging it scrolls the program as far as it travels, and held against an
// end it keeps scrolling, faster the longer it is held. Holding the track
// above or below it scrolls that way too. Steps go out as the wheel's do, so
// they are paced by the program's redraws.
function ProgramScrollbar({ program }: { program: RefObject<ProgramScroll | null> }) {
  const trackRef = useRef<HTMLDivElement>(null);
  // The thumb's offset from its resting place while dragged.
  const [offset, setOffset] = useState<number | null>(null);
  // Ends a gesture still running (a drag's steps, a held track) if the bar goes away.
  const abort = useRef<(() => void) | null>(null);
  useEffect(() => () => abort.current?.(), []);

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    const track = trackRef.current;
    if (event.button !== 0 || !track) return;
    event.preventDefault();
    event.stopPropagation();
    const box = track.getBoundingClientRect();
    const rest = (box.height - PROGRAM_THUMB_PX) / 2;
    const y = event.clientY - box.top;
    const onThumb = y >= rest && y <= rest + PROGRAM_THUMB_PX;
    const step = (direction: -1 | 1) => program.current?.(direction);
    let stop: () => void;
    if (onThumb) {
      // Dragging scrolls as far as the thumb travels. Pushed against an end,
      // the thumb keeps scrolling that way on its own, faster the longer it is
      // held there, until it leaves the end or is let go. Steps owed queue
      // here and go out one a frame (two while far behind): evenly spaced
      // steps move the program by the same amount each frame, where a burst
      // would jump it and then stall.
      let pull = 0;
      let anchor = 0;
      let queued = 0;
      const queue = (steps: number) => {
        queued = Math.max(-MAX_QUEUED_STEPS, Math.min(MAX_QUEUED_STEPS, queued + steps));
      };
      setOffset(0);
      const onMove = (move: PointerEvent) => {
        pull = Math.min(rest, Math.max(-rest, move.clientY - event.clientY));
        setOffset(pull);
        while (Math.abs(pull - anchor) >= DRAG_STEP_PX) {
          const direction = pull < anchor ? -1 : 1;
          anchor += direction * DRAG_STEP_PX;
          queue(direction);
        }
      };
      let owed = 0;
      let pinnedAt: number | null = null;
      let last = performance.now();
      let released = false;
      let frame = requestAnimationFrame(function tick(now) {
        if (rest > 0 && Math.abs(pull) >= rest) {
          pinnedAt ??= now;
          const ramp = Math.min(1, (now - pinnedAt) / EDGE_RAMP_MS);
          const speed = EDGE_START_STEPS_PER_S + (EDGE_MAX_STEPS_PER_S - EDGE_START_STEPS_PER_S) * ramp;
          owed += speed * Math.max(0, now - last) / 1000;
          const whole = Math.floor(owed);
          owed -= whole;
          queue(whole * (pull < 0 ? -1 : 1));
        } else {
          pinnedAt = null;
          owed = 0;
        }
        const burst = Math.min(Math.abs(queued), Math.abs(queued) > CATCH_UP_STEPS ? 2 : 1);
        for (let sent = 0; sent < burst; sent++) {
          const direction = queued < 0 ? -1 : 1;
          queued -= direction;
          step(direction);
        }
        last = now;
        // Let go, the steps still owed go out before the loop ends.
        if (released && queued === 0) return;
        frame = requestAnimationFrame(tick);
      });
      track.addEventListener("pointermove", onMove);
      stop = () => {
        released = true;
        pull = 0;
        track.removeEventListener("pointermove", onMove);
      };
      abort.current = () => {
        stop();
        cancelAnimationFrame(frame);
      };
    } else {
      const direction = y < rest ? -1 : 1;
      step(direction);
      let timer = setTimeout(function repeat() {
        step(direction);
        timer = setTimeout(repeat, REPEAT_MS);
      }, REPEAT_DELAY_MS);
      stop = () => clearTimeout(timer);
      abort.current = stop;
    }
    track.setPointerCapture(event.pointerId);
    const onEnd = () => {
      stop();
      track.removeEventListener("pointerup", onEnd);
      track.removeEventListener("pointercancel", onEnd);
      setOffset(null);
    };
    track.addEventListener("pointerup", onEnd);
    track.addEventListener("pointercancel", onEnd);
  };

  return (
    <div
      ref={trackRef}
      className={`term-scrollbar is-program${offset !== null ? " is-dragging" : ""}`}
      aria-hidden="true"
      onPointerDown={onPointerDown}
    >
      <div
        className="term-scrollbar-thumb"
        style={{ height: PROGRAM_THUMB_PX, top: `calc(50% - ${PROGRAM_THUMB_PX / 2}px + ${offset ?? 0}px)` }}
      />
    </div>
  );
}
