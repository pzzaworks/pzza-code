import { useMemo, useState } from "react";
import { AlertTriangle, CircuitBoard, Cpu, EthernetPort, HardDrive, MemoryStick, Monitor as MonitorIcon, Network, Settings as SettingsIcon, Thermometer, Timer } from "lucide-react";
import { TerminalIcon } from "../icons/TerminalIcon";
import type { ReactNode } from "react";
import type { DeviceGpu, DeviceStats } from "../deviceHubTypes";
import type { Device } from "../devices";
import { STATS_HISTORY, type LiveDeviceStats } from "../state/deviceStats";
import { AsyncButton } from "../ui/AsyncButton";
import { Meter, RingGauge, Sparkline } from "../ui/charts";
import { openDeviceSettings, openPortManager, openRemoteDesktopOn, openNewSessionOn, remoteDesktopAvailable } from "./hubActions";
import { HubLoading, HubMessage, LiveOff } from "./HubStates";
import { diskName, diskPercent, formatBytes, formatDuration, formatPercent, formatRate, gpuMemoryPercent, mainInterfaces, memoryPercent, swapPercent, temperatureTone } from "./hubFormat";

// The glanceable page: one card per resource with its current value and a
// short trend, and the quick actions for the device.

export function Card({ icon: Icon, title, meta, className = "", children }: { icon: typeof Cpu; title: string; meta?: ReactNode; className?: string; children: ReactNode }) {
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

/** What a GPU without memory of its own reports instead. */
function gpuFacts(gpu: DeviceGpu): [string, ReactNode][] {
  return [
    ...(gpu.memoryUsed !== null && gpu.memoryTotal === null ? [["Shared memory", formatBytes(gpu.memoryUsed)] as [string, ReactNode]] : []),
    ...(gpu.cores ? [["Cores", gpu.cores] as [string, ReactNode]] : []),
  ];
}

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

function Cards({ stats, history }: { stats: DeviceStats; history: readonly DeviceStats[] }) {
  const memory = memoryPercent(stats);
  const swap = swapPercent(stats);
  const networks = useMemo(() => mainInterfaces(stats.network, 3), [stats.network]);
  const main = networks[0];
  const series = useMemo(() => ({
    cpu: history.map(sample => sample.cpu.total),
    gpus: stats.gpus.map((_, index) => history.map(sample => sample.gpus[index]?.usage ?? null)),
    memory: history.map(memoryPercent),
    rx: main ? history.map(sample => sample.network.find(item => item.name === main.name)?.rxRate ?? null) : [],
    tx: main ? history.map(sample => sample.network.find(item => item.name === main.name)?.txRate ?? null) : [],
  }), [history, main, stats.gpus]);
  const load = stats.cpu.load.map(value => value.toFixed(2)).join("  ");

  return <div className="dh-cards">
    <Card icon={Cpu} title="CPU" meta={<span title={stats.cpu.model}>{stats.cpu.model}</span>}>
      <div className="dh-gauge-row">
        <RingGauge value={stats.cpu.total} label="CPU usage" />
        <div className="dh-gauge-side">
          <Sparkline values={series.cpu} capacity={STATS_HISTORY} max={100} height={42} label="CPU usage history" format={percentText} />
          <Facts rows={[["Load", load], ["Cores", `${stats.cpu.cores.length}${stats.cpu.frequency ? ` at ${(stats.cpu.frequency / 1000).toFixed(2)} GHz` : ""}`]]} />
        </div>
      </div>
    </Card>

    {stats.gpus.length ? <Card icon={CircuitBoard} title="GPU" meta={stats.gpus.length === 1 ? <span title={stats.gpus[0].name}>{stats.gpus[0].name}</span> : stats.gpus.length}>
      {stats.gpus.map((gpu, index) => <div key={index} className="dh-gpu">
        {stats.gpus.length > 1 ? <div className="dh-io-name"><strong>{gpu.name}</strong></div> : null}
        <div className="dh-gauge-row">
          <RingGauge value={gpu.usage} label={`${gpu.name} usage`} />
          <div className="dh-gauge-side">
            <Sparkline values={series.gpus[index]} capacity={STATS_HISTORY} max={100} height={42} label={`${gpu.name} usage history`} format={percentText} />
            {gpuFacts(gpu).length ? <Facts rows={gpuFacts(gpu)} /> : null}
          </div>
        </div>
        <GpuMemory gpu={gpu} />
      </div>)}
    </Card> : null}

    <Card icon={MemoryStick} title="Memory" meta={formatBytes(stats.memory.total)}>
      <div className="dh-gauge-row">
        <RingGauge value={memory} label="Memory used" warn={80} danger={92} />
        <div className="dh-gauge-side">
          <Sparkline values={series.memory} capacity={STATS_HISTORY} max={100} height={42} label="Memory usage history" format={percentText} />
          <Facts rows={[["Used", formatBytes(stats.memory.used)], ["Available", formatBytes(stats.memory.available)], ["Cached", formatBytes(stats.memory.cached)]]} />
        </div>
      </div>
      {stats.memory.swapTotal ? <Meter value={swap} label="Swap used" title="Swap" valueText={`${formatBytes(stats.memory.swapUsed)} of ${formatBytes(stats.memory.swapTotal)}`} warn={50} danger={80} /> : <p className="dh-note">No swap</p>}
    </Card>

    <Card icon={HardDrive} title="Disks" meta={stats.disks.length ? `${stats.disks.length}` : undefined} className="dh-card-wide">
      {stats.disks.length ? <ul className="dh-disks">
        {stats.disks.map(disk => <li key={disk.mount}>
          <Meter value={diskPercent(disk)} label={`${diskName(disk)} used`} warn={85} danger={95}
            title={<><strong>{diskName(disk)}</strong>{disk.label ? <span className="dh-dim"> {disk.mount}</span> : null}</>}
            valueText={`${formatBytes(disk.used)} of ${formatBytes(disk.total)}`} />
          <p className="dh-disk-sub">
            <span title={disk.device}>{disk.fsType}</span>
            <span>Read {formatRate(disk.readRate)}</span>
            <span>Write {formatRate(disk.writeRate)}</span>
          </p>
        </li>)}
      </ul> : <p className="dh-note">No disks reported</p>}
    </Card>

    <Card icon={Network} title="Network" meta={main ? <span title={main.address || undefined}>{main.name}{main.address ? ` · ${main.address}` : ""}</span> : undefined}>
      {main ? <>
        <div className="dh-flow">
          <div className="dh-flow-row"><span className="dh-flow-label">In</span><Sparkline values={series.rx} capacity={STATS_HISTORY} floor={1024} height={30} label={`${main.name} received`} format={rateText} /><span className="dh-flow-value">{formatRate(main.rxRate)}</span></div>
          <div className="dh-flow-row"><span className="dh-flow-label">Out</span><Sparkline values={series.tx} capacity={STATS_HISTORY} floor={1024} height={30} tone="secondary" label={`${main.name} sent`} format={rateText} /><span className="dh-flow-value">{formatRate(main.txRate)}</span></div>
        </div>
        <Facts rows={[["Received", formatBytes(main.rxTotal)], ["Sent", formatBytes(main.txTotal)], ...networks.slice(1).map((network): [string, ReactNode] => [network.name, `${formatRate(network.rxRate)} in, ${formatRate(network.txRate)} out`])]} />
      </> : <p className="dh-note">No active network interface</p>}
    </Card>

    <Card icon={Thermometer} title="Temperatures">
      {stats.temperatures.length ? <ul className="dh-temps">
        {stats.temperatures.map(sensor => <li key={sensor.label} className={`dh-temp dh-temp-${temperatureTone(sensor.celsius, sensor.high)}`} title={sensor.high !== null ? `High mark ${Math.round(sensor.high)} °C` : undefined}>
          <span>{sensor.label}</span><strong>{Math.round(sensor.celsius)} °C</strong>
        </li>)}
      </ul> : <p className="dh-note">No sensors reported</p>}
    </Card>

    <Card icon={Timer} title="System">
      <Facts rows={[["Uptime", formatDuration(stats.uptime)], ["Processes", stats.processCount.toLocaleString()], ["Hostname", stats.hostname]]} />
    </Card>
  </div>;
}

export function StatsError({ error, stale }: { error: string; stale: boolean }) {
  return stale
    ? <p className="dh-warnbar" role="status"><AlertTriangle size={13} strokeWidth={2} aria-hidden="true" />Last update failed, showing the previous sample. {error}</p>
    : <HubMessage icon={AlertTriangle} tone="danger" title="Live stats are unavailable" detail={error} />;
}

export function OverviewTab({ device, feed }: { device: Device; feed: LiveDeviceStats }) {
  return <div className="dh-page">
    <QuickActions device={device} os={feed.latest?.os} />
    {feed.paused ? <LiveOff device={device} what="Live data" />
      : feed.latest ? <>
        {feed.error ? <StatsError error={feed.error} stale /> : null}
        <Cards stats={feed.latest} history={feed.history} />
      </>
      : feed.error ? <StatsError error={feed.error} stale={false} />
      : <HubLoading label="Reading the device" />}
  </div>;
}
