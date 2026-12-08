import { useCallback, useEffect, useRef, useState } from "react";
import { visibleTimeout } from "../visibility";

// Polling for the hub's Processes and Docker views (and container logs). It
// runs only while the view is mounted (its tab is the visible one), `live`
// is on and the window is visible, waiting `interval` after each answer so a
// slow device is never asked twice at once. With `live` off nothing is
// fetched on its own; refresh() loads once on demand.

export interface HubPoll<T> {
  data: T | null;
  error: string | null;
  /** True until the first answer for this key, while something is fetching it. */
  loading: boolean;
  /** True while any request (polled or manual) is in flight. */
  busy: boolean;
  /** When the data last arrived. */
  at: number | null;
  refresh: () => void;
}

interface State<T> { key: string; data: T | null; error: string | null; at: number | null; busy: boolean }

const TIMEOUT_MS = 20000;
const message = (error: unknown) => error instanceof Error ? error.message : String(error);

export function useHubPoll<T>(key: string, load: (signal: AbortSignal) => Promise<T>, { live, interval, enabled = true }: { live: boolean; interval: number; enabled?: boolean }): HubPoll<T> {
  const [state, setState] = useState<State<T>>({ key, data: null, error: null, at: null, busy: false });
  const loader = useRef(load);
  loader.current = load;
  const current = state.key === key ? state : { key, data: null, error: null, at: null, busy: false };
  if (state.key !== key) setState(current);

  // One request at a time per hook; a newer one (or unmounting) aborts the older.
  const inFlight = useRef<AbortController | null>(null);
  const keyRef = useRef(key);
  keyRef.current = key;
  const fetchOnce = useCallback(async (): Promise<void> => {
    inFlight.current?.abort();
    const controller = new AbortController();
    inFlight.current = controller;
    const forKey = keyRef.current;
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
    setState(previous => previous.key === forKey ? { ...previous, busy: true } : previous);
    // A request replaced by a newer one leaves `busy` to it; a stopped one clears it.
    const superseded = () => {
      if (inFlight.current !== controller && inFlight.current === null && keyRef.current === forKey) setState(previous => previous.key === forKey ? { ...previous, busy: false } : previous);
      return inFlight.current !== controller || keyRef.current !== forKey;
    };
    try {
      const data = await loader.current(controller.signal);
      if (superseded()) return;
      setState({ key: forKey, data, error: null, at: Date.now(), busy: false });
    } catch (error) {
      if (superseded()) return;
      const text = controller.signal.aborted ? "The device took too long to answer." : message(error);
      setState(previous => previous.key === forKey ? { ...previous, error: text, busy: false } : previous);
    } finally {
      clearTimeout(timer);
      if (inFlight.current === controller) inFlight.current = null;
    }
  }, []);

  useEffect(() => {
    if (!enabled || !live) return;
    let stopped = false;
    let cancel: (() => void) | null = null;
    const tick = async () => {
      cancel = null;
      await fetchOnce();
      if (!stopped) cancel = visibleTimeout(() => { void tick(); }, interval);
    };
    void tick();
    return () => {
      stopped = true;
      cancel?.();
      inFlight.current?.abort();
      inFlight.current = null;
    };
  }, [key, live, interval, enabled, fetchOnce]);

  useEffect(() => () => { inFlight.current?.abort(); }, []);

  const refresh = useCallback(() => { if (enabled) void fetchOnce(); }, [enabled, fetchOnce]);
  return {
    data: current.data,
    error: current.error,
    loading: current.data === null && current.error === null && (current.busy || (enabled && live)),
    busy: current.busy,
    at: current.at,
    refresh,
  };
}
