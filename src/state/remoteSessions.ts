import { useStore } from "./store";
import { detectedKey, noteDetectedAgents } from "./sessionAgents";
import { useRemoteFolders } from "./sessionFolders";
import { notify } from "./notifications";
import { deviceHost } from "../devices";
import { fetchSessionActivity, fetchSessionLayout, restoreDeviceSessions, type SessionActivity, type SessionLayout } from "../serverApi";
import { rowAgent } from "../ui/LiveSessionIcon";
import { visibleInterval } from "../visibility";
import { parseDeviceRecord, recordAfterRestore, recordFrom, sessionsToRestore, type DeviceRecord } from "../remoteRestore";

// Keeps remote devices' sessions safe across a restart of the device, as the
// local guard (sessionRefresh.ts) does for this Mac's terminal server: every
// few seconds each enabled remote device's sessions, folders and agents are
// recorded; when a device comes back with a new boot, the recorded sessions
// it lost are created again and their agents continue their conversations.
// Every app window runs this, so each device is done under a lock across them,
// and so is every change to the records they share.

const KEY = "pzza.remote.sessions.v1";
const TICK_MS = 15_000;
const LOCK = "pzza-remote-session-guard";

async function locked(name: string, work: () => void | Promise<void>): Promise<void> {
  if (navigator.locks) await navigator.locks.request(name, work);
  else await work();
}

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

const saveRecord = (host: string, record: DeviceRecord): Promise<void> => locked(LOCK, () => {
  try {
    localStorage.setItem(KEY, JSON.stringify({ ...loadRecords(), [host]: record }));
  } catch {
    /* Storage full or unavailable: the next round tries again. */
  }
});

// A removed device's record goes with it; a turned-off one keeps its record.
const forgetRemovedDevices = (hosts: ReadonlySet<string>): Promise<void> => locked(LOCK, () => {
  const records = loadRecords();
  const kept = Object.fromEntries(Object.entries(records).filter(([host]) => hosts.has(host)));
  if (Object.keys(kept).length === Object.keys(records).length) return;
  try { localStorage.setItem(KEY, JSON.stringify(kept)); } catch { /* Tried again next round. */ }
});

function noteFolders(host: string, layout: SessionLayout, rows: readonly SessionActivity[]): void {
  const known = useRemoteFolders.getState().folders;
  const folders = Object.fromEntries(Object.entries(known).filter(([key]) => !key.startsWith(`${host}::`)));
  for (const session of layout.sessions) {
    const active = rows.find((row) => row.session === session.name && row.active)?.window;
    const path = (session.windows.find((window) => window.index === active) ?? session.windows[0])?.path;
    if (path) folders[detectedKey(host, session.name)] = path;
  }
  // Every tile reads these: a round that found nothing new redraws nothing.
  const keys = Object.keys(folders);
  if (keys.length === Object.keys(known).length && keys.every((key) => known[key] === folders[key])) return;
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
      restored: [] as string[], resumed: [] as string[], failed: lost.map((session) => ({ session: session.name, error: error instanceof Error ? error.message : "", unreachable: true })),
    }));
    const again = result.failed.filter((item) => item.unreachable).map((item) => item.session);
    await saveRecord(host, recordAfterRestore(previous, layout.boot, again, Date.now()));
    notifyRestored(name, { ...result, failed: result.failed.filter((item) => !item.unreachable) });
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
  await saveRecord(host, recordFrom(layout, rows, previous, rowAgent, Date.now()));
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
  // Each device on its own: one that does not answer holds back no other.
  const running = new Set<string>();
  const guard = async (host: string, name: string) => {
    if (running.has(host)) return;
    running.add(host);
    // One window at a time does this; the others wait and then see the
    // record already moved to the new boot.
    try { await locked(`${LOCK}:${host}`, () => guardDevice(host, name)); }
    catch { /* Tried again next round. */ }
    finally { running.delete(host); }
  };
  const tick = () => {
    const { devices, activeDevices } = useStore.getState();
    void forgetRemovedDevices(new Set(devices.map(deviceHost)));
    for (const device of activeDevices) if (deviceHost(device)) void guard(deviceHost(device), device.name);
  };
  tick();
  return visibleInterval(tick, intervalMs);
}

