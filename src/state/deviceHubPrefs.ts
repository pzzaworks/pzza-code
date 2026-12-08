import { create } from "zustand";

// What the Devices hub may fetch and show. Live data is opt-out at every
// level: a master switch, per-device switches, how often a visible view
// refreshes, and whether the top bar's Devices menu shows live meters.
// Nothing polls in the background: a feed runs only while a view that shows
// it is open and the window is visible.

const KEY = "pzza.deviceHub";

export const LIVE_INTERVALS = [1000, 2500, 5000, 10000] as const;
export type LiveInterval = typeof LIVE_INTERVALS[number];

export interface DeviceHubPrefs {
  /** Master switch for every live stat (menu meters, Overview, Monitor, Processes, Docker refresh). */
  liveStats: boolean;
  /** Live meters on the device cards of the top bar's Devices menu. */
  menuMeters: boolean;
  /** How often an open view refreshes, in ms. */
  interval: LiveInterval;
  /** Devices whose live stats are turned off, by device id. */
  pausedDevices: readonly string[];
  /** Whether the Docker view loads at all. */
  docker: boolean;
}

export const DEVICE_HUB_PREF_DEFAULTS: DeviceHubPrefs = {
  liveStats: true,
  menuMeters: true,
  interval: 2500,
  pausedDevices: [],
  docker: true,
};

function load(): DeviceHubPrefs {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(KEY) ?? "null");
    if (!value || typeof value !== "object") return DEVICE_HUB_PREF_DEFAULTS;
    const saved = value as Partial<Record<keyof DeviceHubPrefs, unknown>>;
    const flag = (key: "liveStats" | "menuMeters" | "docker") => typeof saved[key] === "boolean" ? saved[key] as boolean : DEVICE_HUB_PREF_DEFAULTS[key];
    return {
      liveStats: flag("liveStats"),
      menuMeters: flag("menuMeters"),
      docker: flag("docker"),
      interval: LIVE_INTERVALS.find(interval => interval === saved.interval) ?? DEVICE_HUB_PREF_DEFAULTS.interval,
      pausedDevices: Array.isArray(saved.pausedDevices) ? saved.pausedDevices.filter((id): id is string => typeof id === "string").slice(0, 64) : [],
    };
  } catch {
    return DEVICE_HUB_PREF_DEFAULTS;
  }
}

function save(prefs: DeviceHubPrefs) {
  try { localStorage.setItem(KEY, JSON.stringify(prefs)); } catch { /* storage unavailable: this session only */ }
}

interface DeviceHubPrefsState extends DeviceHubPrefs {
  update: (patch: Partial<DeviceHubPrefs>) => void;
  setDevicePaused: (deviceId: string, paused: boolean) => void;
}

const pick = ({ liveStats, menuMeters, interval, pausedDevices, docker }: DeviceHubPrefs): DeviceHubPrefs => ({ liveStats, menuMeters, interval, pausedDevices, docker });

export const useDeviceHubPrefs = create<DeviceHubPrefsState>((set, get) => ({
  ...load(),
  update: (patch) => { set(patch); save(pick(get())); },
  setDevicePaused: (deviceId, paused) => {
    const rest = get().pausedDevices.filter(id => id !== deviceId);
    set({ pausedDevices: paused ? [...rest, deviceId] : rest });
    save(pick(get()));
  },
}));

/** Whether live stats may be fetched for this device right now. */
export const liveStatsAllowed = (prefs: Pick<DeviceHubPrefs, "liveStats" | "pausedDevices">, deviceId: string) =>
  prefs.liveStats && !prefs.pausedDevices.includes(deviceId);
