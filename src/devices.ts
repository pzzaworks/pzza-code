import type { NoticeDevice } from "./state/notifications";

// A managed ssh device (used by RDP and port forwarding as server/client).
export interface Device {
  id: string;
  name: string;
  host: string; // ssh Host alias or IP
  user?: string;
  // A disabled device stays configured but is left out everywhere else in the
  // app: pickers, usage, sync, forwarding, remote desktop and its tiles.
  disabled?: boolean;
}

// The only device that always exists is the local machine running the app - it
// is both the current device and where the built-in agent runs. Extra devices
// (a devbox, a remote box) are added by the user through the setup wizard.
export const THIS_MAC: Device = { id: "this-mac", name: "This Device", host: "localhost" };

export const DEFAULT_DEVICES: Device[] = [THIS_MAC];

/** Longest device name, the same bound app control's add_device and rename_device accept. */
export const DEVICE_NAME_MAX = 128;

/**
 * A device name as it is saved: trimmed, single-line and within
 * DEVICE_NAME_MAX; undefined when nothing usable is left.
 */
export function cleanDeviceName(name: string): string | undefined {
  // Control characters are dropped: names show in one-line labels and notices.
  const cleaned = [...name].filter((char) => char >= " " && char !== "\u007f").join("").trim().slice(0, DEVICE_NAME_MAX).trim();
  return cleaned || undefined;
}

// Name of the device a session runs on: no host = this device, otherwise the
// matching device (or the raw host when it is not in the list).
export function deviceNameFor(devices: Device[], host?: string): string {
  if (host) return deviceForHost(devices, host)?.name ?? host;
  return devices.find((d) => d.id === THIS_MAC.id)?.name ?? THIS_MAC.name;
}

/** The device a tile's notices name, with its host for the OS logo ("" for this Mac). */
export function noticeDeviceFor(devices: Device[], host?: string): NoticeDevice {
  return { name: deviceNameFor(devices, host) || "This device", host: host ?? "" };
}

export type DeviceOs ="macos" | "linux" | "windows" | "freebsd" | "unknown";

export function deviceHost(device: Device): string {
  return device.id === THIS_MAC.id ? "" : device.user ? `${device.user}@${device.host}` : device.host;
}

// True when an enabled device other than this one exists, which is what the
// remote-only tools (sync, remote desktop, forwarding) need to be useful.
export function hasRemoteDevice(devices: Device[]): boolean {
  return devices.some((device) => device.id !== THIS_MAC.id && !device.disabled);
}

export function deviceForHost(devices: Device[], host?: string): Device | undefined {
  return devices.find((device) => host ? deviceHost(device) === host || device.host === host : device.id === THIS_MAC.id);
}
