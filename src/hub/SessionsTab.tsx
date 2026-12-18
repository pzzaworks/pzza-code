import type { Device } from "../devices";
import { DeviceSessions } from "../panels/devices/DeviceSessions";
import "../panels/devices/DevicesSettings.css";

// Every tmux session on one device, as Settings > Devices lists them: open
// one in a workspace, move it, or end it. Scanned while the tab is open.
export function SessionsTab({ device }: { device: Device }) {
  return <div className="dh-page dh-sessions">
    <DeviceSessions device={device} active />
  </div>;
}
