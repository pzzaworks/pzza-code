import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  Activity, Download, EthernetPort, ExternalLink, FolderSync, HeartPulse, Info, KeyRound, LayoutDashboard, Monitor, Network, Pencil, Plus, RefreshCw, Search, ServerCog, Settings as SettingsIcon, SquarePlus, Trash2,
} from "lucide-react";
import { TerminalIcon } from "../../icons/TerminalIcon";
import { useStore } from "../../state/store";
import { THIS_MAC, DEVICE_NAME_MAX, deviceHost, noticeDeviceFor, type Device } from "../../devices";
import { updateDevice, useDeviceUpdates } from "../../deviceUpdates";
import { useDeviceHub } from "../../state/deviceHub";
import { liveStatsAllowed, useDeviceHubPrefs } from "../../state/deviceHubPrefs";
import { STATS_HISTORY, useDeviceStats, type LiveDeviceStats } from "../../state/deviceStats";
import type { DeviceDisk } from "../../deviceHubTypes";
import { DEVICE_OS_LABELS, DeviceIcon, useDeviceOs } from "../../ui/DeviceIcon";
import { Meter, Sparkline } from "../../ui/charts";
import { Switch } from "../../ui/Switch";
import { IconButton } from "../../ui/IconButton";
import { AsyncButton } from "../../ui/AsyncButton";
import { confirmAction } from "../../ui/ConfirmDialog";
import { notify } from "../../state/notifications";
import { applyDeviceAddress, fetchDeviceAddress, fetchSshHosts, locateDevice, type DeviceAddress, type DeviceLocation, type SshHost } from "../../serverApi";
import { openUrl } from "../../forward";
import { HAS_TAURI } from "../../tauriEnv";
import { SetupHealth } from "../../tour/SetupSteps";
import { openNewSessionOn, openPortManager, openRemoteDesktopOn } from "../../hub/hubActions";
import { busiestGpu } from "../../hub/hubFormat";
import { configureForwarding } from "../../appControlDevice";
import { forwardingSourceId, useForwardConfig, useForwardedPorts, useForwardingStatus } from "../../state/forwarding";
import { RemoteDesktopRequirements, configureRemoteDesktop, useDesktopOpen, useRdpConnection } from "../RdpMenu";
import { openDeviceAccessSetup, updateProjectSyncPreferences, useProjectSyncPreferences, useProjectSyncView } from "../../state/projectSync";
import { deviceAccessNotice } from "../../projectSettings";
import type { DeviceFocus } from "../settingsSections";
import { useDeviceInfo, formatBytes, formatUptime, type DeviceInfoState } from "./useDeviceInfo";
import { DeviceSessions } from "./DeviceSessions";
import "./DevicesSettings.css";

// Settings > Devices: a card per device on All devices, and one page per
// device with everything about it in clear sections. Live data is fetched
// only while the page shows it and Live stats allows it.

type StatusKind = "up" | "down" | "wait" | "paused" | "off";
interface Status { kind: StatusKind; label: string; title: string }

const isLocal = (device: Device) => device.id === THIS_MAC.id;
const addressOf = (device: Device) => (isLocal(device) ? "Local" : `${device.user ? `${device.user}@` : ""}${device.host}`);
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** The disk people mean by "the disk": the data volume on macOS, the root elsewhere, else the largest. */
function mainDisk(disks: readonly DeviceDisk[]): DeviceDisk | undefined {
  const usable = disks.filter((disk) => disk.total > 0);
  return usable.find((disk) => disk.mount === "/System/Volumes/Data") ?? usable.find((disk) => disk.mount === "/")
    ?? [...usable].sort((a, b) => b.total - a.total)[0];
}

function useLiveStats(device: Device, active: boolean): { allowed: boolean; stats: LiveDeviceStats } {
  const allowed = useDeviceHubPrefs((prefs) => liveStatsAllowed(prefs, device.id)) && !device.disabled;
  const stats = useDeviceStats(device.id, deviceHost(device), active && allowed);
  return { allowed, stats };
}

function liveStatus(device: Device, allowed: boolean, stats: LiveDeviceStats): Status {
  if (device.disabled) return { kind: "off", label: "Off", title: "This device is turned off in PzzaCode" };
  if (!allowed) return { kind: "paused", label: "Live stats off", title: "Live stats are off for this device" };
  if (stats.error) return { kind: "down", label: "Unreachable", title: stats.error };
  if (stats.latest) return { kind: "up", label: "Online", title: "Live stats are coming in" };
  return { kind: "wait", label: "Checking", title: "Waiting for the first answer" };
}

function StatusPill({ status }: { status: Status }) {
  return <span className={`dv-status is-${status.kind}`} title={status.title}><i aria-hidden="true" />{status.label}</span>;
}

function Card({ id, title, icon, actions, children, className = "" }: { id?: string; title: string; icon?: ReactNode; actions?: ReactNode; children: ReactNode; className?: string }) {
  return <section id={id} className={`dv-card ${className}`} aria-label={title}>
    <header className="dv-card-head">
      <h3>{icon}{title}</h3>
      {actions ? <div className="dv-card-actions">{actions}</div> : null}
    </header>
    {children}
  </section>;
}

function Row({ label, hint, children }: { label: ReactNode; hint?: ReactNode; children: ReactNode }) {
  return <div className="dv-row">
    <div className="dv-row-copy"><span>{label}</span>{hint ? <small>{hint}</small> : null}</div>
    <div className="dv-row-control">{children}</div>
  </div>;
}

function percentOf(used: number, total: number): number | null {
  return total > 0 ? (used / total) * 100 : null;
}

function MiniMeters({ stats }: { stats: LiveDeviceStats }) {
  const latest = stats.latest;
  const disk = latest ? mainDisk(latest.disks) : undefined;
  const cpu = latest?.cpu.total ?? null;
  const gpu = busiestGpu(latest?.gpus ?? []);
  const memory = latest ? percentOf(latest.memory.used, latest.memory.total) : null;
  const diskPercent = disk ? percentOf(disk.used, disk.total) : null;
  const text = (value: number | null) => (value === null ? "-" : `${Math.round(value)}%`);
  return <div className={`dv-meters ${gpu ? "has-gpu" : ""} ${stats.error ? "is-stale" : ""}`}>
    <Meter value={cpu} label="CPU" valueText={text(cpu)} />
    {gpu ? <Meter value={gpu.usage} label={gpu.name} title="GPU" valueText={text(gpu.usage)} /> : null}
    <Meter value={memory} label="Memory" title="RAM" valueText={text(memory)} />
    <Meter value={diskPercent} label={disk ? `Disk ${disk.label || disk.mount}` : "Disk"} title="Disk" valueText={text(diskPercent)} />
  </div>;
}

// ---------- All devices ----------

export function AllDevicesSettings({ active, onOpenDevice }: { active: boolean; onOpenDevice: (deviceId: string) => void }) {
  const devices = useStore((state) => state.devices);
  return <div className="settings-page dv-page">
    <header className="dv-page-head">
      <div>
        <h2>All devices</h2>
        <p>Every machine PzzaCode runs sessions on. Open one for its details and tools.</p>
      </div>
    </header>
    <div className="dv-grid">
      {devices.map((device) => <DeviceTile key={device.id} device={device} active={active} onOpen={() => onOpenDevice(device.id)} />)}
      <AddDeviceTile />
    </div>
  </div>;
}

function DeviceTile({ device, active, onOpen }: { device: Device; active: boolean; onOpen: () => void }) {
  const setDeviceDisabled = useStore((state) => state.setDeviceDisabled);
  const os = useDeviceOs(device);
  const { allowed, stats } = useLiveStats(device, active);
  const status = liveStatus(device, allowed, stats);
  return <article className={`dv-tile ${device.disabled ? "is-disabled" : ""}`}>
    <div className="dv-tile-head">
      <span className="dv-tile-icon"><DeviceIcon device={device} size={18} /></span>
      <button type="button" className="dv-tile-name" onClick={onOpen} title={`Open ${device.name}`}>
        <strong>{device.name}</strong>
        <span>{addressOf(device)}{os !== "unknown" ? ` · ${DEVICE_OS_LABELS[os]}` : ""}</span>
      </button>
      {!isLocal(device) ? <Switch on={!device.disabled} small title={device.disabled ? `Turn on ${device.name}` : `Turn off ${device.name}`} onToggle={() => setDeviceDisabled(device.id, !device.disabled)} /> : null}
    </div>
    <StatusPill status={status} />
    {allowed ? <MiniMeters stats={stats} /> : null}
    <div className="dv-tile-actions">
      <button type="button" className="btn btn-sm" onClick={onOpen}><SettingsIcon size={13} aria-hidden="true" />Settings</button>
      {!device.disabled ? <button type="button" className="btn btn-sm" onClick={() => useDeviceHub.getState().openHub(device.id)}><LayoutDashboard size={13} aria-hidden="true" />Open hub</button> : null}
    </div>
  </article>;
}

// Install the agent over SSH (the Add a device dialog), or add a machine that
// already runs it by its SSH address.
function AddDeviceTile() {
  const setWizardOpen = useStore((state) => state.setWizardOpen);
  const devices = useStore((state) => state.devices);
  const addDevice = useStore((state) => state.addDevice);
  const [manual, setManual] = useState(false);
  const [name, setName] = useState("");
  const [host, setHost] = useState("");
  const [user, setUser] = useState("");
  const [detected, setDetected] = useState<SshHost[]>([]);
  useEffect(() => {
    if (!manual) return;
    let alive = true;
    fetchSshHosts().then((result) => {
      if (alive) setDetected(result.hosts.filter((entry) => !devices.some((device) => device.host === entry.host || device.host === entry.hostname)));
    }).catch(() => { if (alive) setDetected([]); });
    return () => { alive = false; };
  }, [manual, devices]);
  const submit = () => {
    if (!name.trim() || !host.trim()) return;
    addDevice(name, host, user);
    setName(""); setHost(""); setUser(""); setManual(false);
  };
  return <article className={`dv-tile dv-tile-add ${manual ? "is-open" : ""}`}>
    <div className="dv-add-copy">
      <span className="dv-add-icon" aria-hidden="true"><Plus size={18} /></span>
      <strong>Add a device</strong>
      <span>PzzaCode installs its agent on any machine you reach over SSH.</span>
    </div>
    <div className="dv-tile-actions">
      <button type="button" className="btn btn-sm btn-accent" onClick={() => setWizardOpen(true)}><ServerCog size={13} aria-hidden="true" />Add device</button>
      <button type="button" className="btn btn-sm" aria-expanded={manual} onClick={() => setManual((value) => !value)}>Already set up?</button>
    </div>
    {manual ? <div className="dv-add-form">
      {detected.length ? <div className="dv-chips" role="group" aria-label="From ~/.ssh/config">
        {detected.map((entry) => <button key={entry.host} type="button" className={`dv-chip ${host === entry.host ? "on" : ""}`} title={`${entry.user ? `${entry.user}@` : ""}${entry.hostname ?? entry.host}`}
          onClick={() => { setName(entry.host); setHost(entry.host); setUser(entry.user ?? ""); }}>{entry.host}</button>)}
      </div> : null}
      <div className="settings-form">
        <label className="settings-field"><span>Name</span><input className="field-input" placeholder="My server" value={name} maxLength={DEVICE_NAME_MAX} onChange={(event) => setName(event.target.value)} /></label>
        <label className="settings-field"><span>Host or IP</span><input className="field-input" placeholder="SSH alias or address" value={host} spellCheck={false} onChange={(event) => setHost(event.target.value)} onKeyDown={(event) => { if (event.key === "Enter") submit(); }} /></label>
        <label className="settings-field"><span>SSH user</span><input className="field-input" placeholder="Optional" value={user} spellCheck={false} onChange={(event) => setUser(event.target.value)} onKeyDown={(event) => { if (event.key === "Enter") submit(); }} /></label>
      </div>
      <div className="settings-actions"><button type="button" className="btn btn-sm btn-accent" disabled={!name.trim() || !host.trim()} onClick={submit}><Plus size={13} aria-hidden="true" />Add it</button></div>
    </div> : null}
  </article>;
}

// ---------- One device ----------

export function DeviceSettingsPage({ deviceId, active, focus, focusKey, onClose, onOpenSection }: {
  deviceId: string;
  active: boolean;
  /** A section to bring into view, for deep links (ports, remote, health). */
  focus?: DeviceFocus;
  /** Changes whenever the same focus is asked for again. */
  focusKey?: number;
  onClose: () => void;
  onOpenSection: (section: "devices" | "sync" | "live-stats") => void;
}) {
  const device = useStore((state) => state.devices.find((item) => item.id === deviceId));
  const page = useRef<HTMLDivElement>(null);
  // One details feed for the page: the header's status and the About card.
  const info = useDeviceInfo(device ?? THIS_MAC, active && !!device && !device.disabled);
  useEffect(() => {
    if (!focus || !active) return;
    // After Settings' own scroll to the top for a new page.
    const frame = requestAnimationFrame(() => {
      const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      page.current?.querySelector(`#dv-section-${focus}`)?.scrollIntoView({ block: "start", behavior: reduced ? "auto" : "smooth" });
    });
    return () => cancelAnimationFrame(frame);
  }, [focus, focusKey, active, deviceId]);
  if (!device) return <div className="settings-page dv-page"><p className="dv-empty">This device was removed.</p></div>;
  const remote = !isLocal(device);
  return <div className="settings-page dv-page" ref={page}>
    <DeviceHero device={device} active={active} info={info} onClose={onClose} onRemoved={() => onOpenSection("devices")} />
    {device.disabled ? <p className="dv-note">{device.name} is off. Turn it on to use it in sessions, sync, forwarding and remote desktop.</p> : <>
      {remote ? <AddressCard device={device} active={active} info={info} /> : null}
      <AboutCard device={device} info={info} />
      <LiveStatsCard device={device} active={active} onOpenLiveStats={() => onOpenSection("live-stats")} />
      {remote ? <RemoteDesktopCard device={device} active={active} /> : null}
      {remote ? <PortsCard device={device} active={active} onClose={onClose} /> : null}
      <ProjectSyncCard device={device} onOpenSync={() => onOpenSection("sync")} />
      <Card title="Sessions" icon={<TerminalIcon size={14} aria-hidden="true" />}><DeviceSessions device={device} active={active} /></Card>
      {!remote ? <Card id="dv-section-health" title="Setup & health" icon={<HeartPulse size={14} aria-hidden="true" />}><SetupHealth /></Card> : null}
    </>}
  </div>;
}

function DeviceHero({ device, active, info, onClose, onRemoved }: { device: Device; active: boolean; info: DeviceInfoState; onClose: () => void; onRemoved: () => void }) {
  const renameDevice = useStore((state) => state.renameDevice);
  const removeDevice = useStore((state) => state.removeDevice);
  const setDeviceDisabled = useStore((state) => state.setDeviceDisabled);
  const devices = useStore((state) => state.devices);
  const os = useDeviceOs(device);
  const { allowed, stats } = useLiveStats(device, active);
  const [renaming, setRenaming] = useState(false);
  const [draft, setDraft] = useState(device.name);
  const [starting, setStarting] = useState(false);
  const done = useRef(false);
  const status: Status = device.disabled || allowed ? liveStatus(device, allowed, stats)
    : info.result ? (info.result.health === "reachable" ? { kind: "up", label: "Online", title: `Answered in ${info.result.connectionMs.toFixed(0)} ms` } : { kind: "down", label: "Unreachable", title: info.result.error ?? "The device did not answer" })
    : info.error ? { kind: "down", label: "Unreachable", title: info.error } : { kind: "wait", label: "Checking", title: "Waiting for the device" };

  const startRename = () => { done.current = false; setDraft(device.name); setRenaming(true); };
  const finish = (save: boolean) => {
    if (done.current) return;
    done.current = true;
    if (save) renameDevice(device.id, draft);
    setRenaming(false);
  };
  const newSession = async () => {
    setStarting(true);
    onClose();
    try { await openNewSessionOn(device); }
    catch (error) { notify({ category: "app", title: "Could not start a session", body: message(error), device: noticeDeviceFor(devices, deviceHost(device)) }); }
    finally { setStarting(false); }
  };
  const remove = async () => {
    if (!await confirmAction({ title: "Remove this device?", message: `Remove ${device.name} from PzzaCode?`, note: "The machine and its sessions keep running. Remote desktop and forwarding move to another device.", confirmLabel: "Remove device", danger: true })) return;
    removeDevice(device.id);
    onRemoved();
  };

  return <section className="dv-card dv-hero" aria-label={device.name}>
    <span className="dv-hero-icon"><DeviceIcon device={device} size={24} /></span>
    <div className="dv-hero-main">
      {renaming ? <input className="dv-rename" aria-label={`Name for ${device.name}`} autoFocus maxLength={DEVICE_NAME_MAX} spellCheck={false} data-own-escape=""
        value={draft} onFocus={(event) => event.currentTarget.select()} onChange={(event) => setDraft(event.target.value)} onBlur={() => finish(true)}
        onKeyDown={(event) => { if (event.key === "Enter") finish(true); else if (event.key === "Escape") finish(false); }} />
        : <h2 className="dv-hero-name">{device.name}<IconButton icon={Pencil} size={13} title={`Rename ${device.name}`} onClick={startRename} /></h2>}
      <span className="dv-hero-sub">{addressOf(device)}{os !== "unknown" ? ` · ${DEVICE_OS_LABELS[os]}` : ""}</span>
      <StatusPill status={status} />
    </div>
    <div className="dv-hero-actions">
      {!device.disabled ? <>
        <button type="button" className="btn btn-sm" onClick={() => useDeviceHub.getState().openHub(device.id)}><LayoutDashboard size={13} aria-hidden="true" />Open hub</button>
        <AsyncButton className="btn btn-sm" icon={SquarePlus} iconSize={13} loading={starting} title={`New session on ${device.name}`} onClick={() => void newSession()}>New session</AsyncButton>
      </> : null}
      {!isLocal(device) ? <Switch on={!device.disabled} title={device.disabled ? `Turn on ${device.name}` : `Turn off ${device.name}`} onToggle={() => setDeviceDisabled(device.id, !device.disabled)} /> : null}
      {!isLocal(device) ? <button type="button" className="dv-quiet-danger" onClick={() => void remove()}><Trash2 size={12} aria-hidden="true" />Remove</button> : null}
    </div>
  </section>;
}

type AddressSearch = { state: "idle" } | { state: "searching" } | { state: "done"; location: DeviceLocation };

// Where ssh reaches the device, and keeping it reachable when the router hands
// it a new IP: switch to its .local name while it answers, or find it again by
// its SSH host key once it does not (server/lib/device-address.js).
function AddressCard({ device, active, info }: { device: Device; active: boolean; info: DeviceInfoState }) {
  const host = deviceHost(device);
  const [address, setAddress] = useState<DeviceAddress | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [search, setSearch] = useState<AddressSearch>({ state: "idle" });
  const [applying, setApplying] = useState<string | null>(null);
  const [reload, setReload] = useState(0);
  const reachable = info.result ? info.result.health === "reachable" : info.error ? false : null;

  useEffect(() => {
    if (!active) return;
    const abort = new AbortController();
    fetchDeviceAddress(host, abort.signal).then(
      (value) => { setAddress(value); setError(null); },
      (cause: unknown) => { if (!abort.signal.aborted) setError(message(cause)); },
    );
    return () => abort.abort();
  }, [host, active, reload, reachable]);

  const find = async () => {
    setSearch({ state: "searching" });
    setError(null);
    try { setSearch({ state: "done", location: await locateDevice(host) }); }
    catch (cause) { setSearch({ state: "idle" }); setError(message(cause)); }
  };
  const use = async (next: string) => {
    setApplying(next);
    setError(null);
    try {
      await applyDeviceAddress(host, next);
      setSearch({ state: "idle" });
      setReload((count) => count + 1);
      info.refresh();
      notify({ category: "app", title: `${device.name} now connects to ${next}`, body: "PzzaCode checked its SSH host key there first.", device: noticeDeviceFor([device], host) });
    } catch (cause) { setError(message(cause)); }
    finally { setApplying(null); }
  };
  const useButton = (next: string) => <AsyncButton className="btn btn-sm" icon={Network} iconSize={13} loading={applying === next} disabled={applying !== null} onClick={() => void use(next)}>Use {next}</AsyncButton>;

  const location = search.state === "done" ? search.location : null;
  return <Card title="Address" icon={<Network size={14} aria-hidden="true" />}>
    <Row label="Connects to" hint={address?.managed ? "PzzaCode moved it here after the device's address changed (~/.ssh/pzzacode/config)."
      : address?.lanIp ? "The router can give this IP to another machine." : undefined}>
      <span className="dv-muted">{address ? `${address.address}${address.port !== 22 ? `:${address.port}` : ""}` : error ? "Unavailable" : "Checking…"}</span>
    </Row>
    {address?.stableName && reachable ? <Row label={`Use ${address.stableName}`} hint="Its network name follows it when the router changes its IP.">
      {useButton(address.stableName)}
    </Row> : null}
    {reachable === false && address ? <Row label={`Not answering at ${address.address}`}
      hint={address.pinned ? "If the router gave it a new IP, PzzaCode can find it on this network by its SSH host key." : "PzzaCode has no saved host key for it, so it cannot look for it. Connect to it over SSH once first."}>
      <AsyncButton className="btn btn-sm" icon={Search} iconSize={13} loading={search.state === "searching"} disabled={!address.pinned || applying !== null} onClick={() => void find()}>
        {search.state === "searching" ? "Searching…" : "Find on network"}
      </AsyncButton>
    </Row> : null}
    {location?.found ? <Row label={`Found ${device.name} at ${location.address}`} hint={location.ip && location.ip !== location.address ? `Now ${location.ip}.` : "It showed the SSH host key saved for it."}>
      {useButton(location.address)}
    </Row> : null}
    {location && !location.found ? <p className="dv-note">Not found among {location.scanned} addresses on this network. Check that it is on and on the same network as this device.</p> : null}
    {error ? <p className="dv-note" role="alert">{error}</p> : null}
  </Card>;
}

/** Which PzzaCode the device runs. The app updates it by itself; the button is for when that did not work. */
function RunningVersion({ device }: { device: Device }) {
  const known = useDeviceUpdates((state) => state.byHost[deviceHost(device)]);
  if (isLocal(device)) return <>{__APP_VERSION__}</>;
  const version = known?.version ?? "Older version";
  const again = (label: string) => <button type="button" className="dv-link" onClick={() => void updateDevice(device)}>{label}</button>;
  switch (known?.phase) {
    case "current": return <>{known.version ?? "Unknown"}</>;
    case "updating": return <>{version}<small role="status">Updating to {__APP_VERSION__}</small></>;
    case "password": return <>{version}<small>The device asks for its password</small>{again("Update")}</>;
    case "failed": return <>{version}<small role="alert">{known.error ?? "The update did not finish."}</small>{again("Try again")}</>;
    case "none": return <>Not installed</>;
    case "unreachable": return <>Unavailable</>;
    default: return <>Checking</>;
  }
}

function AboutCard({ device, info: { result, error, loading, refresh } }: { device: Device; info: DeviceInfoState }) {
  const info = result?.info;
  const [allAddresses, setAllAddresses] = useState(false);
  const addresses = useMemo(() => [...(info?.addresses ?? [])].sort((a, b) => Number(b.family === "IPv4") - Number(a.family === "IPv4")), [info?.addresses]);
  const available = info?.memory.availableBytes ?? info?.memory.freeBytes ?? null;
  const total = info?.memory.totalBytes ?? null;
  const used = available !== null && total ? Math.max(0, Math.min(100, (1 - available / total) * 100)) : null;
  const value = (text: string | null | undefined) => text || "Unavailable";
  return <Card title="About" icon={<Info size={14} aria-hidden="true" />} actions={<>
    {result ? <span className="dv-muted">Checked {new Date(result.checkedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" })}</span> : null}
    <IconButton icon={RefreshCw} size={13} title="Check again" loading={loading} onClick={refresh} />
  </>}>
    {error || result?.error ? <p className="dv-error" role="alert">{error || result?.error}</p> : null}
    <dl className="dv-facts">
      <div><dt>System</dt><dd>{info ? `${info.osName}${info.osVersion ? ` ${info.osVersion}` : ""}` : value(null)}</dd></div>
      <div><dt>Kernel</dt><dd>{value(info?.kernelVersion)}</dd></div>
      <div><dt>CPU</dt><dd>{info ? `${info.cpu.logicalCores} cores` : value(null)}{info?.cpu.model ? <small>{info.cpu.model}</small> : null}</dd></div>
      <div><dt>Architecture</dt><dd>{value(info?.arch)}</dd></div>
      <div className="is-wide"><dt>Memory</dt><dd>
        {total !== null ? `${formatBytes(available)} ${info?.memory.availableBytes !== null ? "available" : "free"} of ${formatBytes(total)}` : value(null)}
        {used !== null ? <Meter value={used} label="Memory in use" compact className="dv-facts-meter" /> : null}
      </dd></div>
      <div><dt>Uptime</dt><dd>{info ? formatUptime(info.uptimeSeconds) : value(null)}</dd></div>
      <div><dt>Load</dt><dd>{info?.cpu.loadAverage ? info.cpu.loadAverage.map((load) => load.toFixed(2)).join(" / ") : value(null)}</dd></div>
      <div><dt>Hostname</dt><dd>{value(info?.hostname)}</dd></div>
      <div><dt>PzzaCode</dt><dd><RunningVersion device={device} /></dd></div>
      <div><dt>Connection</dt><dd>{result ? `${result.connection === "local" ? "Local" : "SSH"} · ${result.connectionMs.toFixed(0)} ms` : value(null)}</dd></div>
      <div className="is-wide"><dt>Addresses</dt><dd className="dv-addresses">
        {addresses.length ? (allAddresses ? addresses : addresses.slice(0, 3)).map((address) => <span key={`${address.interface}:${address.address}`} className="dv-address" title={`${address.interface} · ${address.family}`}><code>{address.address}</code><small>{address.interface}</small></span>) : value(null)}
        {addresses.length > 3 ? <button type="button" className="dv-link" aria-expanded={allAddresses} onClick={() => setAllAddresses((shown) => !shown)}>{allAddresses ? "Fewer" : `${addresses.length - 3} more`}</button> : null}
      </dd></div>
    </dl>
  </Card>;
}

function LiveStatsCard({ device, active, onOpenLiveStats }: { device: Device; active: boolean; onOpenLiveStats: () => void }) {
  const liveStats = useDeviceHubPrefs((prefs) => prefs.liveStats);
  const paused = useDeviceHubPrefs((prefs) => prefs.pausedDevices.includes(device.id));
  const setDevicePaused = useDeviceHubPrefs((prefs) => prefs.setDevicePaused);
  const { allowed, stats } = useLiveStats(device, active);
  const cpu = stats.history.map((sample) => sample.cpu.total);
  const memory = stats.history.map((sample) => percentOf(sample.memory.used, sample.memory.total));
  const last = (values: (number | null)[]) => values[values.length - 1] ?? null;
  const percent = (value: number) => `${Math.round(value)}%`;
  return <Card title="Live stats" icon={<Activity size={14} aria-hidden="true" />} actions={<button type="button" className="dv-link" onClick={onOpenLiveStats}>All live stats settings</button>}>
    <Row label="Live stats for this device" hint={liveStats ? "Fetched only while a view showing them is open." : "Live stats are off for every device."}>
      <Switch on={liveStats && !paused} title={`Live stats for ${device.name}`} onToggle={() => { if (liveStats) setDevicePaused(device.id, !paused); else onOpenLiveStats(); }} />
    </Row>
    {allowed ? <div className="dv-sparks">
      <div className="dv-spark"><span>CPU<b>{last(cpu) === null ? "-" : percent(last(cpu) ?? 0)}</b></span><Sparkline values={cpu} capacity={STATS_HISTORY} min={0} max={100} height={34} label={`${device.name} CPU, recent`} format={percent} /></div>
      <div className="dv-spark"><span>Memory<b>{last(memory) === null ? "-" : percent(last(memory) ?? 0)}</b></span><Sparkline values={memory} capacity={STATS_HISTORY} min={0} max={100} height={34} tone="secondary" label={`${device.name} memory, recent`} format={percent} /></div>
    </div> : null}
  </Card>;
}

function RemoteDesktopCard({ device, active }: { device: Device; active: boolean }) {
  const os = useDeviceOs(device);
  const saved = useRdpConnection((state) => state.serverId === device.id);
  const busy = useRdpConnection((state) => state.busy);
  const desktopOpen = useDesktopOpen(device);
  if (os !== "linux") return null;
  const open = async () => {
    try { await openRemoteDesktopOn(device); }
    catch (error) { notify({ category: "app", title: "Could not open remote desktop", body: message(error) }); }
  };
  return <Card id="dv-section-remote" title="Remote desktop" icon={<Monitor size={14} aria-hidden="true" />} actions={HAS_TAURI
    ? <AsyncButton className="btn btn-sm btn-accent" icon={Monitor} iconSize={13} loading={busy} disabled={desktopOpen} onClick={() => void open()}>{desktopOpen ? "Desktop open" : "Open desktop"}</AsyncButton> : null}>
    <Row label="Remote desktop button" hint={saved ? "The top bar opens this device's desktop." : "The top bar opens another device's desktop."}>
      {saved ? <span className="dv-muted">In use</span> : <button type="button" className="btn btn-sm" onClick={() => configureRemoteDesktop(device.id)}>Use this device</button>}
    </Row>
    {HAS_TAURI ? (active ? <RemoteDesktopRequirements server={device} /> : null) : <p className="dv-note">Remote desktop opens from the desktop app.</p>}
  </Card>;
}

function PortsCard({ device, active, onClose }: { device: Device; active: boolean; onClose: () => void }) {
  const devices = useStore((state) => state.activeDevices);
  const serverId = useForwardConfig((state) => state.serverId);
  const enabled = useForwardConfig((state) => state.enabled);
  const count = useForwardedPorts((state) => state.count);
  const source = forwardingSourceId(serverId, devices) === device.id;
  const on = source && enabled;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const forwarding = useForwardingStatus(HAS_TAURI && source ? deviceHost(device) : null, active && on);
  const ports = [...(forwarding.status?.forwarded ?? [])].sort((a, b) => a - b);
  const toggle = async () => {
    setBusy(true); setError("");
    try { await configureForwarding({ serverId: device.id, clientId: THIS_MAC.id, enabled: !on }); }
    catch (cause) { setError(message(cause)); }
    finally { setBusy(false); }
  };
  const shown = HAS_TAURI ? ports.length : count ?? 0;
  return <Card id="dv-section-ports" title="Port forwarding" icon={<EthernetPort size={14} aria-hidden="true" />}
    actions={<button type="button" className="dv-link" onClick={() => { onClose(); openPortManager(); }}>Open Port manager</button>}>
    <Row label="Forward this device's ports here" hint={on ? (forwarding.error || `${shown} port${shown === 1 ? "" : "s"} open on localhost.`) : source ? "Forwarding is off." : "Services that listen on it open on localhost here, through SSH."}>
      <Switch on={on} title={`Forward ports from ${device.name}`} onToggle={() => { if (!busy) void toggle(); }} />
    </Row>
    {error ? <p className="dv-error" role="alert">{error}</p> : null}
    {on && ports.length ? <div className="dv-chips" role="list" aria-label="Forwarded ports">
      {ports.map((port) => <button key={port} type="button" role="listitem" className="dv-chip" title={`Open localhost:${port}`}
        onClick={() => { void openUrl(`http://localhost:${port}`).catch((cause: unknown) => setError(message(cause))); }}>{port}<ExternalLink size={10} aria-hidden="true" /></button>)}
    </div> : null}
  </Card>;
}

const SYNC_PARTS = ["cloned", "updated", "stashed", "current", "dirty", "failed"] as const;

function ProjectSyncCard({ device, onOpenSync }: { device: Device; onOpenSync: () => void }) {
  const devicesOff = useProjectSyncPreferences((state) => state.devicesOff);
  const root = useProjectSyncPreferences((state) => state.root);
  const { scan, sync, scanning, syncing } = useProjectSyncView();
  const [settingUp, setSettingUp] = useState(false);
  const [error, setError] = useState("");
  const included = !devicesOff.includes(device.id);
  const scanned = scan?.devices.find((item) => item.id === device.id);
  const result = sync?.devices.find((item) => item.id === device.id);
  const access = scan && scanned && !scanning ? deviceAccessNotice(scanned, scan, result?.results) : null;
  const toggle = () => updateProjectSyncPreferences({ devicesOff: included ? [...devicesOff, device.id] : devicesOff.filter((id) => id !== device.id) });
  const state = scanning ? "Scanning…" : !scanned ? "Not scanned yet" : scanned.error ? scanned.error
    : scanned.rootMissing ? `No ${root} folder yet. Sync creates it.` : `${scanned.repos.length} repositor${scanned.repos.length === 1 ? "y" : "ies"} in ${root}`;
  const parts = result && !result.error ? SYNC_PARTS.map((label) => ({ label, count: result.results.filter((item) => item.status === label).length })).filter((part) => part.count > 0) : [];
  const setUp = async () => {
    if (!access) return;
    setSettingUp(true); setError("");
    try { await openDeviceAccessSetup({ id: device.id, host: deviceHost(device) }, access); }
    catch (cause) { setError(message(cause)); }
    finally { setSettingUp(false); }
  };
  return <Card title="Project sync" icon={<FolderSync size={14} aria-hidden="true" />} actions={<button type="button" className="dv-link" onClick={onOpenSync}>Open Project sync</button>}>
    <Row label="Include in project sync" hint={state}>
      <Switch on={included} title={`Sync projects to ${device.name}`} onToggle={toggle} />
    </Row>
    {access ? <Row label={access.text} hint={access.setup === "git" ? "Sync needs git on this device." : "Sync needs GitHub access on this device."}>
      <AsyncButton className="btn btn-sm" icon={access.setup === "git" ? Download : KeyRound} iconSize={13} loading={settingUp} onClick={() => void setUp()}>{access.action}</AsyncButton>
    </Row> : null}
    {error ? <p className="dv-error" role="alert">{error}</p> : null}
    <p className="dv-summary"><b>Last sync</b>{syncing ? "Syncing now…" : !result ? "No sync since PzzaCode started." : result.error ? result.error : parts.length ? parts.map((part) => `${part.count} ${part.label}`).join(" · ") : "Nothing to do"}</p>
  </Card>;
}
