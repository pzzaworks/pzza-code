import type { ReactNode } from "react";
import { Activity, HardDrive } from "lucide-react";
import { useStore } from "../state/store";
import { LIVE_INTERVALS, useDeviceHubPrefs, type LiveInterval } from "../state/deviceHubPrefs";
import { DeviceIcon } from "../ui/DeviceIcon";
import { Segmented } from "../ui/Segmented";
import "./devices/DevicesSettings.css";

// Settings > Devices > Live stats: what the Devices hub and the top bar's
// Devices menu may fetch. Every switch takes effect at once; a feed only runs
// while a view that shows it is open and the window is visible.

const INTERVAL_OPTIONS: readonly { value: LiveInterval; label: string }[] = LIVE_INTERVALS.map((value) => ({
  value,
  label: value % 1000 === 0 ? `${value / 1000}s` : `${(value / 1000).toFixed(1)}s`,
}));

function Toggle({ on, label, disabled = false, onToggle }: { on: boolean; label: string; disabled?: boolean; onToggle: () => void }) {
  return <button type="button" className={`switch ${on ? "switch-on" : ""}`} role="switch" aria-checked={on} aria-label={label} title={label} disabled={disabled} onClick={onToggle}>
    <span className="switch-knob" />
  </button>;
}

function Row({ label, hint, children }: { label: ReactNode; hint?: string; children: ReactNode }) {
  return <div className="dv-row">
    <div className="dv-row-copy"><span>{label}</span>{hint ? <small>{hint}</small> : null}</div>
    <div className="dv-row-control">{children}</div>
  </div>;
}

export function DeviceLiveSettings() {
  const devices = useStore((state) => state.activeDevices);
  const liveStats = useDeviceHubPrefs((state) => state.liveStats);
  const menuMeters = useDeviceHubPrefs((state) => state.menuMeters);
  const interval = useDeviceHubPrefs((state) => state.interval);
  const docker = useDeviceHubPrefs((state) => state.docker);
  const pausedDevices = useDeviceHubPrefs((state) => state.pausedDevices);
  const update = useDeviceHubPrefs((state) => state.update);
  const setDevicePaused = useDeviceHubPrefs((state) => state.setDevicePaused);

  return <div className="settings-page dv-page device-live-settings">
    <header className="dv-page-head">
      <div>
        <h2>Live stats</h2>
        <p>Nothing runs in the background. A device is asked for stats only while a view showing them is open and this window is visible.</p>
      </div>
    </header>
    <section className="dv-card" aria-label="What to fetch">
      <header className="dv-card-head"><h3><Activity size={14} aria-hidden="true" />What to fetch</h3></header>
      <Row label="Live stats" hint="CPU, GPU, memory, disks and temperatures. Off stops every live feed.">
        <Toggle on={liveStats} label="Live stats" onToggle={() => update({ liveStats: !liveStats })} />
      </Row>
      <Row label="Meters in the Devices menu" hint="Small meters on each device card in the top bar.">
        <Toggle on={liveStats && menuMeters} disabled={!liveStats} label="Meters in the Devices menu" onToggle={() => update({ menuMeters: !menuMeters })} />
      </Row>
      <Row label="Refresh every" hint="Slower is lighter on your devices.">
        <Segmented ariaLabel="Refresh every" size="sm" value={interval} options={INTERVAL_OPTIONS} onChange={(value) => update({ interval: value })} />
      </Row>
      <Row label="Docker" hint="Containers, images and volumes in the Devices hub.">
        <Toggle on={docker} label="Docker" onToggle={() => update({ docker: !docker })} />
      </Row>
    </section>
    <section className="dv-card" aria-label="Per device">
      <header className="dv-card-head"><h3><HardDrive size={14} aria-hidden="true" />Per device</h3>{!liveStats ? <span className="dv-muted">Turn on Live stats first</span> : null}</header>
      {devices.map((device) => {
        const on = !pausedDevices.includes(device.id);
        return <Row key={device.id} label={<span className="device-live-name"><DeviceIcon device={device} size={14} />{device.name}</span>} hint={on ? undefined : "Paused"}>
          <Toggle on={liveStats && on} disabled={!liveStats} label={`Live stats for ${device.name}`} onToggle={() => setDevicePaused(device.id, on)} />
        </Row>;
      })}
    </section>
  </div>;
}
