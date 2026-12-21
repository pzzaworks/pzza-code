import { SESSION_AGENT_IDS } from "./session-agents.js";

// The Devices hub's tabs, as in src/state/deviceHub.ts (server/test/app-control-device.test.js keeps them equal).
export const DEVICE_HUB_TABS = ["overview", "sessions", "monitor", "processes", "docker", "files"];

const text = (maxLength = 128) => ({ type: "string", minLength: 1, maxLength, pattern: "^[^\\u0000-\\u001f\\u007f]+$" });
const boolean = { type: "boolean" };
const list = (items, maxItems = 64) => ({ type: "array", items, maxItems });
const command = (description, properties = {}, required = []) => ({ description, type: "object", properties, required, additionalProperties: false });
const repo = command("Repository sync choices. copyTo lists the device IDs this project is cloned onto when missing there, even when the device takes only chosen projects.", { id: text(512), enabled: boolean, env: boolean, copyTo: { ...list(text(), 64), uniqueItems: true } }, ["id", "enabled", "env"]);
const deviceClone = command("Which missing projects a device receives: every project (all, the default) or only the ones chosen for it in copyTo (chosen).", { deviceId: text(), mode: { type: "string", enum: ["all", "chosen"] } }, ["deviceId", "mode"]);
export const DEVICE_APP_COMMANDS = {
  get_sync_preferences: command("Read the saved project root, sync options and excluded devices used by Settings."),
  configure_sync: command("Update explicit saved sync choices and the matching Settings controls. Does not begin a sync.", {
    root: { ...text(4096), pattern: "^~(?:/[^\\u0000-\\u001f\\u007f]*)?$" }, devicesOff: list(text()),
    options: command("Sync options", { cloneMissing: boolean, switchToDefault: boolean, stashDirty: boolean, syncEnvs: boolean, envExclude: list(text(512), 128), repos: list(repo, 2048), deviceClone: list(deviceClone) }),
  }),
  get_sync_state: command("Read the current scan (with each device's git and GitHub CLI access), sync result and accepted operation status."),
  scan_projects: command("Start a scan using saved Settings and managed devices. Returns accepted/running; poll get_sync_state."),
  sync_projects: command("Start sync with the reviewed scan and saved Settings. May clone repositories, stash edits, switch branches and copy environment files when enabled. Returns accepted/running; poll get_sync_state."),
  cancel_sync: command("Request cancellation of the current sync while preserving the repository operation already in progress."),
  get_forwarding: command("Read saved source/receiver choices and currently forwarded ports."),
  configure_forwarding: command("Set the source, local receiver and enabled state, start reconciling its real SSH forwards. Returns accepted/running; poll get_forwarding.", { serverId: text(), clientId: text(), enabled: boolean }),
  reconcile_forwarding: command("Reconcile the selected source's ports with saved forwarding settings. Returns accepted/running; poll get_forwarding."),
  get_remote_desktop: command("Read the saved remote desktop destination and non-secret connection status."),
  configure_remote_desktop: command("Select an existing remote device and optionally its desktop account. Passwords stay in the system keychain.", { serverId: text(), user: { ...text(64), pattern: "^[A-Za-z_][A-Za-z0-9_-]{0,63}$" } }, ["serverId"]),
  open_remote_desktop: command("Open the saved SSH-tunneled desktop connection using its system keychain credentials. Returns accepted/running; poll get_remote_desktop."),
  get_quick_chat: command("Read Quick Chat defaults, open state and session metadata without terminal output."),
  configure_quick_chat: command("Update the saved device, profile and account for the next Quick Chat launch. account is for Claude Code and Codex: auto follows the account the agent's sessions on the device use, empty is the default account, an absolute account folder from list_accounts picks that one; changing the device or agent goes back to auto.", { deviceId: text(), agent: { type: "string", enum: [...SESSION_AGENT_IDS] }, account: { type: "string", maxLength: 160, pattern: "^(?:auto|/[A-Za-z0-9_@%+:,./-]+)?$" } }),
  open_quick_chat: command("Show the existing Quick Chat panel. Returns its current opening or ready state; hiding never terminates it."),
  close_quick_chat: command("Hide Quick Chat while keeping its conversation running."),
  get_updates: command("Read update availability and download/install progress."),
  configure_updates: command("Set automatic updates. Enabling can install an update already waiting, matching Settings behavior.", { autoUpdate: boolean }, ["autoUpdate"]),
  get_power: command("Read the Keep agents running setting and what is held now: idle sleep, sleep on lid close (needs the helper approved in Settings), and any pause reason."),
  configure_power: command("Set Keep agents running (the Mac does not sleep while the app is open) and whether it also holds on battery, matching Settings. Turning either on asks the user to confirm. Setting up the lid-close helper is only done from Settings.", { keepAwake: boolean, onBattery: boolean }),
  check_updates: command("Check for a signed app update without installing it. Returns running state; poll get_updates."),
  install_update: command("Begin installing the exact previously checked version. Returns running state; poll get_updates. Does not restart the app.", { version: text(80) }, ["version"]),
  open_device_hub: command("Open the Devices hub window, optionally on a configured device (from get_state devices) and tab. Keeps the current device or tab when one is omitted. get_state runtime.deviceHub shows what is open.", { deviceId: text(), tab: { type: "string", enum: [...DEVICE_HUB_TABS] } }),
  configure_device_hub: command("Change what the Devices hub and the top bar's Devices menu may fetch: liveStats (master switch), menuMeters (meters in the Devices menu), interval (refresh in ms: 1000, 2500, 5000 or 10000), pausedDevices (device IDs whose live stats are off; replaces the list) and docker (whether the Docker view loads). Nothing polls in the background either way. Returns the saved preferences.", {
    liveStats: boolean, menuMeters: boolean, interval: { type: "integer", minimum: 1000, maximum: 10000 }, pausedDevices: { ...list(text(), 64), uniqueItems: true }, docker: boolean,
  }),
};
