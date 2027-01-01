import { useMemo, useState } from "react";
import { AlertTriangle, EthernetPort, Monitor as MonitorIcon, Settings as SettingsIcon, type LucideIcon } from "lucide-react";
import { TerminalIcon } from "../icons/TerminalIcon";
import type { ReactNode } from "react";
import type { DeviceGpu, DeviceStats } from "../deviceHubTypes";
import type { Device } from "../devices";
import { STATS_HISTORY, type LiveDeviceStats } from "../state/deviceStats";
import { AsyncButton } from "../ui/AsyncButton";
import { Meter, Sparkline } from "../ui/charts";
import { DeviceSessions } from "../panels/devices/DeviceSessions";
import "../panels/devices/DevicesSettings.css";
import { openDeviceSettings, openPortManager, openRemoteDesktopOn, openNewSessionOn, remoteDesktopAvailable } from "./hubActions";
import { HubLoading, HubMessage, LiveOff } from "./HubStates";
import { diskName, diskPercent, formatBytes, formatDuration, formatPercent, formatRate, gpuMemoryPercent, mainInterfaces, memoryPercent, temperatureTone } from "./hubFormat";

// The page a device opens on: what to do there, its live values in one strip,
// the sessions it runs and its plain details.

export function Card({ icon: Icon, title, meta, className = "", children }: { icon: LucideIcon; title: string; meta?: ReactNode; className?: string; children: ReactNode }) {
  return <section className={`dh-card ${className}`} aria-label={title}>
    <header className="dh-card-head">
      <Icon size={14} strokeWidth={1.9} aria-hidden="true" />
      <h3>{title}</h3>
      {meta ? <span className="dh-card-meta">{meta}</span> : null}
    </header>
    {children}
  </section>;
}

export function Facts({ rows }: { rows: readonly [string, ReactNode][] }) {
  return <dl className="dh-facts">
    {rows.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}
  </dl>;
}

export const percentText = (value: number) => formatPercent(value);
export const rateText = (value: number) => formatRate(value);

/** A GPU's own memory as a meter; nothing for one that shares the device's memory. */
export function GpuMemory({ gpu }: { gpu: DeviceGpu }) {
  const used = gpuMemoryPercent(gpu);
  return used === null ? null : <Meter value={used} label={`${gpu.name} memory used`} title="Memory" valueText={`${formatBytes(gpu.memoryUsed)} of ${formatBytes(gpu.memoryTotal)}`} warn={90} danger={97} />;
}

// The Sessions tab lists the rest.
const OVERVIEW_SESSIONS = 5;

function QuickActions({ device, os }: { device: Device; os: string | undefined }) {
  const [busy, setBusy] = useState<"terminal" | "desktop" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const run = (kind: "terminal" | "desktop", work: () => Promise<void>) => {
    if (busy) return;
    setBusy(kind);
    setError(null);
    void work().catch((failure: unknown) => setError(failure instanceof Error ? failure.message : String(failure))).finally(() => setBusy(null));
  };
  return <div className="dh-actions-wrap">
    <div className="dh-actions" role="group" aria-label="Quick actions">
      <AsyncButton className="btn btn-sm" icon={TerminalIcon} loading={busy === "terminal"} onClick={() => run("terminal", () => openNewSessionOn(device))}>New session</AsyncButton>
      {remoteDesktopAvailable(device, os) ? <AsyncButton className="btn btn-sm" icon={MonitorIcon} loading={busy === "desktop"} onClick={() => run("desktop", () => openRemoteDesktopOn(device))}>Remote desktop</AsyncButton> : null}
      <button type="button" className="btn btn-sm" onClick={openPortManager}><EthernetPort size={14} strokeWidth={1.9} aria-hidden="true" />Port manager</button>
      <button type="button" className="btn btn-sm" onClick={() => openDeviceSettings(device.id)}><SettingsIcon size={14} strokeWidth={1.9} aria-hidden="true" />Device settings</button>
    </div>
    {error ? <p className="dh-inline-error" role="alert">{error}</p> : null}
  </div>;
}

/** One live value of the strip on top: what it is, how much, of what, and its last minutes. */
function Vital({ name, value, detail, values, warn = 75, danger = 90 }: { name: string; value: number | null; detail: string; values: readonly (number | null)[]; warn?: number; danger?: number }) {
  const tone = value === null ? "" : value >= danger ? " is-danger" : value >= warn ? " is-warn" : "";
  return <div className={`dh-vital${tone}`}>
    <span className="dh-vital-name">{name}</span>
    <strong>{value === null ? "-" : formatPercent(value)}</strong>
    <span className="dh-vital-detail" title={detail}>{detail}</span>
    <Sparkline values={values} capacity={STATS_HISTORY} max={100} height={46} label={`${name} history`} format={percentText} />
  </div>;
}

function Vitals({ stats, history }: { stats: DeviceStats; history: readonly DeviceStats[] }) {
  // The fullest disk is the one that runs out first.
  const disk = useMemo(() => [...stats.disks].sort((a, b) => (diskPercent(b) ?? 0) - (diskPercent(a) ?? 0))[0], [stats.disks]);
  return <div className="dh-vitals" role="group" aria-label="Live values">
    <Vital name="CPU" value={stats.cpu.total} detail={stats.cpu.model} values={history.map(sample => sample.cpu.total)} />
    {stats.gpus.map((gpu, index) => <Vital key={index} name={stats.gpus.length > 1 ? `GPU ${index + 1}` : "GPU"} value={gpu.usage} detail={gpu.name} values={history.map(sample => sample.gpus[index]?.usage ?? null)} />)}
    <Vital name="Memory" value={memoryPercent(stats)} detail={`${formatBytes(stats.memory.used)} of ${formatBytes(stats.memory.total)}`} values={history.map(memoryPercent)} warn={80} danger={92} />
    {disk ? <Vital name="Disk" value={diskPercent(disk)} detail={`${formatBytes(disk.used)} of ${formatBytes(disk.total)}`} values={history.map(sample => { const same = sample.disks.find(item => item.mount === disk.mount); return same ? diskPercent(same) : null; })} warn={85} danger={95} /> : null}
  </div>;
}

function Detail({ title, rows }: { title: string; rows: readonly [string, ReactNode][] }) {
  return <section className="dh-detail" aria-label={title}><h3>{title}</h3><Facts rows={rows} /></section>;
}

/** What the strip has no room for, in plain columns. Monitor has the graphs. */
function Details({ stats }: { stats: DeviceStats }) {
  const networks = mainInterfaces(stats.network, 3);
  return <div className="dh-details">
    <Detail title="System" rows={[["Hostname", stats.hostname], ["Uptime", formatDuration(stats.uptime)], ["Processes", stats.processCount.toLocaleString()],
      ["Cores", `${stats.cpu.cores.length}${stats.cpu.frequency ? ` at ${(stats.cpu.frequency / 1000).toFixed(2)} GHz` : ""}`], ["Load", stats.cpu.load.map(value => value.toFixed(2)).join("  ")]]} />
    <Detail title="Memory" rows={[["Available", formatBytes(stats.memory.available)], ["Cached", formatBytes(stats.memory.cached)],
      ["Swap", stats.memory.swapTotal ? `${formatBytes(stats.memory.swapUsed)} of ${formatBytes(stats.memory.swapTotal)}` : "None"],
      ...stats.gpus.flatMap((gpu): [string, ReactNode][] => gpu.memoryUsed === null ? [] : [[stats.gpus.length > 1 ? gpu.name : "GPU", gpu.memoryTotal === null ? `${formatBytes(gpu.memoryUsed)} shared` : `${formatBytes(gpu.memoryUsed)} of ${formatBytes(gpu.memoryTotal)}`]])]} />
    {networks.length ? <Detail title="Network" rows={networks.flatMap((network, index): [string, ReactNode][] => [
      [network.name, `${formatRate(network.rxRate)} in, ${formatRate(network.txRate)} out`], ...(index === 0 && network.address ? [["Address", network.address] as [string, ReactNode]] : [])])} /> : null}
    {stats.disks.length > 1 ? <Detail title="Disks" rows={stats.disks.map((disk): [string, ReactNode] => [diskName(disk), `${formatBytes(disk.used)} of ${formatBytes(disk.total)}`])} /> : null}
    {stats.temperatures.length ? <section className="dh-detail" aria-label="Temperatures"><h3>Temperatures</h3><ul className="dh-temps">
      {stats.temperatures.map(sensor => <li key={sensor.label} className={`dh-temp dh-temp-${temperatureTone(sensor.celsius, sensor.high)}`} title={sensor.high !== null ? `High mark ${Math.round(sensor.high)} °C` : undefined}>
        <span>{sensor.label}</span><strong>{Math.round(sensor.celsius)} °C</strong>
      </li>)}
    </ul></section> : null}
  </div>;
}

export function StatsError({ error, stale }: { error: string; stale: boolean }) {
  return stale
    ? <p className="dh-warnbar" role="status"><AlertTriangle size={13} strokeWidth={2} aria-hidden="true" />Last update failed, showing the previous sample. {error}</p>
    : <HubMessage icon={AlertTriangle} tone="danger" title="Live stats are unavailable" detail={error} />;
}

/** What a device is doing at a glance: its live values, the sessions it runs, then its details. */
export function OverviewTab({ device, feed, onAllSessions }: { device: Device; feed: LiveDeviceStats; onAllSessions(): void }) {
  return <div className="dh-page dh-overview">
    <QuickActions device={device} os={feed.latest?.os} />
    {feed.latest && !feed.paused ? <>
      {feed.error ? <StatsError error={feed.error} stale /> : null}
      <Vitals stats={feed.latest} history={feed.history} />
    </> : null}
    <section className="dh-sessions" aria-label="Running here"><DeviceSessions device={device} active title="Running here" limit={OVERVIEW_SESSIONS} onAll={onAllSessions} /></section>
    {feed.paused ? <LiveOff device={device} what="Live data" />
      : feed.latest ? <Details stats={feed.latest} />
      : feed.error ? <StatsError error={feed.error} stale={false} />
      : <HubLoading label="Reading the device" />}
  </div>;
}
