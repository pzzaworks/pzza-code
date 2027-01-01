import { useCallback, useEffect, useSyncExternalStore } from "react";
import { fetchPortDetails, type PortDetails } from "../serverApi";
import { visibleTimeout } from "../visibility";

// The ports each session's own servers listen on. One lookup per device serves
// all of its tiles, every 20 seconds, or every 4 while a tile waits for its
// server to start. Nothing is asked while the window is hidden.
const POLL_MS = 20000;
const WAITING_MS = 4000;
const NONE: readonly number[] = [];

interface DevicePorts {
  uses: Map<symbol, number>;
  ports: Map<string, readonly number[]>;
  details: readonly PortDetails[];
  listeners: Set<() => void>;
  reading: boolean;
  due?: number;
  cancel?: () => void;
}
const devices = new Map<string, DevicePorts>();

function schedule(host: string, device: DevicePorts, soon = false) {
  if (!device.uses.size) return;
  const due = Date.now() + (soon ? 50 : Math.min(...device.uses.values()));
  if (device.cancel && device.due !== undefined && device.due <= due) return;
  device.cancel?.();
  device.due = due;
  device.cancel = visibleTimeout(() => { device.cancel = undefined; void read(host, device); }, due - Date.now());
}

async function read(host: string, device: DevicePorts) {
  if (device.reading) return;
  device.reading = true;
  try {
    const found = new Map<string, number[]>();
    device.details = await fetchPortDetails(host);
    for (const entry of device.details) {
      if (entry.system || entry.internal) continue;
      for (const session of new Set(entry.processes.flatMap((process) => process.session ?? []))) found.set(session, [...found.get(session) ?? [], entry.port]);
    }
    let changed = false;
    for (const session of new Set([...device.ports.keys(), ...found.keys()])) {
      const next = (found.get(session) ?? []).sort((a, b) => a - b), before = device.ports.get(session) ?? NONE;
      if (next.length === before.length && next.every((port, index) => port === before[index])) continue;
      changed = true;
      if (next.length) device.ports.set(session, next); else device.ports.delete(session);
    }
    if (changed) for (const notify of device.listeners) notify();
  } catch { /* The device cannot be asked right now: what was known stays. */ }
  device.reading = false;
  schedule(host, device);
}

/** Whether a server started in `session` holds this port. */
export const servedBy = (entry: PortDetails, session: string): boolean => !entry.system && !entry.internal && entry.processes.some((process) => process.session === session);

/** What the last look at this device found. */
export const lastPortDetails = (host: string): readonly PortDetails[] => devices.get(host)?.details ?? [];

/** Looks again right away: a server of this device was just seen starting. */
export function refreshSessionPorts(host: string): void {
  const device = devices.get(host);
  if (device) schedule(host, device, true);
}

/** The ports the servers of `session` listen on, lowest first. */
export function useSessionPorts(host: string, session: string, use: "off" | "shown" | "waiting"): readonly number[] {
  const subscribe = useCallback((notify: () => void) => {
    const device = devices.get(host) ?? { uses: new Map(), ports: new Map(), details: [], listeners: new Set(), reading: false };
    devices.set(host, device);
    device.listeners.add(notify);
    return () => { device.listeners.delete(notify); };
  }, [host]);
  const ports = useSyncExternalStore(subscribe, () => (use === "off" ? NONE : devices.get(host)?.ports.get(session) ?? NONE));
  useEffect(() => {
    const device = devices.get(host);
    if (use === "off" || !device) return;
    const key = Symbol(session);
    const first = !device.uses.size;
    device.uses.set(key, use === "waiting" ? WAITING_MS : POLL_MS);
    schedule(host, device, first || use === "waiting");
    return () => {
      device.uses.delete(key);
      if (!device.uses.size) { device.cancel?.(); device.cancel = undefined; }
    };
  }, [host, session, use]);
  return ports;
}
