import { registerAppControlHandler, registerAppControlState, setAppControlMenu, afterAppControlReport } from "./appControlRuntime";
import { DICTATION_AWAITING_APPROVAL, DICTATION_SUPPORTED, useDictation } from "./state/dictation";
import { hasPendingPermission } from "./state/permissionPrompts";
import { redactTerminalOutput } from "./appControlTerminal";
import { isDictationLanguage } from "./dictationLanguages";
import { isSupportedLanguage } from "./supportedLanguages";
import { SOUND_KINDS, VOICES, type SoundKind, type Voice } from "./sound/soundRules";
import { configureSounds, useSounds } from "./sound/sounds";
import { useNotifications, NOTIFICATION_EVENTS, type NotificationCategory, type NotificationEvent } from "./state/notifications";
import { requestDesktopAlerts } from "./desktopNotifications";
import { openNotice } from "./panels/noticeActions";
import { confirmAction, type ConfirmationOptions } from "./ui/ConfirmDialog";
import { hasUnsavedWork } from "./state/unsavedWork";
import { isSessionTile, useStore } from "./state/store";
import { createSessionInApp, useSessionCreation, type SessionCreationInput } from "./sessionActions";
import { sessionAgent, validAgentAccount } from "../server/lib/session-agents.js";
import { HAS_TAURI } from "./tauriEnv";
import { relaunchApp } from "./updater";
import { useUpdates } from "./state/updates";
import { ALL_WORKSPACE_ID, normalizeWorkspaces, tileWorkspaceId } from "./workspaces";
import { deleteWorkspaceSnapshot, relaunchWorkspaceSnapshot, renameWorkspaceSnapshot, saveWorkspaceSnapshot, snapshotSummaries, useWorkspaceSnapshots } from "./state/workspaceSnapshots";
import { usePrompts } from "./state/prompts";
import { usePower } from "./state/power";
import { openTilePullRequest, reviewTileChanges, tileGitStatus } from "./tileGit";
import { configureSyncConfirmation, syncProjectsConfirmation, terminateSessionConfirmation } from "./appControlConfirmations";
import { useProjectSyncPreferences } from "./state/projectSync";
import { deviceForHost, deviceNameFor } from "./devices";
import { killSession } from "./serverApi";
import { hasUnsavedEditors } from "./editorChanges";
import { sessionConnection } from "./connection";

function dictationState() {
  const state = useDictation.getState();
  const recording = state.recording;
  return { supported: DICTATION_SUPPORTED, enabled: state.enabled, language: state.language, inputDevice: state.inputDevice,
    inputDevices: state.inputDevices, inputDevicesLoading: state.inputDevicesLoading, inputDevicesFailed: Boolean(state.inputDevicesError),
    model: state.model, downloadedBytes: state.downloadedBytes, totalBytes: state.totalBytes, warming: state.warming, failed: Boolean(state.error),
    recording: recording ? { tileId: recording.tileId, phase: recording.phase, level: recording.level, processing: recording.processing, failed: Boolean(recording.error) } : null };
}
function notificationState() {
  const state = useNotifications.getState();
  return { total: state.items.length, unread: state.items.filter(item => !item.read).length, preferences: state.preferences, events: NOTIFICATION_EVENTS };
}
function requireSnapshot(id: unknown) {
  if (!useWorkspaceSnapshots.getState().snapshots.some(snapshot => snapshot.id === id)) throw new Error("Unknown snapshot. Read get_state runtime.snapshots for their IDs.");
}
function requireDictation() {
  if (!DICTATION_SUPPORTED) throw new Error("Voice input requires the macOS desktop app.");
  return useDictation.getState();
}

// The transport calls this before the synchronous command reducer. These
// actions must not bypass the same local decisions required by the visible UI.
// `origin` names the other device whose tools sent the command, if any, and
// `ask` shows the question.
export async function confirmAppControlAction(action: string, args: Readonly<Record<string, unknown>>, origin?: string, ask: (options: ConfirmationOptions) => Promise<boolean> = confirmAction): Promise<boolean> {
  const state = useStore.getState();
  let options: ConfirmationOptions | undefined;
  if (action === "delete_workspace") {
    const workspace = state.workspaces.find(item => item.id === args.workspaceId);
    const remaining = state.workspaces.filter(item => item !== workspace);
    const heir = normalizeWorkspaces(remaining, state.defaultWorkspaceId);
    // The last workspace cannot be deleted: the command refuses it unasked.
    if (workspace && remaining.length) options = { title: "Delete workspace?", message: `Delete ${workspace.name}? Its sessions will move to ${heir.workspaces.find(item => item.id === heir.defaultWorkspaceId)?.name} and keep running.`, confirmLabel: "Delete workspace", danger: true };
  } else if (action === "remove_device") {
    const device = state.devices.find(item => item.id === args.deviceId);
    if (device) options = { title: "Remove device?", message: `Remove ${device.name} from this app?`, note: "The machine and its sessions are not deleted.", confirmLabel: "Remove device", danger: true };
  } else if (action === "terminate_tile") {
    // A file tile has nothing to terminate; its handler refuses it unasked.
    const tile = state.tiles.filter(isSessionTile).find(item => item.id === args.tileId);
    if (tile) options = { title: "Terminate session?", message: `Stop ${state.tileTitles[tile.id] ?? tile.name}?`, note: "Its tiles close and running processes are terminated.", confirmLabel: "Terminate", danger: true };
  } else if (action === "terminate_session") {
    // Always asked, open in a tile or not: this is how a device's own tool ends a session.
    const host = typeof args.host === "string" ? args.host : "";
    options = terminateSessionConfirmation({ session: String(args.session), window: typeof args.window === "number" ? args.window : undefined, device: host ? deviceNameFor(state.devices, host) || host : "this device" });
  } else if (action === "sync_projects") {
    // The Sync projects dialog's question: the toolbar asks it before every sync.
    const { root, options: sync, devicesOff } = useProjectSyncPreferences.getState();
    options = syncProjectsConfirmation({ root, options: sync, devices: state.activeDevices.filter(device => !devicesOff.includes(device.id)).map(device => device.name) });
  } else if (action === "configure_sync") {
    options = configureSyncConfirmation(useProjectSyncPreferences.getState().options, args.options);
  } else if (action === "editor_delete_file") {
    options = { title: "Delete file or folder?", message: `Permanently delete ${String(args.path)}?`, note: "A folder goes with everything inside. This cannot be undone.", confirmLabel: "Delete", danger: true };
  } else if (action === "editor_discard") {
    options = { title: "Discard editor changes?", message: "Discard unsaved changes and reload this editor from disk?", note: "This cannot be undone.", confirmLabel: "Discard changes", danger: true };
  } else if (action === "close_app" || action === "relaunch_app") {
    if (hasUnsavedWork()) throw new Error("Save or explicitly discard all editor and settings drafts before closing or restarting the app.");
    options = { title: action === "close_app" ? "Close the app?" : "Restart the app?", message: "This closes the app window.", note: "Terminal sessions keep running.", confirmLabel: action === "close_app" ? "Close app" : "Restart app" };
  } else if (action === "delete_saved_prompt") {
    // The same question as the Delete button in Settings > Prompts.
    const prompt = usePrompts.getState().prompts.find(item => item.id === args.promptId);
    if (prompt) options = { title: "Delete this prompt?", message: `“${prompt.name}” is removed from the command palette and the broadcast bar.`, confirmLabel: "Delete prompt", danger: true };
  } else if (action === "resume_agent_session" && typeof args.tileId === "string") {
    // Typing into an open tile runs a command there; a new tile needs no question.
    const tile = state.tiles.filter(isSessionTile).find(item => item.id === args.tileId);
    if (tile) options = { title: "Resume a conversation in this tile?", message: `Run the ${sessionAgent(args.agent)?.label ?? "agent"} resume command in ${state.tileTitles[tile.id] ?? tile.name}?`, rows: [{ label: "Conversation", value: String(args.sessionId) }], confirmLabel: "Resume here" };
  } else if (action === "hand_off_session") {
    // The same handoff the tile's menu offers: the original session stops afterwards.
    const tile = state.tiles.filter(isSessionTile).find(item => item.id === args.tileId);
    const host = tile ? tile.host ?? state.connection.host ?? "" : "";
    const device = args.deviceId === undefined ? deviceForHost(state.activeDevices, host) : state.activeDevices.find(item => item.id === args.deviceId);
    const agent = args.agent === undefined ? "the same agent" : args.agent === "terminal" ? "a shell" : sessionAgent(args.agent)?.label ?? "the agent";
    const carry = args.carry === "conversation" ? "The same conversation, copied into the account"
      : args.carry === "brief" ? "A handoff brief: request, conversation, plan, working tree"
        : args.carry === "none" ? "Only the work" : "The conversation, or a handoff brief for another agent";
    if (tile && device) options = {
      title: "Hand this session over?",
      message: `Hand ${state.tileTitles[tile.id] ?? tile.name} over to ${agent} on ${device.name}?`,
      rows: [
        { label: "Account", value: typeof args.account === "string" && args.account ? String(args.account) : args.account === "" ? "Default account" : "Same account folder when it is there" },
        { label: "Goes along", value: carry },
        { label: "On another device", value: "Branch, commits and uncommitted files move; its checkout is saved as a checkpoint first" },
        { label: "Original session", value: "Stops once the new one runs" },
      ],
      note: args.waitForIdle === true ? "A busy Claude Code is waited for first." : undefined,
      confirmLabel: "Hand over",
      danger: true,
    };
  } else if (action === "clear_notifications" && useNotifications.getState().items.length) {
    options = { title: "Clear notification history?", message: "Remove all notification history on this device?", note: "This cannot be undone.", confirmLabel: "Clear history", danger: true };
  } else if (action === "configure_power" && ((args.keepAwake === true && !usePower.getState().enabled) || (args.onBattery === true && !usePower.getState().onBattery))) {
    // Keeping the Mac awake costs battery and heat, so an agent cannot switch it on unasked.
    options = { title: "Keep the Mac awake?", message: "Keep the Mac from sleeping while PzzaCode is open?", rows: [{ label: "On power adapter", on: true }, { label: "On battery (down to 20%)", on: args.onBattery === true }], note: args.onBattery === true ? "Uses more battery and keeps the Mac warm." : "Keeps the Mac running and warm.", confirmLabel: "Keep awake" };
  } else if (action === "configure_appearance" && args.osc52Clipboard === true && !state.osc52Clipboard) {
    options = { title: "Allow terminal clipboard writes?", message: "Let terminal programs replace your clipboard (OSC 52)?", note: "Enable only for programs you trust.", confirmLabel: "Allow clipboard writes" };
  }
  if (!options) return true;
  // A request from a tool on another device says which device asks.
  return ask(origin ? { ...options, rows: [...(options.rows ?? []), { label: "Requested from", value: origin }] } : options);
}

export function initCoreAppControlHandlers(): () => void {
  const operations = new Map<string, { status: "running" | "completed" | "failed" }>();
  function begin(name: string, operation: () => Promise<void>) {
    if (operations.get(name)?.status === "running") throw new Error("This operation is already running. Read the app state for progress.");
    const entry = { status: "running" as "running" | "completed" | "failed" };
    operations.set(name, entry);
    void operation().then(() => { entry.status = "completed"; }, () => { entry.status = "failed"; });
    return { accepted: true, operation: name, status: entry.status };
  }
  async function nativeWindow() {
    if (!HAS_TAURI) throw new Error("Native window controls require the desktop app.");
    return (await import("@tauri-apps/api/window")).getCurrentWindow();
  }
  const handlers: Record<string, (args: Readonly<Record<string, unknown>>) => unknown> = {
    create_session: args => {
      const agent = args.agent as SessionCreationInput["agent"];
      if (agent && !sessionAgent(agent.id)?.modes.some(mode => mode.id === agent.mode)) throw new Error("Choose a mode that this agent supports.");
      if (agent?.account !== undefined && !validAgentAccount(sessionAgent(agent.id), agent.account)) throw new Error(`Choose one of ${sessionAgent(agent.id)?.label ?? "the agent"}'s account folders from list_accounts, or leave account out for the default one.`);
      const pending = createSessionInApp({ name: args.name as string, deviceId: args.deviceId as string, workspaceId: args.workspaceId as string | undefined, cwd: args.cwd as string | undefined, account: args.account as SessionCreationInput["account"], agent });
      void pending.catch(() => {});
      return { accepted: true, operation: useSessionCreation.getState().operation };
    },
    get_window: async () => {
      if (!HAS_TAURI) return { supported: false };
      const window = await nativeWindow();
      const [visible, minimized, maximized, fullscreen] = await Promise.all([window.isVisible(), window.isMinimized(), window.isMaximized(), window.isFullscreen()]);
      return { supported: true, visible, minimized, maximized, fullscreen };
    },
    configure_window: async args => {
      const window = await nativeWindow();
      if (typeof args.visible === "boolean") await (args.visible ? window.show() : window.hide());
      if (typeof args.minimized === "boolean") await (args.minimized ? window.minimize() : window.unminimize());
      if (typeof args.maximized === "boolean" && await window.isMaximized() !== args.maximized) await window.toggleMaximize();
      if (typeof args.fullscreen === "boolean") await window.setFullscreen(args.fullscreen);
      return { configured: true };
    },
    close_app: () => {
      if (!HAS_TAURI) throw new Error("Closing the app requires the desktop app.");
      if (hasUnsavedWork()) throw new Error("Save or explicitly discard all editor and settings drafts before closing the app.");
      afterAppControlReport(async () => {
        const window = await nativeWindow();
        if (!hasUnsavedWork()) { globalThis.window.dispatchEvent(new Event("pzza:quick-chat-cancel")); await window.close(); }
      });
      return { accepted: true, closing: true };
    },
    relaunch_app: () => {
      if (!HAS_TAURI) throw new Error("Relaunch requires the desktop app.");
      if (hasUnsavedWork()) throw new Error("Save or explicitly discard all editor and settings drafts before relaunching the app.");
      afterAppControlReport(async () => {
        await useUpdates.getState().prepareRestart();
        // Checked after the update, which can take a while.
        if (!hasUnsavedWork()) { window.dispatchEvent(new Event("pzza:quick-chat-cancel")); await relaunchApp(); }
      });
      return { accepted: true, relaunching: true };
    },
    // Confirmed in the app first (confirmAppControlAction), like terminate_tile,
    // but by session name: it need not be open in a tile.
    terminate_session: async args => {
      const session = String(args.session);
      const windowIndex = typeof args.window === "number" ? args.window : undefined;
      const host = typeof args.host === "string" ? args.host : "";
      const state = useStore.getState();
      const affected = state.tiles.filter(isSessionTile).filter(item => (sessionConnection(item.host, state.connection).host ?? "") === host
        && (item.session ?? item.name) === session && (windowIndex === undefined || item.window === windowIndex));
      if (hasUnsavedEditors(affected.map(item => item.id))) throw new Error("Save or explicitly discard affected editor buffers before terminating this session.");
      await killSession(session, windowIndex, host);
      for (const item of affected) useStore.getState().closeTile(item.id);
      return { terminated: true, closedTiles: affected.map(item => item.id) };
    },
    auto_arrange: args => {
      const state = useStore.getState();
      const workspaceId = typeof args.workspaceId === "string" ? args.workspaceId : state.activeWorkspaceId;
      if (workspaceId !== ALL_WORKSPACE_ID && !state.workspaces.some(workspace => workspace.id === workspaceId)) throw new Error("Choose an existing workspace or All.");
      return { workspaceId, clearedSizes: state.autoArrange(workspaceId), columns: "auto" };
    },
    open_menu: args => { setAppControlMenu(args.menu as string, args.open as boolean); return { menu: args.menu, open: args.open }; },
    get_dictation: dictationState,
    configure_dictation: args => {
      const state = requireDictation();
      if (args.language !== undefined && !isDictationLanguage(args.language)) throw new Error("Unsupported voice input language.");
      if (args.inputDeviceId !== undefined && state.recording) throw new Error("Stop recording before changing microphone input.");
      if (args.inputDeviceId && !state.inputDevices.some(device => device.id === args.inputDeviceId)) throw new Error("Refresh microphone inputs and choose an available input ID.");
      if (isDictationLanguage(args.language)) state.setLanguage(args.language);
      if (typeof args.inputDeviceId === "string") state.setInputDevice(args.inputDeviceId || null);
      if (typeof args.enabled === "boolean") state.setEnabled(args.enabled);
      return dictationState();
    },
    refresh_dictation_inputs: () => {
      const state = requireDictation();
      return begin("dictation_inputs", async () => { await state.refreshInputDevices(); if (useDictation.getState().inputDevicesError) throw new Error("Microphone discovery failed."); });
    },
    download_dictation_model: args => {
      const state = requireDictation();
      if (state.recording) throw new Error("Stop recording before replacing the voice model.");
      return begin("dictation_download", async () => { await state.download(args.replace === true); if (useDictation.getState().model === "error") throw new Error("Voice model download failed."); });
    },
    start_dictation: args => {
      const state = requireDictation();
      const store = useStore.getState();
      const tile = store.tiles.filter(isSessionTile).find(value => value.id === args.tileId);
      if (!tile) throw new Error("The requested session tile is not open.");
      if (!state.enabled || state.model !== "ready") throw new Error("Enable voice input and install its model before recording.");
      if (state.recording) throw new Error("Stop or cancel the current recording before starting another.");
      // Dictated words would reach the prompt, where a digit or "y" can answer it.
      if (hasPendingPermission(tile.id)) throw new Error(DICTATION_AWAITING_APPROVAL);
      store.setWorkspace(tileWorkspaceId(store, tile));
      store.unhideTile(tile.id); store.setActive(tile.id);
      return begin("dictation_start", async () => { await state.start(tile.id); if (useDictation.getState().recording?.phase === "error") throw new Error("Voice input could not start."); });
    },
    stop_dictation: () => { const state = requireDictation(); return begin("dictation_stop", () => state.stop()); },
    cancel_dictation: () => { const state = requireDictation(); return begin("dictation_cancel", () => state.cancel()); },
    get_notifications: args => {
      const state = useNotifications.getState();
      const items = state.items.filter(item => (!args.unreadOnly || !item.read) && (!args.category || item.category === args.category));
      return { ...notificationState(), items: items.slice(0, args.limit as number | undefined ?? 30).map(({ id, category, event, title, body, createdAt, read, target }) => ({ id, category, event, title: redactTerminalOutput(title).text, body: redactTerminalOutput(body).text, createdAt, read, target })) };
    },
    configure_notifications: args => {
      const state = useNotifications.getState();
      const patch: Partial<typeof state.preferences> = {};
      if (typeof args.enabled === "boolean") patch.enabled = args.enabled;
      if (typeof args.desktop === "boolean") patch.desktop = args.desktop;
      if (typeof args.mutedUntil === "number") patch.mutedUntil = args.mutedUntil;
      if (Array.isArray(args.categories)) {
        const rows = args.categories as { category: NotificationCategory; enabled: boolean }[];
        if (new Set(rows.map(row => row.category)).size !== rows.length) throw new Error("Notification categories must be unique.");
        patch.categories = { ...state.preferences.categories, ...Object.fromEntries(rows.map(row => [row.category, row.enabled])) };
      }
      if (Array.isArray(args.events)) {
        const rows = args.events as { event: string; enabled: boolean }[];
        if (rows.some(row => !Object.hasOwn(NOTIFICATION_EVENTS, row.event)) || new Set(rows.map(row => row.event)).size !== rows.length) throw new Error("Choose unique, supported notification event names.");
        patch.events = { ...state.preferences.events, ...Object.fromEntries(rows.map(row => [row.event as NotificationEvent, row.enabled])) };
      }
      if (operations.get("notification_permission")?.status === "running") throw new Error("Wait for the pending notification permission request.");
      if (patch.desktop === true && !state.preferences.desktop) return begin("notification_permission", async () => {
        if (!await requestDesktopAlerts()) throw new Error("System notification permission was not granted.");
        useNotifications.getState().configure(patch);
      });
      state.configure(patch);
      return notificationState();
    },
    configure_sounds: args => {
      const kinds = (Array.isArray(args.kinds) ? args.kinds : []) as { kind: SoundKind; enabled: boolean }[];
      if (new Set(kinds.map(row => row.kind)).size !== kinds.length) throw new Error("Sound kinds must be unique.");
      if (args.language !== undefined && !isSupportedLanguage(args.language)) throw new Error("Unsupported voice language.");
      const off = SOUND_KINDS.filter(kind => !(kinds.find(row => row.kind === kind)?.enabled ?? !useSounds.getState().off.includes(kind)));
      configureSounds({ off, ...(typeof args.on === "boolean" ? { on: args.on } : {}), ...(typeof args.volume === "number" ? { volume: args.volume } : {}), ...(args.voice === "off" || VOICES.some(name => name === args.voice) ? { voice: args.voice as Voice | "off" } : {}), ...(isSupportedLanguage(args.language) ? { language: args.language } : {}) });
      return useSounds.getState();
    },
    mark_notifications_read: args => { useNotifications.getState().read(args.id as string | undefined); return notificationState(); },
    remove_notification: args => { useNotifications.getState().remove(args.id as string); return notificationState(); },
    clear_notifications: () => { useNotifications.getState().clear(); return notificationState(); },
    save_workspace_snapshot: args => {
      const state = useStore.getState();
      const workspaceId = typeof args.workspaceId === "string" ? args.workspaceId : state.activeWorkspaceId;
      const workspace = state.workspaces.find(entry => entry.id === workspaceId);
      if (!workspace) throw new Error("Unknown workspace.");
      const name = typeof args.name === "string" && args.name.trim() ? args.name : `${workspace.name} ${new Date().toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })}`;
      const snapshot = saveWorkspaceSnapshot(workspaceId, name);
      if (!snapshot) throw new Error("This workspace has no sessions to save.");
      return { id: snapshot.id, name: snapshot.name, workspaceId, sessions: snapshot.sessions.length };
    },
    relaunch_workspace_snapshot: args => relaunchWorkspaceSnapshot(args.snapshotId as string, { continueChats: args.continueChats !== false }),
    rename_workspace_snapshot: args => {
      requireSnapshot(args.snapshotId);
      renameWorkspaceSnapshot(args.snapshotId as string, args.name as string);
      return snapshotSummaries().find(entry => entry.id === args.snapshotId) ?? null;
    },
    // Like the Delete button in Workspace settings, which does not ask either.
    delete_workspace_snapshot: args => { requireSnapshot(args.snapshotId); deleteWorkspaceSnapshot(args.snapshotId as string); return { deleted: true }; },
    review_tile_changes: args => reviewTileChanges(args.tileId as string),
    open_pull_request: args => openTilePullRequest(args.tileId as string),
    git_status: args => tileGitStatus(args.tileId as string),
    open_notification: args => {
      const item = useNotifications.getState().items.find(value => value.id === args.id);
      if (!item) throw new Error("This notification is no longer available.");
      openNotice(item);
      return { id: item.id, opened: Boolean(item.target?.section || item.target?.tileId || item.target?.botId) };
    },
  };
  const cleanups = [
    registerAppControlState("sessionCreation", () => ({ operation: useSessionCreation.getState().operation, failed: Boolean(useSessionCreation.getState().error) })), registerAppControlState("platform", () => ({ desktop: HAS_TAURI, dictation: DICTATION_SUPPORTED, nativeWindow: HAS_TAURI, consent: "App control must be enabled locally." })), registerAppControlState("dictation", dictationState), registerAppControlState("notifications", notificationState),
    registerAppControlState("operations", () => Object.fromEntries(operations)),
    registerAppControlState("snapshots", () => snapshotSummaries()),
    ...Object.entries(handlers).map(([action, handler]) => registerAppControlHandler(action, handler)),
  ];
  return () => cleanups.forEach(cleanup => cleanup());
}
