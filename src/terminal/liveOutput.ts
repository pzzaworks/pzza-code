import { useCallback, useSyncExternalStore } from "react";
import { submitsLine } from "./terminalKeys";

// Whether a session on screen is printing on its own, read from the output
// its terminal already receives, so a tile shows the start and end of work at
// once instead of at the next device poll. Off-screen tiles receive no
// output and have no entry here (see tasks/outputActivity for those).

/** Output has to keep coming this long: a prompt or one redraw is no work. */
const SUSTAIN_MS = 900;
/** Quiet for this long is the end; agents' spinners redraw at least once a second. */
const QUIET_MS = 2500;
/** The echo and redraws that follow typing or scrolling. */
const TYPING_MS = 1000;
/** A terminal coming on screen is repainted in full. */
const ATTACH_MS = 1500;

interface LiveSession {
  terminals: number;
  ignoreUntil: number;
  startedAt: number;
  lastAt: number;
  moving: boolean;
  timer?: ReturnType<typeof setTimeout>;
}
const sessions = new Map<string, LiveSession>();
const listeners = new Set<() => void>();
const changeListeners = new Set<(host: string) => void>();
const keyOf = (host: string | undefined, session: string, window: number | undefined) => `${host || ""}\u0000${session}\u0000${window ?? ""}`;

/** Runs when a session on a device ("" for this one) starts or stops printing. */
export function onLiveOutputChange(listener: (host: string) => void): void {
  changeListeners.add(listener);
}

/** One terminal's reports on its session, while it is on screen. */
export function liveOutputReporter(host: string | undefined, session: string, window: number | undefined) {
  const key = keyOf(host, session, window);
  let entry: LiveSession | null = null;
  const setMoving = (current: LiveSession, moving: boolean) => {
    if (current.moving === moving) return;
    current.moving = moving;
    for (const listener of listeners) listener();
    for (const listener of changeListeners) listener(host || "");
  };
  const checkQuiet = (current: LiveSession) => {
    const left = current.lastAt + QUIET_MS - Date.now();
    if (left > 0) { current.timer = setTimeout(() => checkQuiet(current), left); return; }
    current.timer = undefined;
    setMoving(current, false);
  };
  return {
    setVisible(visible: boolean) {
      if (visible === (entry !== null)) return;
      if (visible) {
        entry = sessions.get(key) ?? { terminals: 0, ignoreUntil: Date.now() + ATTACH_MS, startedAt: 0, lastAt: 0, moving: false };
        entry.terminals += 1;
        sessions.set(key, entry);
      } else if (entry) {
        entry.terminals -= 1;
        if (!entry.terminals) { clearTimeout(entry.timer); sessions.delete(key); }
        entry = null;
      }
      for (const listener of listeners) listener();
    },
    output() {
      const now = Date.now();
      if (!entry || (!entry.moving && now < entry.ignoreUntil)) return;
      if (now - entry.lastAt >= QUIET_MS) entry.startedAt = now;
      entry.lastAt = now;
      if (entry.moving || now - entry.startedAt < SUSTAIN_MS) return;
      setMoving(entry, true);
      if (entry.timer === undefined) checkQuiet(entry);
    },
    input(text: string) {
      if (!entry) return;
      // Enter hands the line over: what comes after it is the program's own.
      if (submitsLine(text)) { entry.ignoreUntil = 0; return; }
      entry.ignoreUntil = Date.now() + TYPING_MS;
      if (!entry.moving) entry.lastAt = 0;
    },
  };
}

/** Whether a session on screen is printing; undefined when no terminal shows it. */
export function useLiveOutput(host: string | undefined, session: string, window: number | undefined): boolean | undefined {
  const key = keyOf(host, session, window);
  const subscribe = useCallback((listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; }, []);
  return useSyncExternalStore(subscribe, () => sessions.get(key)?.moving);
}
