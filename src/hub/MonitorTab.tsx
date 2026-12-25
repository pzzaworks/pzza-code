import { useMemo } from "react";
import { CircuitBoard, Cpu, HardDrive, MemoryStick, Network, Thermometer } from "lucide-react";
import type { DeviceStats } from "../deviceHubTypes";
import type { Device } from "../devices";
import { STATS_HISTORY, type LiveDeviceStats } from "../state/deviceStats";
import { CoreGrid, Meter, Sparkline } from "../ui/charts";
import { HubLoading, LiveOff } from "./HubStates";
import { diskName, formatBytes, formatPercent, formatRate, mainInterfaces, memoryPercent, swapPercent, temperatureTone } from "./hubFormat";
import { Card, GpuMemory, percentText, rateText, StatsError } from "./OverviewTab";

// A btop-style live view in the app's own look: history for every resource,
// every core, every disk and interface. It shares the device's feed with the
// Overview, so switching tabs never starts a second poll.

const celsiusText = (value: number) => `${Math.round(value)} °C`;

function Series({ label, value, children }: { label: string; value: string; children: React.ReactNode }) {
  return <div className="dh-series">
    <div className="dh-series-head"><span>{label}</span><strong>{value}</strong></div>
    {children}
  </div>;
}

function Monitor({ stats, history }: { stats: DeviceStats; history: readonly DeviceStats[] }) {
  const interfaces = useMemo(() => mainInterfaces(stats.network), [stats.network]);
  const series = useMemo(() => {
    const byDisk = new Map(stats.disks.map(disk => [disk.mount, {
      read: history.map(sample => sample.disks.find(item => item.mount === disk.mount)?.readRate ?? null),
      write: history.map(sample => sample.disks.find(item => item.mount === disk.mount)?.writeRate ?? null),
    }]));
    const byInterface = new Map(interfaces.map(network => [network.name, {
      rx: history.map(sample => sample.network.find(item => item.name === network.name)?.rxRate ?? null),
      tx: history.map(sample => sample.network.find(item => item.name === network.name)?.txRate ?? null),
    }]));
    const bySensor = new Map(stats.temperatures.map(sensor => [sensor.label,
      history.map(sample => sample.temperatures.find(item => item.label === sensor.label)?.celsius ?? null)]));
    return {
      cpu: history.map(sample => sample.cpu.total),
      gpus: stats.gpus.map((_, index) => history.map(sample => sample.gpus[index]?.usage ?? null)),
      memory: history.map(memoryPercent),
      swap: history.map(swapPercent),
      byDisk, byInterface, bySensor,
    };
  }, [history, stats.disks, stats.gpus, stats.temperatures, interfaces]);
  const memory = memoryPercent(stats);

  return <div className="dh-monitor">
    <Card icon={Cpu} title="CPU" meta={`Load ${stats.cpu.load.map(value => value.toFixed(2)).join("  ")}`} className="dh-card-wide">
      <Series label="All cores" value={formatPercent(stats.cpu.total)}>
        <Sparkline values={series.cpu} capacity={STATS_HISTORY} max={100} height={96} label="CPU usage history" format={percentText} />
      </Series>
      <CoreGrid cores={stats.cpu.cores} />
    </Card>

    {stats.gpus.length ? <Card icon={CircuitBoard} title="GPU" className="dh-card-wide">
      {stats.gpus.map((gpu, index) => <div key={index} className="dh-gpu">
        <Series label={gpu.name} value={formatPercent(gpu.usage)}>
          <Sparkline values={series.gpus[index]} capacity={STATS_HISTORY} max={100} height={72} label={`${gpu.name} usage history`} format={percentText} />
        </Series>
        <GpuMemory gpu={gpu} />
      </div>)}
    </Card> : null}

    <Card icon={MemoryStick} title="Memory" meta={`${formatBytes(stats.memory.used)} of ${formatBytes(stats.memory.total)}`}>
      <Series label="Used" value={formatPercent(memory)}>
        <Sparkline values={series.memory} capacity={STATS_HISTORY} max={100} height={72} label="Memory usage history" format={percentText} />
      </Series>
      <Meter value={stats.memory.total ? (stats.memory.cached / stats.memory.total) * 100 : null} label="Cached memory" title="Cached" valueText={formatBytes(stats.memory.cached)} warn={101} danger={101} />
      {stats.memory.swapTotal ? <Series label="Swap" value={`${formatBytes(stats.memory.swapUsed)} of ${formatBytes(stats.memory.swapTotal)}`}>
        <Sparkline values={series.swap} capacity={STATS_HISTORY} max={100} height={36} tone="secondary" label="Swap usage history" format={percentText} />
      </Series> : null}
    </Card>

    <Card icon={Network} title="Network">
      {interfaces.length ? interfaces.map(network => {
        const flow = series.byInterface.get(network.name);
        return <div key={network.name} className="dh-io">
          <div className="dh-io-name"><strong>{network.name}</strong>{network.address ? <span className="dh-dim">{network.address}</span> : null}</div>
          <Series label="In" value={formatRate(network.rxRate)}><Sparkline values={flow?.rx ?? []} capacity={STATS_HISTORY} floor={1024} height={32} label={`${network.name} received`} format={rateText} /></Series>
          <Series label="Out" value={formatRate(network.txRate)}><Sparkline values={flow?.tx ?? []} capacity={STATS_HISTORY} floor={1024} height={32} tone="secondary" label={`${network.name} sent`} format={rateText} /></Series>
        </div>;
      }) : <p className="dh-note">No active network interface</p>}
    </Card>

    <Card icon={HardDrive} title="Disk activity" className="dh-card-wide">
      {stats.disks.length ? <div className="dh-io-grid">
        {stats.disks.map(disk => {
          const io = series.byDisk.get(disk.mount);
          return <div key={disk.mount} className="dh-io">
            <div className="dh-io-name"><strong>{diskName(disk)}</strong><span className="dh-dim">{disk.mount}</span></div>
            <Series label="Read" value={formatRate(disk.readRate)}><Sparkline values={io?.read ?? []} capacity={STATS_HISTORY} floor={4096} height={32} label={`${diskName(disk)} reads`} format={rateText} /></Series>
            <Series label="Write" value={formatRate(disk.writeRate)}><Sparkline values={io?.write ?? []} capacity={STATS_HISTORY} floor={4096} height={32} tone="secondary" label={`${diskName(disk)} writes`} format={rateText} /></Series>
          </div>;
        })}
      </div> : <p className="dh-note">No disks reported</p>}
    </Card>

    {stats.temperatures.length ? <Card icon={Thermometer} title="Temperatures" className="dh-card-wide">
      <div className="dh-io-grid">
        {stats.temperatures.map(sensor => {
          const tone = temperatureTone(sensor.celsius, sensor.high);
          return <Series key={sensor.label} label={sensor.label} value={celsiusText(sensor.celsius)}>
            <Sparkline values={series.bySensor.get(sensor.label) ?? []} capacity={STATS_HISTORY} min={20} max={Math.max(100, sensor.high ?? 0)} height={28}
              tone={tone === "ok" ? "accent" : tone} label={`${sensor.label} temperature history`} format={celsiusText} />
          </Series>;
        })}
      </div>
    </Card> : null}
  </div>;
}

export function MonitorTab({ device, feed }: { device: Device; feed: LiveDeviceStats }) {
  return <div className="dh-page">
    {feed.paused ? <LiveOff device={device} what="The live monitor" />
      : feed.latest ? <>
        {feed.error ? <StatsError error={feed.error} stale /> : null}
        <Monitor stats={feed.latest} history={feed.history} />
      </>
      : feed.error ? <StatsError error={feed.error} stale={false} />
      : <HubLoading label="Reading the device" />}
  </div>;
}
