import { create } from "zustand";
import { useStore } from "./store";
import { detectedKey, noteDetectedAgents } from "./sessionAgents";
import { notify } from "./notifications";
import { deviceHost } from "../devices";
import { fetchSessionActivity, fetchSessionLayout, restoreDeviceSessions, type SessionActivity, type SessionLayout } from "../serverApi";
import { rowAgent } from "../ui/LiveSessionIcon";
import { visibleInterval } from "../visibility";
import { parseDeviceRecord, recordFrom, sessionsToRestore, type DeviceRecord } from "../remoteRestore";

// Keeps remote devices' sessions safe across a restart of the device, as the
// local guard (sessionRefresh.ts) does for this Mac's terminal server: every
// few seconds each enabled remote device's sessions, folders and agents are
// recorded; when a device comes back with a new boot, the recorded sessions
// it lost are created again and their agents continue their conversations.
// Every app window runs this, so the work is done under one lock across them.

const KEY = "pzza.remote.sessions.v1";
const TICK_MS = 15_000;
const LOCK = "pzza-remote-session-guard";

function loadRecords(): Record<string, DeviceRecord> {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(KEY) ?? "{}");
    if (!value || typeof value !== "object" || Array.isArray(value)) return {};
    return Object.fromEntries(Object.entries(value).flatMap(([host, record]) => {
      const parsed = parseDeviceRecord(record);
      return parsed ? [[host, parsed]] : [];
    }));
  } catch {
    return {};
  }
}

function saveRecord(host: string, record: DeviceRecord): void {
  try {
    localStorage.setItem(KEY, JSON.stringify({ ...loadRecords(), [host]: record }));
  } catch {
    /* Storage full or unavailable: the next round tries again. */
  }
}

// A removed device's record goes with it; a turned-off one keeps its record.
function forgetRemovedDevices(hosts: ReadonlySet<string>): void {
  const records = loadRecords();
  const kept = Object.fromEntries(Object.entries(records).filter(([host]) => hosts.has(host)));
  if (Object.keys(kept).length === Object.keys(records).length) return;
  try { localStorage.setItem(KEY, JSON.stringify(kept)); } catch { /* Tried again next round. */ }
}

/** The folder each remote session is in, by "host::session", for snapshots of tiles opened without one. */
export const useRemoteFolders = create<{ folders: Record<string, string> }>(() => ({ folders: {} }));

function noteFolders(host: string, layout: SessionLayout, rows: readonly SessionActivity[]): void {
  const folders = Object.fromEntries(Object.entries(useRemoteFolders.getState().folders).filter(([key]) => !key.startsWith(`${host}::`)));
  for (const session of layout.sessions) {
    const active = rows.find((row) => row.session === session.name && row.active)?.window;
    const path = (session.windows.find((window) => window.index === active) ?? session.windows[0])?.path;
    if (path) folders[detectedKey(host, session.name)] = path;
  }
  useRemoteFolders.setState({ folders });
}

// One device: restore what a restart lost, then record what runs now.
async function guardDevice(host: string, name: string): Promise<void> {
  const layout = await fetchSessionLayout(host).catch(() => null);
  if (!layout) return; // Unreachable now: the record stays as it was.
  const previous = loadRecords()[host];
  const lost = sessionsToRestore(previous, layout, Date.now());
  if (lost.length && previous) {
    const result = await restoreDeviceSessions(host, lost).catch((error: unknown) => ({
      restored: [] as string[], resumed: [] as string[], failed: lost.map((session) => ({ session: session.name, error: error instanceof Error ? error.message : "" })),
    }));
    // The old record moves to the new boot, so the same loss is never
    // restored twice; the next round records what actually runs.
    saveRecord(host, { ...previous, boot: layout.boot, at: Date.now() });
    notifyRestored(name, result);
    if (result.restored.length) {
      window.dispatchEvent(new CustomEvent("pzza:sessions-changed", { detail: { host } }));
      void useStore.getState().loadSessions().catch(() => {});
    }
    return;
  }
  const rows = await fetchSessionActivity(host).catch(() => null);
  if (rows) {
    noteDetectedAgents(host, rows, rowAgent);
    noteFolders(host, layout, rows);
  }
  saveRecord(host, recordFrom(layout, rows, previous, rowAgent, Date.now()));
}

function notifyRestored(device: string, result: { restored: string[]; resumed: string[]; failed: { session: string; error: string }[] }): void {
  const parts: string[] = [];
  if (result.restored.length) parts.push(`${device} restarted, so ${list(result.restored)} ${result.restored.length === 1 ? "was" : "were"} started again in ${result.restored.length === 1 ? "its" : "their"} folders.`);
  if (result.resumed.length) parts.push(`Agents continue in ${list(result.resumed)}.`);
  if (result.failed.length) parts.push(`Could not restore ${result.failed.map((item) => item.error ? `${item.session} (${item.error})` : item.session).join(", ")}.`);
  if (!parts.length) return;
  notify({ category: "app", title: result.restored.length ? `Sessions restored on ${device}` : `Sessions not restored on ${device}`, body: parts.join(" ") });
}

const list = (names: string[]) => (names.length > 3 ? `${names.slice(0, 3).join(", ")} and ${names.length - 3} more` : names.join(", "));

/** Starts the remote session guard; returns its stop. */
export function startRemoteSessionGuard(intervalMs = TICK_MS): () => void {
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const devices = useStore.getState().activeDevices.filter((device) => deviceHost(device));
      forgetRemovedDevices(new Set(useStore.getState().devices.map(deviceHost)));
      if (!devices.length) return;
      const work = async () => {
        for (const device of devices) await guardDevice(deviceHost(device), device.name).catch(() => {});
      };
      // One window at a time does this; the others wait and then see the
      // record already moved to the new boot.
      if (navigator.locks) await navigator.locks.request(LOCK, work);
      else await work();
    } finally {
      running = false;
    }
  };
  void tick();
  return visibleInterval(() => void tick(), intervalMs);
}

