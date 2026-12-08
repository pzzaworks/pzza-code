import { executeAppControlRuntime } from "../appControlRuntime";
import { deviceHost, THIS_MAC, type Device } from "../devices";
import { configureRemoteDesktop, openSaved } from "../panels/RdpMenu";
import { createSessionInApp, creationIdle, enqueueLaunch, takenSessionNames, uniqueSessionName } from "../sessionActions";
import { useDeviceHub } from "../state/deviceHub";
import { HAS_TAURI } from "../tauriEnv";
import { reconcileSelectedForwarding, releaseForwardingQueued, useForwardConfig } from "../panels/PortsMenu";
import { reconnectDevice } from "../serverApi";
import { useStore } from "../state/store";

// The Overview's quick actions. Each reuses the app's own flow (new session,
// remote desktop, the Port manager dropdown, Settings) and closes the hub so
// what it opened is in view.

const closeHub = () => useDeviceHub.getState().closeHub();
// The hub's dialog returns focus as it unmounts; a toolbar dropdown opened in
// the same frame would lose it and close again.
const afterClose = (run: () => void) => { closeHub(); requestAnimationFrame(() => requestAnimationFrame(run)); };

/** The name a new plain session gets: "New session", or "New session-2" and on when taken on that device. */
export const NEW_SESSION_NAME = "New session";

/** Opens a new plain session on the device, in its home folder. */
export async function openNewSessionOn(device: Device): Promise<void> {
  const host = deviceHost(device);
  await enqueueLaunch(async () => {
    await creationIdle();
    const name = uniqueSessionName(NEW_SESSION_NAME, takenSessionNames(host));
    return createSessionInApp({ name, deviceId: device.id });
  });
  closeHub();
}

/** Remote desktop opens remote Linux devices in the desktop app (see RdpMenu). */
export const remoteDesktopAvailable = (device: Device, os: string | undefined) => HAS_TAURI && device.id !== THIS_MAC.id && os === "linux";

/** Makes the device the saved remote desktop server and opens its desktop. */
export async function openRemoteDesktopOn(device: Device): Promise<void> {
  configureRemoteDesktop(device.id);
  if (await openSaved()) closeHub();
}

const run = (action: string, args: Record<string, unknown>) => Promise.resolve().then(() => executeAppControlRuntime(action, args));

/** The toolbar's Port manager, or its Settings page when the toolbar hides it. */
export function openPortManager(): void {
  afterClose(() => {
    void run("open_menu", { menu: "port_forwarding", open: true })
      .catch(() => run("open_settings", { section: "ports" }))
      .catch(() => undefined);
  });
}

/** The device's own page in Settings > Devices (All devices when it is gone). */
export function openDeviceSettings(deviceId: string): void {
  afterClose(() => { void run("open_settings", { section: "devices", page: deviceId }).catch(() => run("open_settings", { section: "devices" })).catch(() => undefined); });
}

/** Settings > Devices > Live stats, where what the hub may fetch is chosen. */
export function openLiveStatsSettings(): void {
  afterClose(() => { void run("open_settings", { section: "live-stats" }).catch(() => undefined); });
}

/** Whether this app receives port forwards from the device right now (Port manager settings). */
export function forwardsFrom(device: Device): boolean {
  if (!HAS_TAURI || device.id === THIS_MAC.id) return false;
  const config = useForwardConfig.getState();
  if (!config.enabled || config.clientId !== THIS_MAC.id) return false;
  // An empty source means the first enabled remote device, as the Port manager reads it.
  const source = config.serverId || useStore.getState().activeDevices.find(item => item.id !== THIS_MAC.id)?.id;
  return source === device.id;
}

export interface ReconnectOutcome { closed: boolean; forwardsError: string | null }

/**
 * Retires the shared SSH connection to the device so the next request signs in
 * again (e.g. to pick up new docker group membership). Forwards ride on that
 * connection, so when it closed and this app forwards from the device, they
 * are released and set up again on a fresh one.
 */
export async function reconnectDeviceSession(device: Device): Promise<ReconnectOutcome> {
  const host = deviceHost(device);
  const result = await reconnectDevice(host);
  if (!result.closed || !forwardsFrom(device)) return { closed: result.closed, forwardsError: null };
  try {
    await releaseForwardingQueued(host);
    await reconcileSelectedForwarding(host, true);
    return { closed: true, forwardsError: null };
  } catch (error) {
    return { closed: true, forwardsError: error instanceof Error ? error.message : String(error) };
  }
}
