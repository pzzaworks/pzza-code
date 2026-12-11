import { create } from "zustand";
import { deviceHost, THIS_MAC, type Device } from "../devices";

// App window control from other devices. An MCP server talks to the agent of
// the device it runs on, so this window also registers with the agent of
// every device the user allowed (through this device's agent, over SSH).
//
// A grant maps a device ID to the SSH target it was allowed for: a device
// that later points somewhere else is not trusted at its new address.
const GRANTS_KEY = "pzza.mcp.devices";
export const GRANTS_EVENT = "pzza:mcp-devices-changed";

export type DeviceControlGrants = Readonly<Record<string, string>>;

export function readDeviceControlGrants(): DeviceControlGrants {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(GRANTS_KEY) ?? "{}");
    if (!value || typeof value !== "object" || Array.isArray(value)) return {};
    return Object.fromEntries(Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === "string" && entry[1] !== ""));
  } catch { return {}; }
}

/** Saves the grants and tells this window; throws when storage is unavailable. */
export function writeDeviceControlGrants(grants: DeviceControlGrants): void {
  localStorage.setItem(GRANTS_KEY, JSON.stringify(grants));
  window.dispatchEvent(new CustomEvent(GRANTS_EVENT));
}

/** Whether `device` is allowed to control this window right now. */
export function deviceControlAllowed(device: Device, grants: DeviceControlGrants): boolean {
  return device.id !== THIS_MAC.id && !device.disabled && grants[device.id] === deviceHost(device);
}

/** The grants that still match a configured device at the same address; a removed device's grant goes. */
export function currentDeviceControlGrants(devices: readonly Device[], grants: DeviceControlGrants): DeviceControlGrants {
  return Object.fromEntries(Object.entries(grants).filter(([id, host]) => devices.some(device => device.id === id && id !== THIS_MAC.id && deviceHost(device) === host)));
}

export type AppControlLink =
  | { state: "connecting" }
  | { state: "connected" }
  | { state: "failed"; detail: string };

interface AppControlLinks {
  /** Per allowed device ID: how this window's link to its agent is doing. */
  links: Readonly<Record<string, AppControlLink>>;
  setLink(deviceId: string, link: AppControlLink | null): void;
}

export const useAppControlLinks = create<AppControlLinks>(set => ({
  links: {},
  setLink(deviceId, link) {
    set(state => {
      const links = { ...state.links };
      if (link) links[deviceId] = link;
      else delete links[deviceId];
      return { links };
    });
  },
}));
