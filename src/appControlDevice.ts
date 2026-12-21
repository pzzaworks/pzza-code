import { registerAppControlHandler, registerAppControlState } from "./appControlRuntime";
import { useStore } from "./state/store";
import { THIS_MAC, deviceHost } from "./devices";
import { useProjectSyncPreferences, updateProjectSyncPreferences, projectSyncSnapshot, startProjectOperation, cancelProjectOperation } from "./state/projectSync";
import { useForwardConfig, updateForwardConfig, reconcileSelectedForwarding } from "./panels/PortsMenu";
import { configureRemoteDesktop, openSaved, useRdpConnection } from "./panels/RdpMenu";
import { setupPhaseFor, useRdpRequirements } from "./state/rdpRequirements";
import { useSetup } from "./state/setup";
import { useQuickChatPreferences, useQuickChatView } from "./panels/QuickChat";
import { sessionAgent, validAgentAccount } from "../server/lib/session-agents.js";
import { useUpdates } from "./state/updates";
import { POWER_SUPPORTED, usePower, type KeepAwake } from "./state/power";
import { DEFAULT_MIN_PORT, DEFAULT_SKIP, forwardScan } from "./forward";
import { fetchForwardState, setForwardEnabled, type DeviceClonePolicy, type RepoSyncOptions, type SyncOptions } from "./serverApi";
import { projectSettings } from "./projectSettings";
import { HAS_TAURI } from "./tauriEnv";
import { isDeviceHubTab, useDeviceHub } from "./state/deviceHub";
import { LIVE_INTERVALS, useDeviceHubPrefs, type DeviceHubPrefs } from "./state/deviceHubPrefs";

const tasks = new Map<string, { id: string; status: "running" | "complete" | "failed"; error?: string }>();
function startTask(name: string, work: () => Promise<unknown>) {
  if (tasks.get(name)?.status === "running") throw new Error("This device operation is already running.");
  const id = crypto.randomUUID();
  tasks.set(name, { id, status: "running" });
  void work().then(() => tasks.set(name, { id, status: "complete" })).catch((error: unknown) => tasks.set(name, { id, status: "failed", error: error instanceof Error ? error.message : "Device operation failed." }));
  return { accepted: true, operation: tasks.get(name) };
}

function device(id: string) {
  const found = useStore.getState().activeDevices.find(value => value.id === id);
  if (!found) throw new Error("The selected device is not configured in this window.");
  return found;
}
function syncPreferences() {
  const value = useProjectSyncPreferences.getState();
  return { ...value, options: { ...value.options,
    repos: Object.entries(value.options.repos).map(([id, option]) => ({ id, ...option })),
    deviceClone: Object.entries(value.options.deviceClone).map(([deviceId, mode]) => ({ deviceId, mode })) } };
}
function configureSync(args: Readonly<Record<string, unknown>>) {
  const current = useProjectSyncPreferences.getState();
  const devicesOff = args.devicesOff === undefined ? current.devicesOff : args.devicesOff as string[];
  const configured = (id: string) => useStore.getState().devices.some(value => value.id === id);
  for (const id of devicesOff) if (!configured(id)) throw new Error("The selected device is not configured in this window.");
  const raw = args.options as (Partial<Omit<SyncOptions, "repos" | "deviceClone">> & { repos?: ({ id: string } & RepoSyncOptions)[]; deviceClone?: { deviceId: string; mode: DeviceClonePolicy }[] }) | undefined;
  for (const id of [...(raw?.deviceClone ?? []).map(entry => entry.deviceId), ...(raw?.repos ?? []).flatMap(repo => repo.copyTo ?? [])]) {
    if (!configured(id)) throw new Error("The selected device is not configured in this window.");
  }
  // Keys are validated by the schema; the settings normalizer drops what Sync would not accept.
  const options: SyncOptions = projectSettings({ ...current.options, ...raw,
    repos: raw?.repos ? Object.fromEntries(raw.repos.map(({ id, ...value }) => [id, value])) : current.options.repos,
    deviceClone: raw?.deviceClone ? Object.fromEntries(raw.deviceClone.map(({ deviceId, mode }) => [deviceId, mode])) : current.options.deviceClone }, current.options);
  const activity = projectSyncSnapshot();
  if (activity.syncing || activity.operation?.status === "running") throw new Error("Wait for the current project operation before changing sync preferences.");
  updateProjectSyncPreferences({ root: typeof args.root === "string" ? args.root : current.root, options, devicesOff });
  return syncPreferences();
}
function forwardingConfig() {
  const config = useForwardConfig.getState();
  const serverId = config.serverId || useStore.getState().activeDevices.find(value => value.id !== THIS_MAC.id)?.id || THIS_MAC.id;
  return { ...config, serverId };
}
async function forwarding(reconcile = false) {
  const config = forwardingConfig();
  if (!HAS_TAURI) return { ...config, operation: tasks.get("forwarding"), status: await fetchForwardState() };
  if (config.clientId !== THIS_MAC.id) throw new Error("Forwarding can only be received by this app's device.");
  const host = deviceHost(device(config.serverId));
  if (!host) return { ...config, operation: tasks.get("forwarding"), status: null };
  return { ...config, operation: tasks.get("forwarding"), status: reconcile ? await reconcileSelectedForwarding(host, config.enabled) : await forwardScan(host, DEFAULT_SKIP, DEFAULT_MIN_PORT) };
}
/** Sets the forwarding source, receiver and switch, moving real forwards over (the Settings device pages use it too). */
export async function configureForwarding(args: Readonly<Record<string, unknown>>) {
  const previous = forwardingConfig();
  const next = { ...previous, ...args } as typeof previous;
  device(next.serverId); device(next.clientId);
  if (next.clientId !== THIS_MAC.id || next.serverId === THIS_MAC.id) throw new Error("Choose a remote source and this device as receiver.");
  if (!HAS_TAURI) {
    if (next.serverId !== previous.serverId || next.clientId !== previous.clientId) throw new Error("Choose forwarding devices in the desktop app.");
    await setForwardEnabled(next.enabled);
  } else {
    let oldHost = "";
    if (previous.serverId !== next.serverId && previous.clientId === THIS_MAC.id) {
      const oldDevice = useStore.getState().devices.find(value => value.id === previous.serverId);
      oldHost = oldDevice ? deviceHost(oldDevice) : "";
      if (oldHost) await reconcileSelectedForwarding(oldHost, false);
    }
    try {
      const status = await reconcileSelectedForwarding(deviceHost(device(next.serverId)), next.enabled);
      updateForwardConfig(next);
      return { ...next, status };
    } catch (error) {
      if (oldHost && previous.enabled) {
        try { await reconcileSelectedForwarding(oldHost, true); }
        catch { throw new Error("The new forwarding source failed and the previous connection could not be restored. Reconcile forwarding after checking SSH access."); }
      }
      throw error;
    }
  }
  updateForwardConfig(next);
  return forwarding();
}
function remoteDesktop() {
  const { serverId, busy } = useRdpConnection.getState();
  const config = useStore.getState().deviceRdp[serverId];
  const device = useRdpRequirements.getState();
  // What opening still needs: the viewer here and Remote Login on the server (null until checked).
  const requirements = { viewer: useSetup.getState().status ? !!useSetup.getState().status?.freerdp : null, remoteLogin: device.serverId === serverId ? device.status : null, setup: setupPhaseFor(device, serverId) };
  return { serverId, busy, operation: tasks.get("remoteDesktop"), supported: HAS_TAURI, user: config?.user, port: config?.port, mode: config?.mode, requirements };
}
function quickChat() {
  const { defaults, notice } = useQuickChatPreferences.getState();
  return { defaults, notice, ...useQuickChatView.getState() };
}
function updates() {
  const { status, autoUpdate } = useUpdates.getState();
  return { supported: HAS_TAURI, autoUpdate, status: status.kind, ...("update" in status ? { version: status.update.version, currentVersion: status.update.currentVersion, date: status.update.date } : {}), ...("pct" in status ? { progress: status.pct } : {}), ...("msg" in status ? { error: status.msg } : {}) };
}
function desktopUpdates() { if (!HAS_TAURI) throw new Error("App updates are available in the desktop app."); }
function power() {
  const { enabled, onBattery, status } = usePower.getState();
  return { supported: POWER_SUPPORTED, keepAwake: enabled, onBattery, ...(status ? { helper: status.helper, awake: status.awake, lid: status.lid, paused: status.paused, error: status.error } : {}) };
}
async function configurePower(args: Readonly<Record<string, unknown>>) {
  if (!POWER_SUPPORTED) throw new Error("Keeping the Mac awake is available in the macOS desktop app.");
  const patch: Partial<KeepAwake> = {};
  if (typeof args.keepAwake === "boolean") patch.enabled = args.keepAwake;
  if (typeof args.onBattery === "boolean") patch.onBattery = args.onBattery;
  await usePower.getState().setKeepAwake(patch);
  return power();
}
// The Devices hub: what is open, and what it may fetch (no stats themselves).
function deviceHub() {
  const { open, deviceId, tab } = useDeviceHub.getState();
  const { liveStats, menuMeters, interval, pausedDevices, docker } = useDeviceHubPrefs.getState();
  return { open, deviceId, tab, prefs: { liveStats, menuMeters, interval, pausedDevices, docker } };
}
function openDeviceHub(args: Readonly<Record<string, unknown>>) {
  if (args.tab !== undefined && !isDeviceHubTab(args.tab)) throw new Error("Choose a Devices hub tab: overview, sessions, monitor, processes, docker or files.");
  if (typeof args.deviceId === "string") device(args.deviceId);
  useDeviceHub.getState().openHub(typeof args.deviceId === "string" ? args.deviceId : undefined, isDeviceHubTab(args.tab) ? args.tab : undefined);
  return deviceHub();
}
function configureDeviceHub(args: Readonly<Record<string, unknown>>) {
  const patch: Partial<DeviceHubPrefs> = {};
  if (typeof args.liveStats === "boolean") patch.liveStats = args.liveStats;
  if (typeof args.menuMeters === "boolean") patch.menuMeters = args.menuMeters;
  if (typeof args.docker === "boolean") patch.docker = args.docker;
  if (args.interval !== undefined) {
    const interval = LIVE_INTERVALS.find(value => value === args.interval);
    if (interval === undefined) throw new Error(`Choose a refresh interval of ${LIVE_INTERVALS.join(", ")} ms.`);
    patch.interval = interval;
  }
  if (Array.isArray(args.pausedDevices)) {
    const ids = args.pausedDevices as string[];
    const configured = useStore.getState().devices;
    if (ids.some(id => !configured.some(value => value.id === id))) throw new Error("The selected device is not configured in this window.");
    patch.pausedDevices = ids;
  }
  useDeviceHubPrefs.getState().update(patch);
  return deviceHub().prefs;
}
export function initDeviceAppControlHandlers(): () => void {
  const handlers: Record<string, (args: Readonly<Record<string, unknown>>) => unknown | Promise<unknown>> = {
    get_sync_preferences: syncPreferences, configure_sync: configureSync, get_sync_state: projectSyncSnapshot,
    scan_projects: () => startProjectOperation("scan"), sync_projects: () => startProjectOperation("sync"), cancel_sync: cancelProjectOperation,
    get_forwarding: () => forwarding(), configure_forwarding: args => startTask("forwarding", () => configureForwarding(args)), reconcile_forwarding: () => startTask("forwarding", () => forwarding(true)),
    get_remote_desktop: remoteDesktop,
    configure_remote_desktop: args => { configureRemoteDesktop(String(args.serverId), typeof args.user === "string" ? args.user : undefined); return remoteDesktop(); },
    open_remote_desktop: () => startTask("remoteDesktop", async () => { if (!await openSaved()) throw new Error("Remote desktop could not be opened. Check the saved device and SSH connection."); }),
    get_quick_chat: quickChat,
    configure_quick_chat: args => {
      if (typeof args.deviceId === "string") device(args.deviceId);
      const { defaults, update } = useQuickChatPreferences.getState();
      const change: Partial<typeof defaults> = {};
      if (typeof args.deviceId === "string" && args.deviceId !== defaults.deviceId) change.deviceId = args.deviceId;
      const agent = sessionAgent(typeof args.agent === "string" ? args.agent : defaults.agent);
      if (agent && agent.id !== defaults.agent) change.agent = agent.id;
      // Another device or agent follows its sessions' account again, as the settings do.
      if (change.deviceId !== undefined || change.agent !== undefined) change.account = undefined;
      if (typeof args.account === "string" && args.account !== "auto") {
        if (args.account && !validAgentAccount(agent, args.account)) throw new Error(`Choose one of ${agent?.label ?? "the agent"}'s account folders, empty for the default account or auto.`);
        change.account = args.account;
      } else if (args.account === "auto") change.account = undefined;
      update(change);
      return quickChat();
    },
    open_quick_chat: () => { useQuickChatView.setState({ open: true }); return quickChat(); },
    close_quick_chat: () => { useQuickChatView.setState({ open: false }); return quickChat(); },
    get_power: power, configure_power: configurePower,
    get_updates: updates,
    configure_updates: args => { desktopUpdates(); useUpdates.getState().setAutoUpdate(args.autoUpdate === true); return updates(); },
    check_updates: () => { desktopUpdates(); void useUpdates.getState().check(true, false); return updates(); },
    install_update: args => { desktopUpdates(); const status = useUpdates.getState().status; if (status.kind !== "available" || status.update.version !== args.version) throw new Error("Check updates and select the exact available version before installing."); void useUpdates.getState().install(); return updates(); },
    open_device_hub: openDeviceHub, configure_device_hub: configureDeviceHub,
  };
  const cleanups = Object.entries(handlers).map(([action, handler]) => registerAppControlHandler(action, handler));
  cleanups.push(registerAppControlState("deviceHub", deviceHub));
  cleanups.push(registerAppControlState("devices", () => ({ sync: syncPreferences(), syncActivity: projectSyncSnapshot(), forwarding: forwardingConfig(), remoteDesktop: remoteDesktop(), quickChat: quickChat(), updates: updates(), power: power() })));
  return () => { for (const cleanup of cleanups) cleanup(); };
}
