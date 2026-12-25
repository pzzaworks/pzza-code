import type { DeviceGpu, DeviceNetwork, DeviceStats } from "../deviceHubTypes";

// Short, readable numbers for the Devices hub: binary sizes, rates, compact
// durations. Unknown values read as "-".

const UNITS = ["B", "KB", "MB", "GB", "TB", "PB"];

export function formatBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes)) return "-";
  let value = Math.max(0, bytes);
  let unit = 0;
  while (value >= 1024 && unit < UNITS.length - 1) { value /= 1024; unit++; }
  const digits = unit === 0 || value >= 100 ? 0 : value >= 10 ? 1 : 2;
  return `${value.toFixed(digits)} ${UNITS[unit]}`;
}

export const formatRate = (bytes: number | null | undefined): string =>
  bytes === null || bytes === undefined || !Number.isFinite(bytes) ? "-" : `${formatBytes(bytes)}/s`;

export function formatPercent(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "-";
  return `${value < 10 ? value.toFixed(1) : Math.round(value)}%`;
}

/** 3d 4h, 5h 12m, 12m, 40s. */
export function formatDuration(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds)) return "-";
  const total = Math.max(0, Math.floor(seconds));
  const days = Math.floor(total / 86400);
  const hours = Math.floor((total % 86400) / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  if (days) return `${days}d ${hours}h`;
  if (hours) return `${hours}h ${minutes}m`;
  if (minutes) return `${minutes}m`;
  return `${total}s`;
}

export const formatInterval = (ms: number) => `${ms % 1000 ? (ms / 1000).toFixed(1) : ms / 1000} s`;

export const OS_LABEL: Record<DeviceStats["os"], string> = { linux: "Linux", macos: "macOS" };

export const memoryPercent = (stats: DeviceStats) => stats.memory.total ? (stats.memory.used / stats.memory.total) * 100 : null;
export const swapPercent = (stats: DeviceStats) => stats.memory.swapTotal ? (stats.memory.swapUsed / stats.memory.swapTotal) * 100 : null;
export const gpuMemoryPercent = (gpu: DeviceGpu) => gpu.memoryUsed !== null && gpu.memoryTotal ? (gpu.memoryUsed / gpu.memoryTotal) * 100 : null;
/** The GPU that works hardest, for a view with room for one. */
export const busiestGpu = (gpus: readonly DeviceGpu[]): DeviceGpu | undefined =>
  gpus.reduce<DeviceGpu | undefined>((top, gpu) => !top || (gpu.usage ?? -1) > (top.usage ?? -1) ? gpu : top, undefined);
export const diskPercent = (disk: { total: number; used: number }) => disk.total ? (disk.used / disk.total) * 100 : null;

const isLoopback = (network: DeviceNetwork) => network.name === "lo" || network.name.startsWith("lo0") || network.address.startsWith("127.");

/** Interfaces worth showing, busiest first: loopback and ones that never moved a byte are left out. */
export function mainInterfaces(networks: readonly DeviceNetwork[], limit = 6): DeviceNetwork[] {
  return networks
    .filter(network => !isLoopback(network) && network.rxTotal + network.txTotal > 0)
    .sort((a, b) => (b.rxTotal + b.txTotal) - (a.rxTotal + a.txTotal))
    .slice(0, limit);
}

/** A disk's display name: its filesystem label (e.g. pz-devbox-backup), else its mount point. */
export const diskName = (disk: { label: string; mount: string }) => disk.label || disk.mount;

export type TempTone = "ok" | "warn" | "danger";
/** How hot a sensor is against its own high mark (80/90 C when it reports none). */
export function temperatureTone(celsius: number, high: number | null): TempTone {
  const danger = high ?? 90;
  const warn = high !== null ? high - 10 : 80;
  return celsius >= danger ? "danger" : celsius >= warn ? "warn" : "ok";
}
