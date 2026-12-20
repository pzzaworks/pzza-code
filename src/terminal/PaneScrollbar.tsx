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
const MIN_THUMB_PX = 24;

interface Props {
  target: PaneTarget;
  activity: PaneActivityListeners;
  gate: RefObject<PaneModeGate | null>;
}

// Thumb size and travel for a track `track` pixels tall.
function geometry(scroll: PaneScroll, track: number) {
  const total = scroll.history + scroll.height;
  const thumb = Math.min(track, Math.max(MIN_THUMB_PX, track * scroll.height / total));
  return { thumb, travel: Math.max(0, track - thumb) };
}

export function PaneScrollbar({ target, activity, gate }: Props) {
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
      if (mounted.current && next.current?.to === undefined) setScroll(result);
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
      timer = setTimeout(() => { timer = undefined; run(); }, kind === "wheel" ? WHEEL_SETTLE_MS : OUTPUT_READ_MS);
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
    if (event.button !== 0 || !current || !track) return;
    event.preventDefault();
    event.stopPropagation();
    const box = track.getBoundingClientRect();
    const { thumb, travel } = geometry(current, box.height);
    const thumbTop = current.history > 0 ? travel * (1 - (dragPosition ?? current.position) / current.history) : travel;
    const y = event.clientY - box.top;
    // Grabbing the thumb keeps the pointer where it took hold; the bare track
    // jumps the thumb's middle to the pointer first.
    const grab = y >= thumbTop && y <= thumbTop + thumb ? y - thumbTop : thumb / 2;
    const moveTo = (clientY: number) => {
      const position = positionAt(clientY - box.top - grab, current);
      setDragPosition(position);
      run(position);
    };
    track.setPointerCapture(event.pointerId);
    moveTo(event.clientY);
    const onMove = (move: PointerEvent) => moveTo(move.clientY);
    const onEnd = () => {
      track.removeEventListener("pointermove", onMove);
      track.removeEventListener("pointerup", onEnd);
      track.removeEventListener("pointercancel", onEnd);
      setDragPosition(null);
    };
    track.addEventListener("pointermove", onMove);
    track.addEventListener("pointerup", onEnd);
    track.addEventListener("pointercancel", onEnd);
  };

  // Nothing to scroll (no history yet, or a full-screen program): no bar.
  if (!scroll || scroll.history === 0) return null;
  const position = dragPosition ?? scroll.position;
  const thumbHeight = `max(${MIN_THUMB_PX}px, ${(100 * scroll.height / (scroll.history + scroll.height)).toFixed(3)}%)`;
  const fromTop = 1 - position / scroll.history;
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
