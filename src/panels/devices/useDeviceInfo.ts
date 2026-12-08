import { useEffect, useState } from "react";
import { deviceHost, type Device } from "../../devices";
import { fetchDeviceInfo, type DeviceInfo } from "../../serverApi";
import { visibleTimeout } from "../../visibility";

// A device's system details (OS, kernel, CPU, memory, addresses, connection),
// refreshed every 10 seconds while a view shows them and the window is
// visible. The last answer per device is kept, so reopening a page shows it
// at once.

const REFRESH_MS = 10_000;
const snapshots = new Map<string, DeviceInfo>();

export interface DeviceInfoState {
  result: DeviceInfo | null;
  error: string | null;
  loading: boolean;
  /** Asks the device again now, skipping the agent's own short cache. */
  refresh: () => void;
}

export function useDeviceInfo(device: Device, active: boolean): DeviceInfoState {
  const host = deviceHost(device);
  const [result, setResult] = useState<DeviceInfo | null>(() => snapshots.get(host) ?? null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(active);
  const [fresh, setFresh] = useState(0);

  useEffect(() => {
    setResult(snapshots.get(host) ?? null);
    setError(null);
  }, [host]);

  useEffect(() => {
    if (!active) { setLoading(false); return; }
    let disposed = false;
    let cancel: (() => void) | undefined;
    const controller = new AbortController();
    const load = async (forced: boolean) => {
      setLoading(true);
      try {
        const next = await fetchDeviceInfo(host, controller.signal, forced);
        if (disposed) return;
        if (next.info) {
          if (snapshots.size >= 128) snapshots.delete(snapshots.keys().next().value ?? "");
          snapshots.set(host, next);
        }
        setResult(next);
        setError(null);
      } catch (cause) {
        if (!disposed) setError(cause instanceof Error ? cause.message : String(cause));
      } finally {
        if (!disposed) {
          setLoading(false);
          cancel = visibleTimeout(() => void load(false), REFRESH_MS);
        }
      }
    };
    void load(fresh > 0);
    return () => { disposed = true; controller.abort(); cancel?.(); };
  }, [host, active, fresh]);

  return { result, error, loading, refresh: () => setFresh((value) => value + 1) };
}

export function formatBytes(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value) || value < 0) return "Unavailable";
  if (value === 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const unit = Math.min(Math.floor(Math.log(value) / Math.log(1024)), units.length - 1);
  return `${(value / 1024 ** unit).toFixed(unit > 1 ? 1 : 0)} ${units[unit]}`;
}

export function formatUptime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "Unavailable";
  const minutes = Math.floor(seconds / 60);
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  return `${days ? `${days}d ` : ""}${hours}h ${minutes % 60}m`;
}
