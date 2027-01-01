import type { TileCodeLayout, TransparencyOptions, useStore } from "./state/store";
import { editorOpen } from "./grid/pageAddress";
import { closeHubs } from "./ui/hubStack";
import { tileInWorkspace, tileWorkspaceId, wsKeyOf } from "./workspaces";
import { findTheme } from "./theme/themes";
import { APP_COMMANDS, validateAppCommand } from "../server/lib/app-control-schema.js";

export type AppControlStore = Pick<ReturnType<typeof useStore.getState>,
  | "tiles" | "allSessions" | "activeId" | "activeWorkspaceId" | "connection" | "sessionWs" | "hiddenTiles" | "tileTitles" | "tileCode" | "workspaceColumns" | "defaultColumns"
  | "setActive" | "setWorkspace" | "unhideTile" | "toggleTileCode" | "setTileCodeRoot" | "setTileCodePath" | "setTileCodeLayout" | "setColumns" | "openSession" | "openWindow"
  | "workspaces" | "defaultWorkspaceId" | "showAllWorkspace" | "setShowAllWorkspace" | "setWorkspaceHidden" | "addWorkspace" | "removeWorkspace" | "renameWorkspace" | "setWorkspaceIcon" | "setWorkspaceColor" | "reorderWorkspace" | "assignSession"
  | "hideTile" | "closeTile" | "reorderTile" | "setTileSpan" | "tileSpan" | "devices" | "activeDevices" | "addDevice" | "removeDevice" | "renameDevice" | "setHost" | "loadSessions"
  | "refreshing"
  | "themeId" | "setTheme" | "fontSize" | "setFontSize" | "cursorBlink" | "setCursorBlink" | "copyOnSelect" | "setCopyOnSelect" | "optionAsMeta" | "setOptionAsMeta" | "terminalScrollbar" | "setTerminalScrollbar" | "idleShade" | "setIdleShade" | "osc52Clipboard" | "setOsc52Clipboard"
  | "semiTransparent" | "setSemiTransparent" | "grayscale" | "setGrayscale" | "animatedBackground" | "setAnimatedBackground" | "transparencyOptions" | "setTransparencyOptions" | "spacing" | "setSpacing"
>;
export interface AppControlContext {
  getState(): AppControlStore;
  hasUnsavedEditor(tileId: string): boolean;
  allWorkspaceId: string;
  isWorkspaceIcon?(icon: string): boolean;
  executeRuntime?(action: string, args: Record<string, unknown>): unknown;
  readRuntime?(): Record<string, unknown>;
}

function text(value: unknown, field: string): string {
  if (typeof value !== "string" || !value.trim() || value.length > 4096 || /[\u0000-\u001f\u007f]/.test(value)) {
    throw new Error(`${field} must be a nonempty string without control characters.`);
  }
  return value;
}
function layout(value: unknown): TileCodeLayout {
  if (value !== "full" && value !== "side-by-side" && value !== "stacked") throw new Error("Unknown panel layout.");
  return value;
}

export function appControlSnapshot(context: AppControlContext) {
  const state = context.getState();
  return {
    actions: Object.keys(APP_COMMANDS),
    runtime: context.readRuntime?.() ?? {},
    workspaces: state.workspaces ?? [],
    // Where sessions without a workspace of their own belong.
    defaultWorkspaceId: state.defaultWorkspaceId,
    allWorkspaceShown: state.showAllWorkspace,
    devices: state.devices?.map(({ id, name, host, user, disabled }) => ({ id, name, host, user, disabled: !!disabled })) ?? [],
    appearance: { theme: state.themeId, fontSize: state.fontSize, cursorBlink: state.cursorBlink, copyOnSelect: state.copyOnSelect, optionAsMeta: state.optionAsMeta, scrollbar: state.terminalScrollbar, dimIdleSessions: state.idleShade, osc52Clipboard: state.osc52Clipboard, semiTransparent: state.semiTransparent, grayscale: state.grayscale, animatedBackground: state.animatedBackground, spacing: state.spacing, ...state.transparencyOptions },
    sessionsRefreshing: state.refreshing ?? false,
    activeId: state.activeId,
    workspaceId: state.activeWorkspaceId,
    // 0 means the grid picks its columns from the tile count and window width.
    columns: (state.workspaceColumns[state.activeWorkspaceId] ?? state.defaultColumns) || "auto",
    tiles: state.tiles.map((tile) => {
      const editor = state.tileCode[tile.id];
      return {
        id: tile.id,
        name: state.tileTitles[tile.id] || tile.name,
        // A file or folder tile is an editor on a device's file or folder, with no terminal; host "" is this device.
        ...(tile.kind === "file"
          ? tile.folder !== undefined ? { kind: "folder" as const, folder: tile.folder, host: tile.host ?? "" } : { kind: "file" as const, file: tile.file, host: tile.host ?? "" }
          : { kind: "session" as const, session: tile.session ?? tile.name, window: tile.window, host: tile.host ?? state.connection.host ?? "" }),
        workspaceId: tileWorkspaceId(state, tile),
        hidden: state.hiddenTiles.includes(tile.id),
        // Sizes are kept per workspace: this is the one the active workspace lays it out with.
        span: state.tileSpan[state.activeWorkspaceId]?.[tile.id] ?? { c: 1, r: 1 },
        editor: { open: editorOpen(editor), layout: editor?.layout ?? "side-by-side", path: editor?.path, root: editor?.root, unsaved: context.hasUnsavedEditor(tile.id), loadState: "not_reported" },
      };
    }),
  };
}

// Core state changes use the same store actions as the UI. Mounted controls
// provide typed adapters for their asynchronous operations.
export function executeAppControl(action: string, args: Record<string, unknown>, context: AppControlContext): unknown {
  args = validateAppCommand(action, args);
  const state = context.getState();
  const workspace = (id: unknown, allowAll = false) => {
    const key = text(id, "workspaceId");
    if (allowAll && key === context.allWorkspaceId) return key;
    if (!state.workspaces.some(item => item.id === key)) throw new Error("Unknown workspace.");
    return key;
  };
  const requireTile = (id: unknown) => {
    const found = state.tiles.find(item => item.id === id);
    if (!found) throw new Error("Unknown open tile.");
    return found;
  };
  const icon = args.icon === undefined ? undefined : text(args.icon, "icon");
  if (icon !== undefined && !context.isWorkspaceIcon?.(icon)) throw new Error("Unknown workspace icon.");
  switch (action) {
    case "set_workspace":
      if (args.workspaceId === context.allWorkspaceId && !state.showAllWorkspace) throw new Error("All is turned off. Turn it on with configure_workspace first.");
      state.setWorkspace(workspace(args.workspaceId, true));
      closeHubs();
      return appControlSnapshot(context);
    case "create_workspace":
      state.addWorkspace(text(args.name, "name"), icon, args.color as string | undefined);
      return appControlSnapshot(context);
    case "configure_workspace": {
      if (args.workspaceId === context.allWorkspaceId) {
        if (args.name !== undefined || icon !== undefined || args.color !== undefined) throw new Error("All can only be hidden or shown.");
        if (args.hidden !== undefined) state.setShowAllWorkspace(!args.hidden);
        return appControlSnapshot(context);
      }
      const id = workspace(args.workspaceId);
      if (args.hidden === true && state.workspaces.every(item => item.id === id || item.hidden)) throw new Error("The last visible workspace cannot be hidden.");
      if (args.hidden !== undefined) state.setWorkspaceHidden(id, args.hidden as boolean);
      if (args.name !== undefined) state.renameWorkspace(id, args.name as string);
      if (icon !== undefined) state.setWorkspaceIcon(id, icon);
      if (args.color !== undefined) state.setWorkspaceColor(id, args.color as string);
      return appControlSnapshot(context);
    }
    case "delete_workspace": {
      const id = workspace(args.workspaceId);
      if (state.workspaces.length < 2) throw new Error("The last workspace cannot be deleted.");
      state.removeWorkspace(id);
      return appControlSnapshot(context);
    }
    case "reorder_workspace": {
      const id = workspace(args.workspaceId); const target = workspace(args.targetId);
      state.reorderWorkspace(id, target, args.placement as "before" | "after");
      return appControlSnapshot(context);
    }
    case "assign_tile": {
      const target = requireTile(args.tileId); const id = workspace(args.workspaceId);
      state.assignSession(wsKeyOf(target), id);
      return appControlSnapshot(context);
    }
    case "hide_tile": state.hideTile(requireTile(args.tileId).id); return appControlSnapshot(context);
    case "show_tile": state.unhideTile(requireTile(args.tileId).id); return appControlSnapshot(context);
    case "close_tile": {
      const target = requireTile(args.tileId);
      if (context.hasUnsavedEditor(target.id)) throw new Error("The target editor has unsaved changes or is saving. Save or discard them in the app first.");
      state.closeTile(target.id);
      return appControlSnapshot(context);
    }
    case "reorder_tile": { const source = requireTile(args.tileId); const target = requireTile(args.targetId); state.reorderTile(source.id, target.id); return appControlSnapshot(context); }
    case "set_tile_span": state.setTileSpan(state.activeWorkspaceId, requireTile(args.tileId).id, args.columns as number, args.rows as number); return appControlSnapshot(context);
    case "configure_appearance": {
      if (args.theme !== undefined) {
        if (!findTheme(args.theme as string)) throw new Error("Unknown theme. Read list_themes for theme IDs.");
        state.setTheme(args.theme as string);
      }
      if (args.fontSize !== undefined) state.setFontSize(args.fontSize as number);
      if (args.cursorBlink !== undefined) state.setCursorBlink(args.cursorBlink as boolean);
      if (args.copyOnSelect !== undefined) state.setCopyOnSelect(args.copyOnSelect as boolean);
      if (args.optionAsMeta !== undefined) state.setOptionAsMeta(args.optionAsMeta as boolean);
      if (args.scrollbar !== undefined) state.setTerminalScrollbar(args.scrollbar as boolean);
      if (args.dimIdleSessions !== undefined) state.setIdleShade(args.dimIdleSessions as boolean);
      if (args.osc52Clipboard !== undefined) state.setOsc52Clipboard(args.osc52Clipboard as boolean);
      if (args.semiTransparent !== undefined) state.setSemiTransparent(args.semiTransparent as boolean);
      if (args.grayscale !== undefined) state.setGrayscale(args.grayscale as boolean);
      if (args.animatedBackground !== undefined) state.setAnimatedBackground(args.animatedBackground as boolean);
      if (args.spacing !== undefined) state.setSpacing(args.spacing as number);
      const options: Partial<TransparencyOptions> = {};
      for (const key of ["opacity", "blur", "saturation", "surfaceOpacity", "textVisibility", "desktopBlurRadius"] as const) if (args[key] !== undefined) options[key] = args[key] as number;
      if (args.desktopBlur !== undefined) options.desktopBlur = args.desktopBlur as boolean;
      if (Object.keys(options).length) state.setTransparencyOptions(options);
      return appControlSnapshot(context);
    }
    case "add_device": {
      const host = args.user ? `${args.user}@${args.host}` : args.host as string;
      if (!/^[A-Za-z0-9._][A-Za-z0-9._@-]{0,127}$/.test(host)) throw new Error("Unsupported SSH host or user@host.");
      state.addDevice(args.name as string, args.host as string, args.user as string | undefined);
      return appControlSnapshot(context);
    }
    case "rename_device": {
      if (!state.devices.some(item => item.id === args.deviceId)) throw new Error("Unknown device.");
      if (!state.renameDevice(args.deviceId as string, args.name as string)) throw new Error("Choose a device name.");
      return appControlSnapshot(context);
    }
    case "remove_device":
    case "set_connection": {
      const device = (action === "remove_device" ? state.devices : state.activeDevices).find(item => item.id === args.deviceId);
      if (!device) throw new Error("Unknown device.");
      if (action === "remove_device") {
        if (device.id === "this-mac") throw new Error("The local device cannot be removed.");
        state.removeDevice(device.id);
      } else {
        const host = device.user ? `${device.user}@${device.host}` : device.host;
        if (device.id !== "this-mac" && !/^[A-Za-z0-9._][A-Za-z0-9._@-]{0,127}$/.test(host)) throw new Error("This device has an unsupported SSH host.");
        state.setHost(device.id === "this-mac" ? null : host);
      }
      return appControlSnapshot(context);
    }
    case "refresh_sessions":
      if (!state.refreshing) void state.loadSessions().catch(() => {});
      return { accepted: true, ...appControlSnapshot(context) };
  }
  if (action === "get_state") return appControlSnapshot(context);
  if (action === "open_session") {
    const session = text(args.session, "session");
    const cwd = text(args.cwd, "cwd");
    if (!cwd.startsWith("/")) throw new Error("Choose an absolute session directory.");
    const host = args.host as string | undefined ?? "";
    const window = args.window as number | undefined;
    const id = `${host ? `${host}::` : ""}${session}${window === undefined ? "" : `::w::${window}`}`;
    const existing = state.tiles.find(tile => tile.kind !== "file" && (tile.session ?? tile.name) === session && (tile.host ?? state.connection.host ?? "") === host && tile.window === window);
    if (!existing) {
      if (state.tiles.some(tile => tile.id === id)) throw new Error("A different device already uses this tile ID.");
      if (window === undefined) state.openSession(session, cwd, host);
      else state.openWindow({ session, window, windowName: String(window), active: false, command: "", path: cwd }, `${session}:${window}`, host);
    }
    return executeAppControl("focus_tile", { tileId: existing?.id ?? id }, context);
  }
  if (action === "set_columns") {
    if (typeof args.columns !== "number" || !Number.isInteger(args.columns) || args.columns < 1 || args.columns > 8) {
      throw new Error("columns must be an integer from 1 to 8.");
    }
    state.setColumns(args.columns);
    return appControlSnapshot(context);
  }
  if (!["focus_tile", "open_editor", "close_editor", "set_layout"].includes(action)) {
    if (context.executeRuntime) return context.executeRuntime(action, args);
    throw new Error("The requested app capability is not available in this window.");
  }
  const id = text(args.tileId, "tileId");
  if (id.length > 512) throw new Error("tileId is too long.");
  const tile = state.tiles.find((candidate) => candidate.id === id);
  if (!tile) throw new Error("Unknown open tile.");
  const nextLayout = args.layout === undefined ? undefined : layout(args.layout);
  // A file or folder tile has no terminal: its editor only ever fills the tile.
  if (tile.kind === "file" && nextLayout && nextLayout !== "full") throw new Error("A file or folder tile has no terminal to split with. Open a terminal in it first.");
  const focus = () => {
    if (!tileInWorkspace(state, state.activeWorkspaceId, tile)) state.setWorkspace(tileWorkspaceId(state, tile));
    if (state.hiddenTiles.includes(id)) state.unhideTile(id);
    state.setActive(id);
    closeHubs();
  };
  switch (action) {
    case "focus_tile": focus(); break;
    case "open_editor": {
      const root = args.root === undefined ? undefined : text(args.root, "root");
      const path = args.path === undefined ? undefined : text(args.path, "path");
      const current = state.tileCode[id];
      const rootChanges = root !== undefined && root !== current?.root;
      const pathChanges = path !== undefined && path !== current?.path;
      if ((!editorOpen(current) || rootChanges || pathChanges) && context.hasUnsavedEditor(id)) {
        throw new Error("The target editor has unsaved changes or is saving. Save or discard them in the app first.");
      }
      if (!editorOpen(current)) state.toggleTileCode(id, root ?? (tile.kind === "file" ? undefined : tile.path ?? state.allSessions.find((listed) => !tile.host && listed.name === (tile.session ?? tile.name))?.path ?? tile.cwd));
      if (rootChanges) state.setTileCodeRoot(id, root);
      if (path !== undefined && (!editorOpen(current) || pathChanges || rootChanges)) state.setTileCodePath(id, path);
      if (nextLayout) state.setTileCodeLayout(id, nextLayout);
      focus();
      break;
    }
    case "close_editor":
      // A file tile is its editor: closing it means closing the tile.
      if (tile.kind === "file") throw new Error("A file or folder tile always shows its editor. Close the tile instead.");
      if (editorOpen(state.tileCode[id])) {
        if (context.hasUnsavedEditor(id)) throw new Error("The target editor has unsaved changes or is saving. Save or discard them in the app first.");
        state.toggleTileCode(id);
      }
      break;
    case "set_layout":
      if (!nextLayout) throw new Error("layout is required.");
      if (!state.tileCode[id]?.open) throw new Error("The editor panel is closed.");
      state.setTileCodeLayout(id, nextLayout);
      break;
  }
  return appControlSnapshot(context);
}
