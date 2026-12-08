import type { ReactNode } from "react";
import { Loader2, PauseCircle, RefreshCw, Settings as SettingsIcon, type LucideIcon } from "lucide-react";
import type { Device } from "../devices";
import { useDeviceHubPrefs } from "../state/deviceHubPrefs";
import { AsyncButton } from "../ui/AsyncButton";
import { openLiveStatsSettings } from "./hubActions";

// The hub's calm states: loading, empty, failed, and live stats turned off.

export function HubMessage({ icon: Icon, title, detail, tone = "muted", children }: { icon?: LucideIcon; title: string; detail?: ReactNode; tone?: "muted" | "danger"; children?: ReactNode }) {
  return <div className={`dh-message dh-message-${tone}`} role={tone === "danger" ? "alert" : "status"}>
    {Icon ? <Icon size={20} strokeWidth={1.7} className="dh-message-icon" aria-hidden="true" /> : null}
    <p className="dh-message-title">{title}</p>
    {detail ? <p className="dh-message-detail">{detail}</p> : null}
    {children ? <div className="dh-message-actions">{children}</div> : null}
  </div>;
}

export function HubLoading({ label }: { label: string }) {
  return <div className="dh-message dh-loading" role="status" aria-live="polite">
    <Loader2 size={18} className="async-spinner" aria-hidden="true" />
    <p className="dh-message-detail">{label}</p>
  </div>;
}

/** Turns live stats back on for this device, or for every device when the master switch is off. */
function TurnOn({ device }: { device: Device }) {
  const global = useDeviceHubPrefs(prefs => !prefs.liveStats);
  return global
    ? <button type="button" className="btn btn-accent btn-sm" onClick={() => useDeviceHubPrefs.getState().update({ liveStats: true })}>Turn on live stats</button>
    : <button type="button" className="btn btn-accent btn-sm" onClick={() => useDeviceHubPrefs.getState().setDevicePaused(device.id, false)}>Turn on for this device</button>;
}

const SettingsLink = () => <button type="button" className="btn btn-sm" onClick={openLiveStatsSettings}>
  <SettingsIcon size={13} strokeWidth={1.9} aria-hidden="true" />Settings
</button>;

/** The full-panel state shown instead of live data while live stats are off. */
export function LiveOff({ device, onRefresh, refreshing = false, what = "Live data" }: { device: Device; onRefresh?: () => void; refreshing?: boolean; what?: string }) {
  const global = useDeviceHubPrefs(prefs => !prefs.liveStats);
  return <HubMessage icon={PauseCircle} title="Live stats are off"
    detail={global ? `${what} is not loaded while live stats are off for every device.` : `${what} is not loaded for ${device.name} while its live stats are off.`}>
    <TurnOn device={device} />
    {onRefresh ? <AsyncButton className="btn btn-sm" icon={RefreshCw} loading={refreshing} onClick={onRefresh}>Refresh once</AsyncButton> : null}
    <SettingsLink />
  </HubMessage>;
}

/** A one-line note above data that was loaded by hand while live stats are off. */
export function LiveOffBar({ device, onRefresh, refreshing }: { device: Device; onRefresh: () => void; refreshing: boolean }) {
  return <div className="dh-livebar" role="status">
    <PauseCircle size={14} strokeWidth={1.9} aria-hidden="true" />
    <span>Live updates are off. This is a snapshot.</span>
    <span className="dh-spacer" />
    <AsyncButton className="btn btn-sm" icon={RefreshCw} loading={refreshing} onClick={onRefresh}>Refresh</AsyncButton>
    <TurnOn device={device} />
  </div>;
}
