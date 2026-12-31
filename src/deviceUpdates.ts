import { create } from "zustand";
import { updateDeviceAgent, type AgentUpdateResult } from "./deviceAgentUpdate";
import { THIS_MAC, deviceHost, noticeDeviceFor, type Device } from "./devices";
import { fetchDeviceVersion, type DeviceVersion } from "./serverApi";
import { notify } from "./state/notifications";
import { useStore } from "./state/store";

// Keeps PzzaCode on the other devices at this app's version. After an update
// the app starts again, finds every device behind it, and installs its own
// agent there. A device that is off is asked again until it answers.

const FIRST_MS = 5_000, ROUND_MS = 2 * 60_000;
/** After a failed update, and for a device that has no PzzaCode. */
const LATER_MS = 60 * 60_000;

export type DeviceUpdatePhase = "checking" | "current" | "none" | "updating" | "password" | "failed" | "unreachable";
export interface DeviceUpdate { phase: DeviceUpdatePhase; version: string | null; error: string | null; at: number }

export const useDeviceUpdates = create<{ byHost: Record<string, DeviceUpdate> }>(() => ({ byHost: {} }));

/** Whether the next round has to look at a device again. */
export function isDue(known: DeviceUpdate | undefined, now: number): boolean {
  if (!known || known.phase === "unreachable") return true;
  return (known.phase === "failed" || known.phase === "none") && now - known.at >= LATER_MS;
}

export interface UpdateSteps {
  read: (host: string) => Promise<DeviceVersion>;
  install: (host: string, options: { ask: boolean }) => Promise<AgentUpdateResult>;
  set: (change: Omit<DeviceUpdate, "at">) => void;
}

/**
 * Brings one device to this app's version. Resolves with how it ended, and
 * whether an update was tried. `ask` lets it open a terminal for a password.
 */
export async function bringUp(host: string, ask: boolean, { read, install, set }: UpdateSteps): Promise<{ phase: DeviceUpdatePhase; tried: boolean; version: string | null; error: string | null }> {
  const end = (phase: DeviceUpdatePhase, tried: boolean, version: string | null, error: string | null = null) => {
    set({ phase, version, error });
    return { phase, tried, version, error };
  };
  let found: DeviceVersion;
  try { found = await read(host); }
  catch { return end("unreachable", false, null); }
  if (!found.installed) return end("none", false, null);
  if (!found.behind) return end("current", false, found.version);
  set({ phase: "updating", version: found.version, error: null });
  const result = await install(host, { ask });
  if (!result.ok) return result.terminal && !result.error ? end("password", true, found.version) : end("failed", true, found.version, result.error);
  // The installer names its version only once the new agent answers.
  try { found = await read(host); }
  catch { return end("unreachable", true, found.version); }
  return found.behind ? end("failed", true, found.version, "The update is installed, but PzzaCode does not answer on that device.") : end("current", true, found.version);
}

const running = new Map<string, Promise<void>>();

function announce(device: Device, ended: Awaited<ReturnType<typeof bringUp>>): void {
  if (!ended.tried) return;
  const host = deviceHost(device);
  const about = { category: "app" as const, device: noticeDeviceFor(useStore.getState().devices, host), target: { section: "devices" as const }, dedupeKey: `device-update:${host}:${ended.phase}` };
  if (ended.phase === "current") notify({ ...about, event: "setup-installed", title: `${device.name} is up to date`, body: `It runs PzzaCode ${ended.version ?? __APP_VERSION__} now, like this device.` });
  else if (ended.phase === "password") notify({ ...about, event: "setup-failed", title: `${device.name} needs its password`, body: "Update PzzaCode there from its page in Settings, Devices. A terminal asks for the password." });
  else if (ended.phase === "failed") notify({ ...about, event: "setup-failed", title: `Could not update ${device.name}`, body: ended.error ?? "The update did not finish." });
}

/** Checks a device and updates it when it is behind. One at a time per device. */
export function updateDevice(device: Device, { ask = true }: { ask?: boolean } = {}): Promise<void> {
  const host = deviceHost(device);
  const active = running.get(host);
  if (active) return active;
  const set = (change: Omit<DeviceUpdate, "at">) => useDeviceUpdates.setState(({ byHost }) => ({ byHost: { ...byHost, [host]: { ...change, at: Date.now() } } }));
  if (!useDeviceUpdates.getState().byHost[host]) set({ phase: "checking", version: null, error: null });
  const run = bringUp(host, ask, { read: fetchDeviceVersion, install: updateDeviceAgent, set })
    .then((ended) => announce(device, ended))
    .finally(() => running.delete(host));
  running.set(host, run);
  return run;
}

function round(): void {
  const { byHost } = useDeviceUpdates.getState();
  for (const device of useStore.getState().devices) {
    if (device.id !== THIS_MAC.id && !device.disabled && isDue(byHost[deviceHost(device)], Date.now())) void updateDevice(device, { ask: false });
  }
}

export function startDeviceUpdates(): () => void {
  const first = setTimeout(round, FIRST_MS);
  const timer = setInterval(round, ROUND_MS);
  // One that was just added or turned on does not wait for the next round.
  const stop = useStore.subscribe((state, previous) => { if (state.devices !== previous.devices) round(); });
  return () => { clearTimeout(first); clearInterval(timer); stop(); };
}
