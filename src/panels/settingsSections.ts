import { DICTATION_SUPPORTED } from "../state/dictation";
import { POWER_SUPPORTED } from "../state/power";
import { PERMISSIONS_SUPPORTED } from "../state/permissions";

// The General settings pages. The pages themselves (SettingsMenu) load with
// Settings; Settings' navigation, the command palette and app control only
// need the list.
export const generalSections = [
  { id: "appearance", label: "Appearance" },
  { id: "workspaces", label: "Workspaces" },
  { id: "bars", label: "Menu buttons" },
  { id: "terminal", label: "Terminal" },
  { id: "prompts", label: "Saved prompts" },
  ...(DICTATION_SUPPORTED ? [{ id: "dictation" as const, label: "Dictation" }] : []),
  ...(POWER_SUPPORTED ? [{ id: "power" as const, label: "Power" }] : []),
] as const;
export type GeneralSection = "appearance" | "workspaces" | "bars" | "terminal" | "prompts" | "dictation" | "power";

// The Security settings pages: what PzzaCode needs on this machine, one page
// per group. The permission pages exist only where macOS permissions do; the
// default editor page only where the app can change default apps, which
// Settings checks when Security opens. This device's health lives on its
// own page under Settings > Devices.
export const securitySections = [
  { id: "tools", label: "Tools" },
  ...(PERMISSIONS_SUPPORTED ? [{ id: "permissions" as const, label: "Permissions" }, { id: "tmux" as const, label: "tmux permissions" }] : []),
  ...(PERMISSIONS_SUPPORTED ? [{ id: "editor" as const, label: "Default editor" }] : []),
] as const;
export type SecuritySection = "tools" | "permissions" | "tmux" | "editor";

// Settings > Devices: All devices, a page per device, Project sync and Live
// stats. A device page is the section `device:<id>`. The older device ids
// still open the right place: ports opens the forwarding source's page at
// Port forwarding, remote the saved remote desktop server's page at Remote
// desktop, device-health This Device's page at Setup & health.
export const DEVICE_LINK_SECTIONS = ["devices", "live-stats", "sync", "ports", "remote", "device-health"] as const;
export type DeviceLinkSection = typeof DEVICE_LINK_SECTIONS[number];
export type DevicePageSection = `device:${string}`;

export const devicePageSection = (deviceId: string): DevicePageSection => `device:${deviceId}`;
export const devicePageId = (section: string): string | null => (section.startsWith("device:") ? section.slice("device:".length) : null);

/** A section that opens somewhere under Settings > Devices. */
export const isDeviceSection = (value: unknown): value is DeviceLinkSection | DevicePageSection =>
  typeof value === "string" && ((DEVICE_LINK_SECTIONS as readonly string[]).includes(value) || value.startsWith("device:"));

/** Where a device page should scroll to when a deep link opens it. */
export type DeviceFocus = "ports" | "remote" | "health";

// Project sync's two views, switched in the page header.
export const syncSections = [
  { id: "repositories", label: "Repositories" },
  { id: "preferences", label: "Preferences" },
] as const;
export type SyncSection = typeof syncSections[number]["id"];
