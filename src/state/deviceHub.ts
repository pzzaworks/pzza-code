import { create } from "zustand";
import { THIS_MAC } from "../devices";

// Which device and view the Devices hub window shows. Opened from the top
// bar's Devices menu, Settings > Devices, the command palette and app control.

export const DEVICE_HUB_TABS = ["overview", "sessions", "monitor", "processes", "docker", "files"] as const;
export type DeviceHubTab = typeof DEVICE_HUB_TABS[number];

export const DEVICE_HUB_TAB_LABELS: Record<DeviceHubTab, string> = {
  overview: "Overview",
  sessions: "Sessions",
  monitor: "Monitor",
  processes: "Processes",
  docker: "Docker",
  files: "Files",
};

export const isDeviceHubTab = (value: unknown): value is DeviceHubTab =>
  typeof value === "string" && (DEVICE_HUB_TABS as readonly string[]).includes(value);

interface DeviceHubState {
  open: boolean;
  deviceId: string;
  tab: DeviceHubTab;
  /** Opens the hub, keeping the current device or tab when one is not given. */
  openHub: (deviceId?: string, tab?: DeviceHubTab) => void;
  closeHub: () => void;
  setDevice: (deviceId: string) => void;
  setTab: (tab: DeviceHubTab) => void;
}

export const useDeviceHub = create<DeviceHubState>((set) => ({
  open: false,
  deviceId: THIS_MAC.id,
  tab: "overview",
  openHub: (deviceId, tab) => set((state) => ({ open: true, deviceId: deviceId ?? state.deviceId, tab: tab ?? state.tab })),
  closeHub: () => set({ open: false }),
  setDevice: (deviceId) => set({ deviceId }),
  setTab: (tab) => set({ tab }),
}));
