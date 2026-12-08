import { lazySurface } from "../lazySurface";
import { useDeviceHub } from "../state/deviceHub";

// The hub loads on first open from its own chunk (charts, tables, Docker).
const DevicesHubPanel = lazySurface(() => import("./DevicesHub").then((module) => module.DevicesHub), null, {
  label: "Devices", variant: "dialog", dismiss: () => useDeviceHub.getState().closeHub(),
});

/** Starts loading the hub's code early, e.g. when the pointer rests on a control that opens it. */
export const preloadDevicesHub = (): Promise<void> => DevicesHubPanel.preload();

/** Hosts the Devices hub once for the whole window, whichever control (or app command) opened it. */
export function DevicesHubHost() {
  const open = useDeviceHub((hub) => hub.open);
  return open ? <DevicesHubPanel /> : null;
}
