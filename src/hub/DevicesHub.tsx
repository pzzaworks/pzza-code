import { memo, useEffect, useRef, type KeyboardEvent } from "react";
import { Pause, Server } from "lucide-react";
import { deviceHost, THIS_MAC, type Device } from "../devices";
import { lazySurface } from "../lazySurface";
import { DEVICE_HUB_TAB_LABELS, DEVICE_HUB_TABS, useDeviceHub, type DeviceHubTab } from "../state/deviceHub";
import { useDeviceHubPrefs } from "../state/deviceHubPrefs";
import { useDeviceStats, type LiveDeviceStats } from "../state/deviceStats";
import { useStore } from "../state/store";
import { Meter } from "../ui/charts";
import { PageField } from "../ui/AsciiBackdrop";
import { DeviceIcon } from "../ui/DeviceIcon";
import { HubModal } from "../ui/HubModal";
import { Switch } from "../ui/Switch";
import { useScrollEdges } from "../ui/useScrollEdges";
import { DockerTab } from "./DockerTab";
import { HubLoading } from "./HubStates";
import { formatDuration, formatInterval, formatPercent, memoryPercent, OS_LABEL } from "./hubFormat";
import { MonitorTab } from "./MonitorTab";
import { OverviewTab } from "./OverviewTab";
import { ProcessesTab } from "./ProcessesTab";
import { SessionsTab } from "./SessionsTab";
import "./DevicesHub.css";

// The Devices hub: every enabled device in a rail, and one device's live
// Overview, Sessions, Monitor, Processes, Docker and Files on the right. Live data is
// fetched only while the hub is open and the window visible, only for devices
// whose live stats are on: the rail at a relaxed pace, the open Overview or
// Monitor at the preferred interval (one shared feed per device).

// The Files tab is built separately and loads with its first use.
const FilesTab = lazySurface(() => import("./FilesTab").then((module) => module.FilesTab), <HubLoading label="Opening files" />, { label: "Files" });

/** The rail's pace: never faster than this, so a long device list stays light. */
const RAIL_INTERVAL = 5000;

type Status = "ok" | "warn" | "down" | "wait" | "paused";
function statusOf(feed: LiveDeviceStats): { status: Status; text: string } {
  if (feed.paused) return { status: "paused", text: "Live stats off" };
  if (feed.error && !feed.latest) return { status: "down", text: "Unreachable" };
  if (feed.error) return { status: "warn", text: "Last update failed" };
  if (!feed.latest) return { status: "wait", text: "Connecting" };
  return { status: "ok", text: "Online" };
}

const RailItem = memo(function RailItem({ device, selected, onSelect }: { device: Device; selected: boolean; onSelect: (id: string) => void }) {
  const preferred = useDeviceHubPrefs(prefs => prefs.interval);
  const feed = useDeviceStats(device.id, deviceHost(device), true, Math.max(preferred, RAIL_INTERVAL));
  const { status, text } = statusOf(feed);
  const latest = feed.latest;
  const memory = latest ? memoryPercent(latest) : null;
  return <button type="button" role="option" aria-selected={selected} tabIndex={selected ? 0 : -1} data-device={device.id}
    className={`dh-rail-item ${selected ? "is-selected" : ""}`} onClick={() => onSelect(device.id)}>
    <span className="dh-rail-icon"><DeviceIcon device={device} size={19} /></span>
    <span className="dh-rail-body">
      <span className="dh-rail-name">
        <span className="dh-rail-label" title={device.name}>{device.name}</span>
        {status === "paused"
          ? <Pause size={11} strokeWidth={2.4} className="dh-rail-paused" aria-label={text} />
          : <span className={`dh-dot dh-dot-${status}`} role="img" aria-label={text} title={text} />}
      </span>
      {latest && !feed.paused ? <span className="dh-rail-meters">
        <span className="dh-rail-meter"><span>CPU</span><Meter compact value={latest.cpu.total} label={`${device.name} CPU`} /><span className="dh-rail-num">{formatPercent(latest.cpu.total)}</span></span>
        <span className="dh-rail-meter"><span>RAM</span><Meter compact value={memory} label={`${device.name} memory`} warn={80} danger={92} /><span className="dh-rail-num">{formatPercent(memory)}</span></span>
      </span> : <span className="dh-rail-sub">{text}</span>}
    </span>
  </button>;
});

function Rail({ devices, selectedId, onSelect }: { devices: readonly Device[]; selectedId: string; onSelect: (id: string) => void }) {
  const list = useRef<HTMLDivElement>(null);
  const onKey = (event: KeyboardEvent<HTMLDivElement>) => {
    const index = devices.findIndex(device => device.id === selectedId);
    // Left and right too: a narrow window lists the devices side by side.
    const next = event.key === "ArrowDown" || event.key === "ArrowRight" ? index + 1 : event.key === "ArrowUp" || event.key === "ArrowLeft" ? index - 1 : event.key === "Home" ? 0 : event.key === "End" ? devices.length - 1 : null;
    if (next === null || !devices.length) return;
    event.preventDefault();
    const target = devices[(next + devices.length) % devices.length];
    onSelect(target.id);
    requestAnimationFrame(() => list.current?.querySelector<HTMLElement>(`[data-device="${CSS.escape(target.id)}"]`)?.focus());
  };
  return <div className="dh-rail" ref={list} role="listbox" aria-label="Devices" onKeyDown={onKey}>
    {devices.map(device => <RailItem key={device.id} device={device} selected={device.id === selectedId} onSelect={onSelect} />)}
  </div>;
}

function Header({ device, feed }: { device: Device; feed: LiveDeviceStats }) {
  const global = useDeviceHubPrefs(prefs => !prefs.liveStats);
  const interval = useDeviceHubPrefs(prefs => prefs.interval);
  const latest = feed.latest;
  const facts = latest
    ? [OS_LABEL[latest.os], latest.hostname, `up ${formatDuration(latest.uptime)}`]
    : [device.id === THIS_MAC.id ? "This device" : deviceHost(device)];
  return <div className="dh-head">
    <span className="dh-head-icon"><DeviceIcon device={device} size={38} /></span>
    <div className="dh-head-copy">
      <h2 title={device.name}>{device.name}</h2>
      <p>{facts.map((fact, index) => <span key={index}>{fact}</span>)}</p>
    </div>
    <div className="dh-head-live">
      {global
        ? <>
          <span className="dh-dim">Live stats are off</span>
          <button type="button" className="btn btn-sm" onClick={() => useDeviceHubPrefs.getState().update({ liveStats: true })}>Turn on</button>
        </>
        : <>
          <span className="dh-head-live-copy">
            <span>{feed.paused ? "Paused" : "Live"}</span>
            <small>{feed.paused ? "Nothing is fetched" : `Every ${formatInterval(interval)} while open`}</small>
          </span>
          <Switch on={!feed.paused} title={feed.paused ? `Turn on live stats for ${device.name}` : `Pause live stats for ${device.name}`}
            onToggle={() => useDeviceHubPrefs.getState().setDevicePaused(device.id, !feed.paused)} />
        </>}
    </div>
  </div>;
}

function Tabs({ tab, onChange }: { tab: DeviceHubTab; onChange: (tab: DeviceHubTab) => void }) {
  const list = useRef<HTMLDivElement>(null);
  useScrollEdges(list);
  useEffect(() => { list.current?.querySelector(`#dh-tab-${tab}`)?.scrollIntoView({ block: "nearest", inline: "nearest" }); }, [tab]);
  const onKey = (event: KeyboardEvent<HTMLDivElement>) => {
    const index = DEVICE_HUB_TABS.indexOf(tab);
    const last = DEVICE_HUB_TABS.length - 1;
    const next = event.key === "ArrowRight" ? (index + 1) % DEVICE_HUB_TABS.length
      : event.key === "ArrowLeft" ? (index - 1 + DEVICE_HUB_TABS.length) % DEVICE_HUB_TABS.length
      : event.key === "Home" ? 0 : event.key === "End" ? last : null;
    if (next === null) return;
    event.preventDefault();
    const target = DEVICE_HUB_TABS[next];
    onChange(target);
    list.current?.querySelector<HTMLElement>(`#dh-tab-${target}`)?.focus();
  };
  return <div className="dh-tabs" role="tablist" aria-label="Device views" ref={list} onKeyDown={onKey}>
    {DEVICE_HUB_TABS.map(id => <button key={id} type="button" role="tab" id={`dh-tab-${id}`} aria-controls="dh-tabpanel" aria-selected={id === tab}
      tabIndex={id === tab ? 0 : -1} className={`dh-tab ${id === tab ? "is-active" : ""}`} onClick={() => onChange(id)}>
      {DEVICE_HUB_TAB_LABELS[id]}
    </button>)}
  </div>;
}

function TabContent({ tab, device, feed }: { tab: DeviceHubTab; device: Device; feed: LiveDeviceStats }) {
  switch (tab) {
    case "overview": return <OverviewTab device={device} feed={feed} onAllSessions={() => useDeviceHub.getState().setTab("sessions")} />;
    case "sessions": return <SessionsTab device={device} />;
    case "monitor": return <MonitorTab device={device} feed={feed} />;
    case "processes": return <ProcessesTab device={device} />;
    case "docker": return <DockerTab device={device} />;
    case "files": return <FilesTab device={device} />;
  }
}

export function DevicesHub() {
  const deviceId = useDeviceHub(hub => hub.deviceId);
  const tab = useDeviceHub(hub => hub.tab);
  const devices = useStore(state => state.activeDevices);
  // A device that was disabled or removed meanwhile falls back to the first one.
  const device = devices.find(item => item.id === deviceId) ?? devices[0] ?? THIS_MAC;
  const host = deviceHost(device);
  // The Overview and Monitor poll at the preferred pace; other tabs only read what the rail keeps fresh.
  const feed = useDeviceStats(device.id, host, tab === "overview" || tab === "monitor");
  const { closeHub, setDevice, setTab } = useDeviceHub.getState();

  return <HubModal onClose={closeHub} title="Devices" icon={Server} className="dh-modal">
    <div className="dh">
      <Rail devices={devices} selectedId={device.id} onSelect={setDevice} />
      <div className="dh-main">
        <PageField theme="graphite" seed={61} quiet />
        <Header device={device} feed={feed} />
        <Tabs tab={tab} onChange={setTab} />
        <div className="dh-panel" role="tabpanel" id="dh-tabpanel" aria-labelledby={`dh-tab-${tab}`} key={`${device.id}:${tab}`}>
          <TabContent tab={tab} device={device} feed={feed} />
        </div>
      </div>
    </div>
  </HubModal>;
}
