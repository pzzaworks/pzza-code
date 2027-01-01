import { useCallback, useEffect, useState } from "react";
import {
  Activity, Container, FolderOpen, FolderSync, HardDrive, LayoutDashboard, ListTree, Monitor, Plus, Settings as SettingsIcon, SquarePlus, } from "lucide-react";
import { TerminalIcon } from "../icons/TerminalIcon";
import { Dropdown } from "../ui/Dropdown";
import { IconButton } from "../ui/IconButton";
import { DeviceIcon } from "../ui/DeviceIcon";
import { ErrorBoundary } from "../ui/ErrorBoundary";
import { useStore } from "../state/store";
import { THIS_MAC, deviceHost, hasRemoteDevice, noticeDeviceFor, type Device } from "../devices";
import { useDeviceHub, type DeviceHubTab } from "../state/deviceHub";
import { liveStatsAllowed, useDeviceHubPrefs } from "../state/deviceHubPrefs";
import { prefetchDeviceStats, useDeviceStats } from "../state/deviceStats";
import type { DeviceDisk, DeviceStats } from "../deviceHubTypes";
import { registerAppControlMenu } from "../appControlRuntime";
import { Segmented } from "../ui/Segmented";
import { Meter } from "../ui/charts";
import { openNewSessionOn, openRemoteDesktopOn } from "../hub/hubActions";
import { busiestGpu } from "../hub/hubFormat";
import { notify } from "../state/notifications";
import { PortsMenu, useForwardedCount } from "./PortsMenu";
import { openSaved, useRdpConnection } from "./RdpMenu";
import { countLabel } from "./Notifications";
import type { SettingsSection } from "./SettingsHub";
import "./DevicesDropdown.css";

// The top bar's Devices menu. Its header switches between two views: the
// device cards (live meters fetched only while the menu is open and Settings >
// Devices > Live stats allows it, shortcuts into the Devices hub, Sync and
// Remote desktop) and the Port manager.

type View = "devices" | "ports";
const VIEW_OPTIONS: readonly { value: View; label: string }[] = [{ value: "devices", label: "Devices" }, { value: "ports", label: "Ports" }];

interface Props {
  /** True while Settings is open over the window; the port list stops polling then. */
  settingsOpen: boolean;
  syncing: boolean;
  onSync: () => void;
  onOpenSettings: (section: SettingsSection) => void;
  onAddDevice: () => void;
  /** Called after an action that leaves the menu, so a collapsed tool bar closes too. */
  onLeave: () => void;
}

export function DevicesDropdown({ settingsOpen, syncing, onSync, onOpenSettings, onAddDevice, onLeave }: Props) {
  const [open, setOpen] = useState(false);
  const [view, setView] = useState<View>("devices");
  const pageOpen = useDeviceHub((state) => state.open);
  const [portsLoading, setPortsLoading] = useState(false);
  const hasRemote = useStore((state) => hasRemoteDevice(state.devices));
  const rdpBusy = useRdpConnection((state) => state.busy);
  // Forwarding needs an enabled remote source, the same gate the port panel uses.
  const forwarded = useForwardedCount(hasRemote);

  const changeOpen = useCallback((value: boolean) => {
    setOpen(value);
    // The menu opens on the device cards again next time.
    if (!value) setView("devices");
  }, []);
  // App control's port_forwarding and remote_desktop menus live in this one.
  useEffect(() => registerAppControlMenu("port_forwarding", (value) => { if (value) setView("ports"); changeOpen(value); }), [changeOpen]);
  useEffect(() => registerAppControlMenu("remote_desktop", (value) => { if (value) setView("devices"); changeOpen(value); }), [changeOpen]);

  // The cards' meters open on real figures: their devices are fetched once at
  // start and again whenever the button is approached (skipped while fresh).
  const deviceCount = useStore((state) => state.activeDevices.length);
  useEffect(() => { warmDeviceMeters(); }, [deviceCount]);

  const forwardedLabel = forwarded ? `${forwarded} forwarded port${forwarded === 1 ? "" : "s"}` : null;
  const label = [syncing ? "Sync in progress" : null, forwardedLabel].filter(Boolean).join(", ");
  return <div className="toolbar-action-status">
    <Dropdown icon={HardDrive} title="Devices" controlId="devices" tourId="devices" width={420} align="end" panelClassName="devices-menu-panel"
      loading={rdpBusy || (view === "ports" && portsLoading)} controlledOpen={open} lit={pageOpen} onOpenChange={changeOpen} onWarm={warmDeviceMeters}
      badgeLabel={label ? `Devices: ${label}` : undefined}>
      {(close, isOpen) => {
        const leave = () => { close(); onLeave(); };
        return <div className="devices-menu">
          <div className="devices-menu-head">
            <span className="devices-menu-title" id="devices-menu-title">{view === "ports" ? "Port manager" : "Devices"}</span>
            <Segmented<View> ariaLabel="Devices menu view" size="sm" value={view} options={forwarded ? [VIEW_OPTIONS[0], { value: "ports", label: `Ports ${countLabel(forwarded)}` }] : VIEW_OPTIONS} onChange={setView} />
          </div>
          {view === "ports" ? <ErrorBoundary label="Port manager">
            <PortsMenu heading={false} active={isOpen && !settingsOpen} onLoadingChange={setPortsLoading} onOpenSettings={() => { leave(); onOpenSettings("ports"); }} />
          </ErrorBoundary> : <DevicesView open={isOpen} hasRemote={hasRemote} syncing={syncing} leave={leave}
            onSync={() => { leave(); onSync(); }} onOpenSettings={(section) => { leave(); onOpenSettings(section); }} onAddDevice={() => { leave(); onAddDevice(); }} />}
        </div>;
      }}
    </Dropdown>
    {syncing ? <span className="toolbar-sync-indicator" role="status" aria-label="Sync in progress" /> : null}
  </div>;
}

/** Prefetches the stats of every device whose card shows meters (the gate DeviceCard uses). */
function warmDeviceMeters() {
  const prefs = useDeviceHubPrefs.getState();
  if (!prefs.menuMeters) return;
  for (const device of useStore.getState().activeDevices) {
    if (liveStatsAllowed(prefs, device.id)) prefetchDeviceStats(deviceHost(device));
  }
}

function DevicesView({ open, hasRemote, syncing, leave, onSync, onOpenSettings, onAddDevice }: {
  open: boolean;
  hasRemote: boolean;
  syncing: boolean;
  leave: () => void;
  onSync: () => void;
  onOpenSettings: (section: SettingsSection) => void;
  onAddDevice: () => void;
}) {
  const devices = useStore((state) => state.activeDevices);
  const deviceRdp = useStore((state) => state.deviceRdp);
  const rdpServer = useRdpConnection((state) => state.serverId);
  const openHub = (deviceId?: string, tab?: DeviceHubTab) => { leave(); useDeviceHub.getState().openHub(deviceId, tab); };

  const newSession = async (device: Device) => {
    leave();
    try {
      await openNewSessionOn(device);
    } catch (error) {
      notify({ category: "app", title: "Could not start a session", body: error instanceof Error ? error.message : String(error), device: noticeDeviceFor(devices, deviceHost(device)) });
    }
  };
  const openDesktop = async (device: Device) => {
    leave();
    try {
      await openRemoteDesktopOn(device);
    } catch (error) {
      notify({ category: "app", title: "Could not open remote desktop", body: error instanceof Error ? error.message : String(error) });
    }
  };

  return <>
    <div className="devices-menu-cards">
      {devices.map((device) => <DeviceCard key={device.id} device={device} open={open}
        remoteDesktop={device.id !== THIS_MAC.id && (Boolean(deviceRdp[device.id]) || rdpServer === device.id)}
        onHub={(tab) => openHub(device.id, tab)} onNewSession={() => void newSession(device)} onDesktop={() => void openDesktop(device)} />)}
    </div>
    <div className="devices-menu-tools" role="group" aria-label="Device tools">
      <button type="button" className="devices-menu-tool" disabled={!hasRemote && !syncing} onClick={onSync}
        title={hasRemote || syncing ? "Sync projects across your devices" : "Add a remote device to sync projects"}>
        <FolderSync size={15} strokeWidth={1.9} aria-hidden="true" />
        <span>{syncing ? "Syncing" : "Sync projects"}</span>
      </button>
      {hasRemote ? <button type="button" className="devices-menu-tool" title="Open the saved remote desktop" onClick={() => { leave(); void openSaved(); }}>
        <Monitor size={15} strokeWidth={1.9} aria-hidden="true" />
        <span>Remote desktop</span>
      </button> : null}
    </div>
    <div className="devices-menu-footer">
      <button type="button" className="menu-item" onClick={() => openHub()}>
        <LayoutDashboard size={15} strokeWidth={1.9} aria-hidden="true" /> Open hub
      </button>
      <button type="button" className="menu-item" onClick={() => onOpenSettings("devices")}>
        <SettingsIcon size={15} strokeWidth={1.9} aria-hidden="true" /> Manage
      </button>
      <button type="button" className="menu-item" onClick={onAddDevice}>
        <Plus size={15} strokeWidth={1.9} aria-hidden="true" /> Add device
      </button>
    </div>
  </>;
}

/** The disk people think of as "the disk": the data volume on macOS, the root elsewhere, else the largest. */
function mainDisk(disks: readonly DeviceDisk[]): DeviceDisk | undefined {
  const usable = disks.filter((disk) => disk.total > 0);
  return usable.find((disk) => disk.mount === "/System/Volumes/Data") ?? usable.find((disk) => disk.mount === "/")
    ?? [...usable].sort((a, b) => b.total - a.total)[0];
}

interface MeterValue { label: string; title: string; percent: number | null; text: string; warn?: number; danger?: number }

function meters(stats: DeviceStats | null): MeterValue[] {
  const cpu = stats?.cpu.total ?? null;
  const gpu = busiestGpu(stats?.gpus ?? []);
  const memory = stats && stats.memory.total > 0 ? (stats.memory.used / stats.memory.total) * 100 : null;
  const disk = stats ? mainDisk(stats.disks) : undefined;
  const diskPercent = disk ? (disk.used / disk.total) * 100 : null;
  const hottest = stats?.temperatures.reduce<typeof stats.temperatures[number] | null>((top, sensor) => (!top || sensor.celsius > top.celsius ? sensor : top), null) ?? null;
  // A temperature fills toward the sensor's own high mark (90 °C without one), warning 10 °C before it.
  const limit = Math.max(hottest?.high ?? 90, 20);
  const tempPercent = hottest ? Math.min(100, (hottest.celsius / limit) * 100) : null;
  const percentText = (value: number | null) => (value === null ? "-" : `${Math.round(value)}%`);
  return [
    { label: "CPU", title: cpu === null ? "CPU: measuring" : `CPU: ${Math.round(cpu)}%`, percent: cpu, text: percentText(cpu) },
    ...(gpu ? [{ label: "GPU", title: gpu.usage === null ? gpu.name : `${gpu.name}: ${Math.round(gpu.usage)}%`, percent: gpu.usage, text: percentText(gpu.usage) }] : []),
    { label: "RAM", title: memory === null ? "Memory" : `Memory: ${Math.round(memory)}% used`, percent: memory, text: percentText(memory) },
    { label: "Disk", title: disk ? `Disk ${disk.label || disk.mount}: ${Math.round(diskPercent ?? 0)}% used` : "Disk", percent: diskPercent, text: percentText(diskPercent) },
    { label: "Temp", title: hottest ? `Hottest sensor: ${hottest.label}, ${Math.round(hottest.celsius)}°C` : "No temperature sensors", percent: tempPercent,
      text: hottest ? `${Math.round(hottest.celsius)}°` : "-", warn: ((limit - 10) / limit) * 100, danger: 100 },
  ];
}

type Status = { kind: "up" | "down" | "wait" | "paused"; label: string; title: string };

function DeviceCard({ device, open, remoteDesktop, onHub, onNewSession, onDesktop }: {
  device: Device;
  open: boolean;
  remoteDesktop: boolean;
  onHub: (tab: DeviceHubTab) => void;
  onNewSession: () => void;
  onDesktop: () => void;
}) {
  const liveStats = useDeviceHubPrefs((state) => state.liveStats);
  const menuMeters = useDeviceHubPrefs((state) => state.menuMeters);
  const docker = useDeviceHubPrefs((state) => state.docker);
  const paused = useDeviceHubPrefs((state) => state.pausedDevices.includes(device.id));
  const metersOn = liveStats && menuMeters && !paused;
  // Subscribed only while the menu is open; closing it stops the feed.
  const stats = useDeviceStats(device.id, deviceHost(device), open && metersOn);
  const status: Status | null = !liveStats || paused
    ? { kind: "paused", label: "Paused", title: liveStats ? "Live stats are paused for this device" : "Live stats are off" }
    : !menuMeters ? null
      : stats.error ? { kind: "down", label: "Unreachable", title: stats.error }
        : stats.latest ? { kind: "up", label: "Online", title: "Live stats are coming in" }
          : { kind: "wait", label: "Checking", title: "Waiting for the first sample" };
  const address = device.id === THIS_MAC.id ? "This Mac" : `${device.user ? `${device.user}@` : ""}${device.host}`;

  return <div className={`devices-card ${status?.kind === "down" ? "is-down" : ""}`}>
    <div className="devices-card-head">
      <span className="devices-card-icon"><DeviceIcon device={device} size={16} /></span>
      <span className="devices-card-name">
        <span className="devices-card-title">{device.name}</span>
        <span className="devices-card-sub">{address}</span>
      </span>
      {status ? <span className={`devices-status is-${status.kind}`} title={status.title}><i aria-hidden="true" />{status.label}</span> : null}
    </div>
    {metersOn ? <div className={`devices-meters ${stats.error ? "is-stale" : ""}`}>
      {meters(stats.latest).map((value) => <Meter key={value.label} value={value.percent} label={value.title} title={value.label} valueText={value.text} warn={value.warn} danger={value.danger} />)}
    </div> : null}
    <div className="devices-card-actions">
      <IconButton icon={TerminalIcon} size={14} title={`Sessions on ${device.name}`} onClick={() => onHub("sessions")} />
      <IconButton icon={Activity} size={14} title={`Monitor ${device.name}`} onClick={() => onHub("monitor")} />
      <IconButton icon={ListTree} size={14} title={`Processes on ${device.name}`} onClick={() => onHub("processes")} />
      {docker ? <IconButton icon={Container} size={14} title={`Docker on ${device.name}`} onClick={() => onHub("docker")} /> : null}
      <IconButton icon={FolderOpen} size={14} title={`Files on ${device.name}`} onClick={() => onHub("files")} />
      <span className="devices-card-spacer" />
      <IconButton icon={SquarePlus} size={14} title={`New session on ${device.name}`} onClick={onNewSession} />
      {remoteDesktop ? <IconButton icon={Monitor} size={14} title={`Remote desktop on ${device.name}`} onClick={onDesktop} /> : null}
    </div>
  </div>;
}
