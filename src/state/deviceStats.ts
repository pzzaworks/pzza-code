import { useEffect, useSyncExternalStore } from "react";
import { invoke } from "@tauri-apps/api/core";
import type { DeviceStats, DeviceTemperature } from "../deviceHubTypes";
import { fetchDeviceStats } from "../serverApi";
import { HAS_TAURI } from "../tauriEnv";
import { visibleTimeout } from "../visibility";
import { liveStatsAllowed, useDeviceHubPrefs } from "./deviceHubPrefs";

// One live stats feed per device, shared by every view that shows it (the top
// bar's Devices menu, the hub's Overview and Monitor). A feed polls only while
// someone subscribes and the window is visible, at the fastest interval any
// subscriber asked for, and keeps a short history for sparklines.

/** How many samples a feed keeps for charts. */
export const STATS_HISTORY = 90;

export interface DeviceStatsFeed {
  /** The newest sample, or null before the first one arrives. */
  latest: DeviceStats | null;
  /** Oldest first, at most STATS_HISTORY samples. */
  history: readonly DeviceStats[];
  /** The last failure, cleared by the next good sample. */
  error: string | null;
  /** True until the first answer (sample or failure) arrives. */
  loading: boolean;
}

interface Feed {
  state: DeviceStatsFeed;
  listeners: Set<() => void>;
  intervals: Map<symbol, number>;
  cancel: (() => void) | null;
  inFlight: AbortController | null;
}

const EMPTY: DeviceStatsFeed = { latest: null, history: [], error: null, loading: true };
const feeds = new Map<string, Feed>();

function feedFor(host: string): Feed {
  let feed = feeds.get(host);
  if (!feed) {
    feed = { state: EMPTY, listeners: new Set(), intervals: new Map(), cancel: null, inFlight: null };
    feeds.set(host, feed);
  }
  return feed;
}

const publish = (feed: Feed, next: DeviceStatsFeed) => { feed.state = next; feed.listeners.forEach(listener => listener()); };
const fastest = (feed: Feed) => Math.min(...feed.intervals.values());

function schedule(host: string, feed: Feed, delay: number) {
  feed.cancel?.();
  feed.cancel = visibleTimeout(() => { void poll(host, feed); }, delay);
}

/**
 * The agent reads Linux sensors only, so on this Mac its sample has no
 * temperatures: the app reads them natively (src-tauri temperatures.rs) as
 * part of the same poll. A failed read keeps the sample without them.
 */
async function withLocalTemperatures(host: string, sample: DeviceStats): Promise<DeviceStats> {
  if (host !== "" || !HAS_TAURI || sample.temperatures.length) return sample;
  try {
    const temperatures = await invoke<DeviceTemperature[]>("mac_temperatures");
    return temperatures.length ? { ...sample, temperatures } : sample;
  } catch {
    return sample;
  }
}

async function poll(host: string, feed: Feed) {
  feed.cancel = null;
  if (!feed.intervals.size) return;
  const controller = new AbortController();
  feed.inFlight = controller;
  const timeout = setTimeout(() => controller.abort(), 15000);
  try {
    const sample = await withLocalTemperatures(host, await fetchDeviceStats(host, controller.signal));
    const history = [...feed.state.history, sample].slice(-STATS_HISTORY);
    publish(feed, { latest: sample, history, error: null, loading: false });
  } catch (error) {
    if (feed.intervals.size) publish(feed, { ...feed.state, error: error instanceof Error ? error.message : String(error), loading: false });
  } finally {
    clearTimeout(timeout);
    if (feed.inFlight === controller) feed.inFlight = null;
  }
  // Waits after each answer rather than on a fixed clock, so a slow device is never asked twice at once.
  if (feed.intervals.size) schedule(host, feed, fastest(feed));
}

function subscribe(host: string, interval: number): () => void {
  const feed = feedFor(host);
  const key = Symbol(host);
  const wasIdle = !feed.intervals.size;
  feed.intervals.set(key, interval);
  if (wasIdle && !feed.inFlight) void poll(host, feed);
  return () => {
    feed.intervals.delete(key);
    if (feed.intervals.size) return;
    feed.cancel?.();
    feed.cancel = null;
    feed.inFlight?.abort();
    feed.inFlight = null;
  };
}

/** Peeks at a device's feed without subscribing. */
export const deviceStatsSnapshot = (host: string): DeviceStatsFeed => feeds.get(host)?.state ?? EMPTY;

export interface LiveDeviceStats extends DeviceStatsFeed {
  /** True when the user turned live stats off, for every device or for this one; nothing is fetched then. */
  paused: boolean;
}

/**
 * Live stats of one device while `active` and allowed by the Devices hub
 * preferences, shared with every other subscriber of the same device. It
 * refreshes at the preferred interval unless `interval` asks for a specific
 * one. `host` is "" for this device.
 */
export function useDeviceStats(deviceId: string, host: string, active = true, interval?: number): LiveDeviceStats {
  const allowed = useDeviceHubPrefs(prefs => liveStatsAllowed(prefs, deviceId));
  const preferred = useDeviceHubPrefs(prefs => prefs.interval);
  const every = interval ?? preferred;
  const polling = active && allowed;
  useEffect(() => (polling ? subscribe(host, every) : undefined), [host, polling, every]);
  const feed = useSyncExternalStore(
    (listener) => { const entry = feedFor(host); entry.listeners.add(listener); return () => { entry.listeners.delete(listener); }; },
    () => deviceStatsSnapshot(host),
    () => EMPTY,
  );
  return { ...feed, paused: !allowed, loading: allowed && feed.loading };
}
