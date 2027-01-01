import { lastWorkedTile } from "./lastWorked";
import { create } from "zustand";
import { editorOpen, webPage } from "../grid/pageAddress";
import { DEFAULT_THEME_ID, migrateThemeId, themeById } from "../theme/themes";
import {
  loadConnection,
  saveConnection,
  listRemoteSessions,
  type Connection,
  type RemoteSession,
} from "../connection";
import { fetchSessions, fetchWindows, locateWindows, type RemoteWindow } from "../serverApi";
import { refreshedIdentity, validSessionCreatedAt, validWindowId, type LocatedWindow } from "../windowIdentity";
import { HAS_TAURI } from "../tauriEnv";
import { moveTileWindowFrame, TILE_WINDOW_TILE_ID } from "../windowRole";
import { validHiddenBarItems, type BarItemId } from "../barItems";
import {
  ALL_WORKSPACE_ID,
  INITIAL_WORKSPACES,
  markFor,
  normalizeWorkspaces,
  tileInWorkspace,
  tileWorkspaceId,
  wsKeyOf,
  type Workspace,
} from "../workspaces";
import { DEFAULT_DEVICES, THIS_MAC, cleanDeviceName, type Device } from "../devices";
import { QUICK_CHAT_SESSION, tileTitle } from "../sessionMeta";
import { AUTO_COLUMNS } from "../grid/autoLayout";
import { inGrid, type GridState } from "../tilePlace";

// A tile open on the canvas: a terminal (Session) or a file shown in the
// inline editor (FileTile). Tile order IS the grid arrangement - the canvas is
// a uniform N-column grid, never free-floating. A file tile has no tmux
// session or PTY (its `host`, like a session's, names the device holding it):
// code that only makes sense for terminals narrows with isSessionTile.
export type Tile = Session | FileTile;

// A terminal tile. id === tmux session name (host-namespaced for another device).
export interface Session {
  kind?: undefined;
  id: string;
  name: string; // display title
  cwd?: string;
  session?: string; // base tmux session (for window tiles)
  window?: number; // tmux window index (for window tiles)
  // Window tiles: tmux's id ("@7") of the window the tile was opened on, and
  // the creation time (ms) of the session it was read from. tmux reuses ids
  // after a server restart, so the id counts only while that session lives
  // (see windowIdentity.ts). Terminate never ends another window that took
  // the tile's index.
  windowId?: string;
  windowSessionCreatedAt?: number;
  command?: string; // window tile: active command (icon)
  path?: string; // window tile: cwd
  host?: string; // ssh target for a session that lives on another device
}

// A file or folder opened on this device or another one, shown full-tile in
// the inline editor (its state lives in tileCode like any tile's editor) until
// it is turned into a terminal. A file tile opens on its file; a folder tile on
// its folder's tree, with no file open. Their ids are FILE_TILE_PREFIX + file
// and FOLDER_TILE_PREFIX + folder, with "host:" before the path on another
// device (see fileTileId): session names never contain ":" or "/", hosts never
// contain ":" or "/" and paths start with "/", so no two can collide.
export type FileTile = OpenedFileTile | FolderTile;

interface EditorTileBase {
  kind: "file";
  id: string;
  name: string; // the file or folder name
  host?: string; // ssh target of the device holding it; absent for this device
}

export interface OpenedFileTile extends EditorTileBase {
  file: string; // absolute path the tile was opened on
  folder?: undefined;
}

export interface FolderTile extends EditorTileBase {
  folder: string; // absolute path of the folder the editor is rooted at
  file?: undefined;
}

export const FILE_TILE_PREFIX = "file:";
export const FOLDER_TILE_PREFIX = "folder:";
// An ssh target as the server accepts it (server/lib/shell.js SSH_TOKEN).
const SSH_TARGET = /^[A-Za-z0-9._][A-Za-z0-9._@-]{0,127}$/;
/**
 * The device host a file tile keeps: undefined for this device ("" or
 * undefined), the ssh target for another one, null when it is not one.
 */
export function validFileTileHost(value: unknown): string | undefined | null {
  if (value === undefined || value === "") return undefined;
  return typeof value === "string" && SSH_TARGET.test(value) ? value : null;
}
const hostPart = (host?: string): string => (host ? `${host}:` : "");
export const fileTileId = (file: string, host?: string): string => `${FILE_TILE_PREFIX}${hostPart(host)}${file}`;
export const folderTileId = (folder: string, host?: string): string => `${FOLDER_TILE_PREFIX}${hostPart(host)}${folder}`;
export const isFileTile = (tile: Tile): tile is FileTile => tile.kind === "file";
export const isFolderTile = (tile: Tile): tile is FolderTile => tile.kind === "file" && tile.folder !== undefined;
/** The path a file or folder tile was opened on. */
export const fileTilePath = (tile: FileTile): string => tile.folder ?? tile.file;
/** The folder a file or folder tile works in: the folder itself, or the one holding the file. */
export const fileTileFolder = (tile: FileTile): string => tile.folder ?? fileFolder(tile.file);
export const isSessionTile = (tile: Tile): tile is Session => tile.kind !== "file";
/**
 * The folder a tile works in now: a window tile's own folder, else its
 * session's live folder (`sessionPaths`, see sessionFolders.ts), else the
 * folder it was opened in. The opening cwd never follows a later cd, so it
 * only fills in when the live folder is unknown (not listed yet).
 */
export function tileFolder(tile: Tile, sessionPaths: ReadonlyMap<string, string>): string | undefined {
  if (isFileTile(tile)) return fileTileFolder(tile);
  const live = tile.path ?? sessionPaths.get((tile.host ? `${tile.host}::` : "") + (tile.session ?? tile.name));
  if (live?.startsWith("/")) return live;
  return tile.cwd?.startsWith("/") ? tile.cwd : undefined;
}
/** The terminal tile with this id; undefined when none is open or it is a file tile. */
export function sessionTileById(tiles: readonly Tile[], id: string | null | undefined): Session | undefined {
  const tile = tiles.find((entry) => entry.id === id);
  return tile && isSessionTile(tile) ? tile : undefined;
}

/** An absolute, normalized path (no empty, "." or ".." parts, no control characters), or null. */
export function validFilePath(value: unknown): string | null {
  if (typeof value !== "string" || !value.startsWith("/") || value.length > 4096 || /[\u0000-\u001f\u007f]/.test(value)) return null;
  return value.split("/").slice(1).some((part) => !part || part === "." || part === "..") ? null : value;
}

export const fileBaseName = (file: string): string => file.slice(file.lastIndexOf("/") + 1);
export const fileFolder = (file: string): string => file.slice(0, file.lastIndexOf("/")) || "/";

const TILES_KEY = "pzza.tiles";
const COLUMNS_KEY = "pzza.columns";
const WSCOLUMNS_KEY = "pzza.wsColumns";
const SESSIONWS_KEY = "pzza.sessionWs";
const HIDDEN_KEY = "pzza.hidden";
const DETACHED_KEY = "pzza.detachedTiles";
const DEVICES_KEY = "pzza.devices";
const DEVICE_RDP_KEY = "pzza.deviceRdp";
// Saved tile sizes per workspace (see WorkspaceTileSpans); the legacy key held one map for all.
const TILESPAN_KEY = "pzza.tileSpans";
const LEGACY_TILESPAN_KEY = "pzza.tileSpan";
const TILETITLES_KEY = "pzza.tileTitles";
const TILECODE_KEY = "pzza.tileCode";
const TRANSPARENCY_KEY = "pzza.semiTransparent";
const GRAYSCALE_KEY = "pzza.grayscale";
const ANIMATED_BACKGROUND_KEY = "pzza.animatedBackground";
const HIDDEN_BAR_ITEMS_KEY = "pzza.hiddenBarItems";
const SPACING_KEY = "pzza.spacing";
/** Room around and between tiles, in px: the same value everywhere. */
export const SPACING_RANGE = { min: 0, max: 24, default: 10, joined: 0, smallestGap: 4 } as const;
// 1-3px would set two tile borders (and the header line) a pixel or two
// apart, which reads as a doubled line: tiles either join (0) or keep at
// least 4px between them, so those values settle on the nearer of the two.
export function normalizeSpacing(value: number): number {
  const rounded = Math.round(Math.min(SPACING_RANGE.max, Math.max(SPACING_RANGE.min, value)));
  if (rounded > SPACING_RANGE.joined && rounded < SPACING_RANGE.smallestGap) return rounded < SPACING_RANGE.smallestGap / 2 ? SPACING_RANGE.joined : SPACING_RANGE.smallestGap;
  return rounded;
}
function validSpacing(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? normalizeSpacing(value) : SPACING_RANGE.default;
}
const TRANSPARENCY_OPTIONS_KEY = "pzza.transparencyOptions";
export interface TransparencyOptions { opacity: number; blur: number; saturation: number; surfaceOpacity: number; textVisibility: number; desktopBlur: boolean; desktopBlurRadius: number }
export const DEFAULT_TRANSPARENCY_OPTIONS: Readonly<TransparencyOptions> = {
  opacity: 55, surfaceOpacity: 50, textVisibility: 0, blur: 20, saturation: 116, desktopBlur: true, desktopBlurRadius: 20,
};
function transparencyOptions(value: Partial<TransparencyOptions>): TransparencyOptions {
  const defaults = DEFAULT_TRANSPARENCY_OPTIONS;
  const bound = (value: unknown, fallback: number, min: number, max: number) =>
    typeof value === "number" && Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback;
  return { opacity: bound(value?.opacity, defaults.opacity, 5, 95), blur: bound(value?.blur, defaults.blur, 0, 40), saturation: bound(value?.saturation, defaults.saturation, 50, 180),
    surfaceOpacity: bound(value?.surfaceOpacity, defaults.surfaceOpacity, 5, 100), desktopBlur: typeof value?.desktopBlur === "boolean" ? value.desktopBlur : defaults.desktopBlur,
    desktopBlurRadius: Math.round(bound(value?.desktopBlurRadius, defaults.desktopBlurRadius, 0, 64)), textVisibility: Math.round(bound(value?.textVisibility, defaults.textVisibility, 0, 100)) };
}
const THEME_KEY = "pzza.theme";
const FONT_KEY = "pzza.fontSize";
/** Terminal font size in px. */
export const FONT_SIZE = { min: 9, max: 20, default: 13 } as const;
const clampFontSize = (value: number) => Math.max(FONT_SIZE.min, Math.min(FONT_SIZE.max, Math.round(value)));
const CURSOR_KEY = "pzza.cursorBlink";
const OSC52_KEY = "pzza.osc52Clipboard";
const COPY_ON_SELECT_KEY = "pzza.copyOnSelect";
const OPTION_AS_META_KEY = "pzza.optionAsMeta";
const SCROLLBAR_KEY = "pzza.terminalScrollbar";
const IDLE_SHADE_KEY = "pzza.idleShade";
const TILE_USAGE_ITEMS_KEY = "pzza.tileUsage.items";
const TILE_USAGE_AUTO_COMPACT_KEY = "pzza.tileUsage.autoCompact";
// Agents with an auto compact percent kept at most; the oldest settings go first.
const AUTO_COMPACT_LIMIT = 64;
const AUTO_TRUST_KEY = "pzza.autoTrustFolders";
const REFRESH_REMINDER_KEY = "pzza.refreshReminder";
const WORKSPACES_KEY = "pzza.workspaces";
const DEFAULT_WORKSPACE_KEY = "pzza.defaultWorkspace";
const SHOW_ALL_WORKSPACE_KEY = "pzza.showAllWorkspace";

function load<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    if (raw) return JSON.parse(raw) as T;
  } catch {
    /* ignore */
  }
  return fallback;
}

// Persisted values are never trusted: storage can be corrupted, edited by
// hand or written by another version of the app. Each key is checked on its
// own, entries that do not fit are dropped and a key that does not fit at all
// falls back to its default, so one bad value never stops the app from
// starting (this runs at import, before anything renders).
function loadValid<T>(key: string, parse: (value: unknown) => T | undefined, fallback: T): T {
  const value = load<unknown>(key, undefined);
  if (value === undefined) return fallback;
  try {
    return parse(value) ?? fallback;
  } catch {
    return fallback;
  }
}

type Fields = Record<string, unknown>;
const isFields = (value: unknown): value is Fields => !!value && typeof value === "object" && !Array.isArray(value);
const text = (value: unknown): value is string => typeof value === "string" && value.length > 0;
const optionalText = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);
const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const bool = (value: unknown): boolean | undefined => (typeof value === "boolean" ? value : undefined);
/** What a tile's status bar usage button can show: the session's cost and its context meter. */
export type TileUsageItem = "cost" | "context";
/** What a tile shows until the user chooses: its context, not its cost. */
export const DEFAULT_TILE_USAGE: readonly TileUsageItem[] = ["context"];
const parseTileUsageItems = (value: unknown): TileUsageItem[] | undefined =>
  Array.isArray(value) ? (["cost", "context"] as const).filter((item) => value.includes(item)) : undefined;
// A whole percent an auto compact can start at.
const autoCompactPercent = (value: unknown): number | undefined => (typeof value === "number" && Number.isInteger(value) && value >= 10 && value <= 99 ? value : undefined);

function listOf<T>(parse: (value: unknown) => T | undefined): (value: unknown) => T[] | undefined {
  return (value) => (Array.isArray(value) ? value.flatMap((item) => { const parsed = parse(item); return parsed === undefined ? [] : [parsed]; }) : undefined);
}

function recordOf<T>(parse: (value: unknown) => T | undefined): (value: unknown) => Record<string, T> | undefined {
  return (value) => {
    if (!isFields(value)) return undefined;
    const out: Record<string, T> = {};
    for (const [key, item] of Object.entries(value)) {
      const parsed = parse(item);
      if (parsed !== undefined) out[key] = parsed;
    }
    return out;
  };
}

// Drops every entry whose `id` was already seen (React keys and lookups need them unique).
function uniqueById<T extends { id: string }>(items: T[]): T[] {
  const seen = new Set<string>();
  return items.filter((item) => !seen.has(item.id) && !!seen.add(item.id));
}

function parseDevice(value: unknown): Device | undefined {
  if (!isFields(value) || !text(value.id) || !text(value.name) || !text(value.host)) return undefined;
  return { id: value.id, name: value.name, host: value.host, ...(text(value.user) ? { user: value.user } : {}), ...(value.disabled === true ? { disabled: true } : {}) };
}

function parseWorkspace(value: unknown): Workspace | undefined {
  if (!isFields(value) || !text(value.id) || value.id === ALL_WORKSPACE_ID || !text(value.name)) return undefined;
  return {
    id: value.id, name: value.name, short: text(value.short) ? value.short : markFor(value.name),
    ...(text(value.icon) ? { icon: value.icon } : {}), ...(text(value.color) ? { color: value.color } : {}), ...(value.hidden === true ? { hidden: true } : {}),
  };
}

// A window tile whose window id is missing or not yet tied to its session.
const untiedWindowTile = (tile: Tile): boolean => isSessionTile(tile) && tile.window !== undefined && tile.windowSessionCreatedAt === undefined;

// A file or folder tile's id is derived from its path, so a stored entry whose
// id does not match is dropped rather than trusted; nothing but those tiles
// may use their id namespaces, and an entry naming both a file and a folder is
// neither.
function parseTile(value: unknown): Tile | undefined {
  if (!isFields(value) || !text(value.id)) return undefined;
  if (value.kind === "file") {
    // A host that is not an ssh target is dropped with its tile: reading it
    // as this device would show a local file under another device's name.
    const host = validFileTileHost(value.host);
    if (host === null) return undefined;
    const onHost = host ? { host } : {};
    if (value.folder !== undefined) {
      const folder = validFilePath(value.folder);
      if (!folder || value.file !== undefined || value.id !== folderTileId(folder, host)) return undefined;
      return { kind: "file", id: value.id, name: fileBaseName(folder) || folder, folder, ...onHost };
    }
    const file = validFilePath(value.file);
    if (!file || value.id !== fileTileId(file, host)) return undefined;
    return { kind: "file", id: value.id, name: fileBaseName(file), file, ...onHost };
  }
  if (value.kind !== undefined || !text(value.name) || value.id.startsWith(FILE_TILE_PREFIX) || value.id.startsWith(FOLDER_TILE_PREFIX)) return undefined;
  const tile: Session = { id: value.id, name: value.name };
  for (const key of ["cwd", "session", "command", "path", "host"] as const) {
    const field = optionalText(value[key]);
    if (field !== undefined) tile[key] = field;
  }
  if (Number.isInteger(value.window) && (value.window as number) >= 0) {
    tile.window = value.window as number;
    // An id not tied to its session cannot be told apart from one a later
    // terminal server reused; it is looked up again from the index instead.
    if (validWindowId(value.windowId) && validSessionCreatedAt(value.windowSessionCreatedAt)) {
      tile.windowId = value.windowId;
      tile.windowSessionCreatedAt = value.windowSessionCreatedAt;
    }
  }
  return tile;
}

function parseSpan(value: unknown): { c: number; r: number } | undefined {
  return isFields(value) && finite(value.c) && finite(value.r) && value.c > 0 && value.r > 0 ? { c: value.c, r: value.r } : undefined;
}

const CODE_LAYOUTS: readonly TileCodeLayout[] = ["full", "side-by-side", "stacked"];
function parseTileCode(value: unknown): TileCode | undefined {
  if (!isFields(value) || typeof value.open !== "boolean") return undefined;
  const layout = CODE_LAYOUTS.find((entry) => entry === value.layout);
  return {
    open: value.open,
    ...(layout ? { layout } : {}),
    ...(finite(value.split) && value.split > 0 && value.split < 1 ? { split: value.split } : {}),
    ...(finite(value.treeWidth) && value.treeWidth > 0 ? { treeWidth: value.treeWidth } : {}),
    ...(typeof value.root === "string" ? { root: value.root } : {}),
    ...(typeof value.path === "string" ? { path: value.path } : {}),
    ...(value.view === "changes" ? { view: "changes" as const } : {}),
    ...(value.tree === false ? { tree: false as const } : {}),
    ...(value.page === "" ? { page: "" } : webPage(value.page) ? { page: webPage(value.page) ?? "" } : {}),
  };
}

function parseDeviceRdp(value: unknown): DeviceRdp | undefined {
  if (!isFields(value) || typeof value.user !== "string" || !text(value.keychainService)) return undefined;
  return {
    user: value.user, keychainService: value.keychainService,
    ...(Number.isInteger(value.port) && (value.port as number) > 0 && (value.port as number) < 65536 ? { port: value.port as number } : {}),
    ...(typeof value.mode === "string" ? { mode: value.mode } : {}),
  };
}

// Grid columns: AUTO_COLUMNS (0) or a fixed count.
const parseColumns = (value: unknown): number | undefined => (Number.isInteger(value) && (value as number) >= 0 && (value as number) <= 12 ? (value as number) : undefined);

function parseConnection(value: unknown): Connection | undefined {
  return isFields(value) && (value.host === null || typeof value.host === "string") ? { host: value.host } : undefined;
}

function persist(key: string, value: unknown): void {
  // A detached session window keeps nothing: the main window owns every saved
  // value, and a second writer would overwrite its changes (src/tileWindows.ts).
  if (TILE_WINDOW_TILE_ID !== null) return;
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* preview / private mode */
  }
}

export type TileSpanMap = Record<string, { c: number; r: number }>;
// Saved tile sizes per workspace (workspace id → tile id → span). A span is
// measured in its workspace's columns and row units, which differ with every
// workspace's tile count and columns (and All shows every tile), so a size set
// in one workspace never applies in another.
export type WorkspaceTileSpans = Record<string, TileSpanMap>;

/** The saved sizes a workspace lays its tiles out with. */
export function workspaceSpans(spans: WorkspaceTileSpans, workspaceId: string): TileSpanMap {
  return Object.hasOwn(spans, workspaceId) ? spans[workspaceId] : NO_SPANS;
}
const NO_SPANS: TileSpanMap = {};

// Applies `change` to every workspace's sizes, dropping workspaces left with
// none. The original object comes back when nothing changed.
function mapSpans(spans: WorkspaceTileSpans, change: (map: TileSpanMap) => TileSpanMap): WorkspaceTileSpans {
  let changed = false;
  const next: WorkspaceTileSpans = {};
  for (const [workspaceId, map] of Object.entries(spans)) {
    const updated = change(map);
    if (updated !== map) changed = true;
    if (Object.keys(updated).length) next[workspaceId] = updated;
    else changed = true;
  }
  return changed ? next : spans;
}

// Removes the tiles' saved sizes in every workspace and persists the result;
// the original object when none had one (the common case: fresh tiles are auto).
function dropTileSpans(spans: WorkspaceTileSpans, ids: readonly string[]): WorkspaceTileSpans {
  const next = mapSpans(spans, (map) => {
    if (!ids.some((id) => Object.hasOwn(map, id))) return map;
    const kept = { ...map };
    for (const id of ids) delete kept[id];
    return kept;
  });
  if (next !== spans) persist(TILESPAN_KEY, next);
  return next;
}
const dropTileSpan = (spans: WorkspaceTileSpans, id: string) => dropTileSpans(spans, [id]);

// Sizes saved before they were kept per workspace were one map for all of
// them. They are kept for All, where tiles are most often sized; every
// workspace starts automatic.
function loadTileSpans(): WorkspaceTileSpans {
  const current = loadValid<WorkspaceTileSpans | null>(TILESPAN_KEY, recordOf(recordOf(parseSpan)), null);
  if (current) return current;
  const legacy = loadValid(LEGACY_TILESPAN_KEY, recordOf(parseSpan), {});
  const spans: WorkspaceTileSpans = Object.keys(legacy).length ? { [ALL_WORKSPACE_ID]: legacy } : {};
  persist(TILESPAN_KEY, spans);
  try { localStorage.removeItem(LEGACY_TILESPAN_KEY); } catch { /* preview / private mode */ }
  return spans;
}

// The path and device a new file or folder tile opens on, checked as
// parseTile checks a stored one, so a tile never opens that would be dropped
// on the next launch.
function editorTileTarget(path: string, host: string | undefined): { path: string; host?: string; onHost: { host?: string } } {
  const valid = validFilePath(path);
  if (!valid) throw new Error("Choose an absolute file or folder path.");
  const device = validFileTileHost(host);
  if (device === null) throw new Error("This device has an unsupported SSH host.");
  return { path: valid, host: device, onHost: device ? { host: device } : {} };
}

// Adds a file or folder tile to `workspaceId` with a full-tile editor. Every
// part of the editor is set: whatever an earlier tile with this id left
// behind must not decide the layout, view, tree or file.
function withEditorTile(state: ConsoleState, tile: FileTile, workspaceId: string, code: Pick<TileCode, "root" | "path" | "tree">): Partial<ConsoleState> {
  const { id } = tile;
  const tiles = [...state.tiles, tile];
  const sessionWs = { ...state.sessionWs, [id]: workspaceId };
  const hiddenTiles = state.hiddenTiles.filter((hidden) => hidden !== id);
  const editor: TileCode = { open: true, layout: "full", root: code.root, ...(code.path ? { path: code.path } : {}), ...(code.tree === false ? { tree: false as const } : {}) };
  const tileCode = { ...state.tileCode, [id]: editor };
  const tileTitles = { ...state.tileTitles };
  delete tileTitles[id];
  persist(TILES_KEY, tiles);
  persist(SESSIONWS_KEY, sessionWs);
  persist(HIDDEN_KEY, hiddenTiles);
  persist(TILECODE_KEY, tileCode);
  persist(TILETITLES_KEY, tileTitles);
  return { tiles, sessionWs, hiddenTiles, tileCode, tileTitles, tileSpan: dropTileSpan(state.tileSpan, id), refreshNonce: state.refreshNonce + 1 };
}

async function listSessions(conn: Connection): Promise<RemoteSession[]> {
  return HAS_TAURI ? listRemoteSessions(conn) : fetchSessions();
}
// Loads can overlap and answer in any order: how many were started, and which
// of them the lists show.
let sessionLoads = 0;
let shownSessionLoad = 0;

interface ConsoleState {
  semiTransparent: boolean;
  grayscale: boolean;
  setGrayscale: (enabled: boolean) => void;
  // The ASCII field behind the session grid at all times, not only in an empty workspace.
  animatedBackground: boolean;
  setAnimatedBackground: (enabled: boolean) => void;
  // Top bar tools and status bar items turned off in Settings > Appearance.
  hiddenBarItems: BarItemId[];
  setBarItemShown: (id: BarItemId, shown: boolean) => void;
  spacing: number;
  setSpacing: (value: number) => void;
  setSemiTransparent: (enabled: boolean) => void;
  transparencyOptions: TransparencyOptions;
  setTransparencyOptions: (options: Partial<TransparencyOptions>) => void;
  transparencyNotice: string | null;
  setTransparencyNotice: (notice: string | null) => void;
  themeId: string;
  setTheme: (id: string) => void;

  connection: Connection;
  setHost: (host: string | null) => void;

  workspaces: Workspace[];
  // See WorkspaceState: where sessions without a workspace of their own belong.
  defaultWorkspaceId: string;
  // The All tab; turned off in Settings > Workspaces.
  showAllWorkspace: boolean;
  setShowAllWorkspace: (shown: boolean) => void;
  activeWorkspaceId: string;
  /** Shows a workspace, or All while it is on. A hidden one shows its tab for as long as it is active. */
  setWorkspace: (id: string) => void;
  // The tile maximized over the canvas in each workspace, and in All (by
  // workspace id), so each comes back the way it was left. Not persisted.
  fullTiles: Record<string, string>;
  /** Maximizes a tile in a workspace; null restores its grid. */
  setFullTile: (workspaceId: string, tileId: string | null) => void;
  reorderWorkspace: (id: string, targetId: string, placement: "before" | "after") => void;
  addWorkspace: (name: string, icon?: string, color?: string) => void;
  /** Adds workspaces after the others without opening one (see workspaceTransfer). Returns their ids, in order. */
  importWorkspaces: (added: readonly { name: string; icon?: string; color?: string; hidden?: boolean; columns?: number }[]) => string[];
  /** Deletes any workspace but the last; its sessions keep running in the default one. */
  removeWorkspace: (id: string) => void;
  /** Hides or shows a workspace. The last visible one stays. */
  setWorkspaceHidden: (id: string, hidden: boolean) => void;
  renameWorkspace: (id: string, name: string) => void;
  setWorkspaceIcon: (id: string, icon: string) => void;
  setWorkspaceColor: (id: string, color: string) => void;

  // Which workspace a session belongs to (name -> workspace id). Unmapped
  // sessions belong to the default workspace.
  sessionWs: Record<string, string>;
  assignSession: (name: string, wsId: string) => void;

  // Hidden tiles (session names): open but not shown on the canvas.
  hiddenTiles: string[];
  hideTile: (name: string) => void;
  unhideTile: (name: string) => void;
  // Session tiles shown in their own native window (src/tileWindows.ts)
  // instead of the grid. They keep their workspace and stay mounted in the
  // grid as hidden tiles do, so their terminal hands tmux over to the window.
  detachedTiles: string[];
  detachTile: (id: string) => void;
  reattachTile: (id: string) => void;

  // Exact on-screen visibility per tile, reported by the terminal's own
  // IntersectionObserver (display:none from workspace/hide/maximize, or
  // scrolled out of view). Runtime-only, never persisted. Missing entry =
  // not measured yet, treated as visible so background polling never fires
  // on a tile that simply hasn't mounted.
  tileObserved: Record<string, boolean>;
  setTileObserved: (id: string, visible: boolean) => void;
  clearTileObserved: (id: string) => void;

  // Managed ssh devices (for RDP + forwarding server/client).
  devices: Device[];
  // `devices` without the disabled ones; everything except device management
  // reads this list.
  activeDevices: Device[];
  addDevice: (name: string, host: string, user?: string) => void;
  removeDevice: (id: string) => void;
  /** Renames a device in this app only; the machine itself is not changed. False when the name is empty or the device unknown. */
  renameDevice: (id: string, name: string) => boolean;
  setDeviceDisabled: (id: string, disabled: boolean) => void;

  // Per-device RDP config, provisioned by the wizard (user + cert fingerprint +
  // the Keychain service holding the password). Absent = not set up yet.
  deviceRdp: Record<string, DeviceRdp>;
  setDeviceRdp: (id: string, cfg: DeviceRdp) => void;

  // Per-tile grid span {c: columns, r: rows} in each workspace (see
  // WorkspaceTileSpans). Capped to the column count.
  tileSpan: WorkspaceTileSpans;
  setTileSpan: (workspaceId: string, id: string, c: number, r: number) => void;
  clearTileSpan: (workspaceId: string, id: string) => void;
  // Drops every saved span in a workspace and lets the canvas pick its columns.
  autoArrange: (workspaceId: string) => number;

  // Optional per-tile display-name override (empty clears it back to default).
  // Terminal tiles are renamed for real (renameSessionTiles / renameWindowTile);
  // only file and folder tiles use an override.
  tileTitles: Record<string, string>;
  renameTile: (id: string, title: string) => void;
  // After the device renamed tmux session `oldName` on `host` (as tiles
  // resolve it: their own host, else the connected one; "" is this device):
  // every tile of it
  // (the session tile and its window tiles) moves to the ids of the new name,
  // with everything kept per tile. A name tileTitle would shorten is kept as the session tile's
  // display name, so it shows exactly as typed.
  // Returns each moved tile's new id by its old one.
  renameSessionTiles: (host: string, oldName: string, newName: string) => Record<string, string>;
  // After the device renamed a window tile's tmux window.
  renameWindowTile: (tileId: string, windowName: string) => void;
  // Drops what earlier tiles with these ids left behind (title, editor, span,
  // hidden state), so a new session never inherits an old one's.
  forgetTileState: (ids: readonly string[]) => void;

  // Grid columns are per-workspace.
  // AUTO_COLUMNS (0) picks the columns from the tile count and window size.
  workspaceColumns: Record<string, number>;
  defaultColumns: number;
  // Columns for a workspace (the active one unless named).
  setColumns: (n: number, workspaceId?: string) => void;

  // Terminal appearance (applied live to every tile).
  fontSize: number;
  setFontSize: (n: number) => void;
  cursorBlink: boolean;
  setCursorBlink: (v: boolean) => void;
  // Let programs set the OS clipboard via OSC 52. Off by default: terminal
  // output is untrusted and a silent clipboard overwrite is a paste-jacking vector.
  osc52Clipboard: boolean;
  setOsc52Clipboard: (v: boolean) => void;
  // Copy terminal text as soon as it is selected with the mouse (or Select all).
  copyOnSelect: boolean;
  setCopyOnSelect: (v: boolean) => void;
  /** Option is the terminal's Meta key instead of typing the layout's symbols (Mac). */
  optionAsMeta: boolean;
  setOptionAsMeta: (v: boolean) => void;
  // A scrollbar on each session for its tmux history. Off by default.
  terminalScrollbar: boolean;
  setTerminalScrollbar: (v: boolean) => void;
  // Darken idle sessions you are not in, under a sleeping icon. On by default.
  idleShade: boolean;
  setIdleShade: (v: boolean) => void;
  // What each tile's status bar usage button shows, by tile id; a tile not
  // listed shows DEFAULT_TILE_USAGE.
  tileUsageItems: Record<string, TileUsageItem[]>;
  setTileUsageShown: (id: string, item: TileUsageItem, shown: boolean) => void;
  // The percent of its context each agent is compacted at on its own, by
  // autoCompactKey (device, session, pane and agent); an agent not listed is off.
  tileUsageAutoCompact: Record<string, number>;
  setTileUsageAutoCompact: (key: string, percent: number | null) => void;
  // Answer the folder trust prompt coding agents show when they start in a
  // folder they do not trust yet (see state/folderTrust). Off by default:
  // trusting lets a repository's own agent hooks, MCP servers and settings run.
  autoTrustFolders: boolean;
  setAutoTrustFolders: (v: boolean) => void;
  // Ask again every hour, after a Later, to refresh terminals that cannot use
  // the app's permissions (see state/sessionRefresh). On by default.
  refreshReminder: boolean;
  setRefreshReminder: (v: boolean) => void;

  settingsOpen: boolean;
  setSettingsOpen: (v: boolean) => void;

  // The setup/agent wizard modal. Lives in the store so it can be opened from
  // anywhere (first-run boot, the Settings menu, an empty-state prompt).
  wizardOpen: boolean;
  setWizardOpen: (v: boolean) => void;
  // The full-window setup is showing: the window blurs the desktop more under it.
  setupVisible: boolean;
  setSetupVisible: (v: boolean) => void;

  showPorts: boolean;
  togglePorts: () => void;

  allSessions: RemoteSession[];
  tiles: Tile[];
  activeId: string | null;
  refreshing: boolean;
  // Bumped whenever the grid is reshaped (tile added/removed, workspace switch,
  // layout/column change). Terminals watch it and force a clean tmux redraw so a
  // resize triggered by another tile never leaves them with paint artifacts.
  refreshNonce: number;

  loadSessions: () => Promise<void>;
  openSession: (name: string, cwd?: string, host?: string) => void;
  openWindow: (w: RemoteWindow, displayName: string, host?: string) => void;
  /**
   * Keeps window tiles' window ids tied to the session they were read from:
   * tiles without one (or whose id is not yet tied) are looked up, and so is
   * every window tile on `recheckHost` (its terminal server was replaced).
   */
  recordWindowIds: (recheckHost?: string) => Promise<void>;
  closeTile: (id: string) => void;
  /** Opens a file tile for `file` in `workspaceId`, its editor on the file at
   *  full size and rooted at `root`; a tile already open for it is only
   *  revealed. `host` is the ssh target of the device holding the file
   *  (omitted or "" for this device); an invalid one throws. Returns the tile id. */
  openFileTile: (file: string, root: string, workspaceId: string, host?: string) => string;
  /** Opens a folder tile for `folder` in `workspaceId`, its editor rooted at
   *  the folder with the tree shown and no file open; a tile already open for
   *  it is only revealed. `host` as for openFileTile. Returns the tile id. */
  openFolderTile: (folder: string, workspaceId: string, host?: string) => string;
  /** Shows a tile: switches to its workspace, unhides and focuses it. */
  revealTile: (id: string) => void;
  /** Puts session tile `sessionId` in file or folder tile `fileId`'s grid
   *  position and workspace, with that tile's editor, and removes it. */
  replaceFileTile: (fileId: string, sessionId: string) => void;
  reorderTile: (fromId: string, toId: string) => void;
  /** Puts back a saved workspace layout (see workspaceSnapshots): these tiles
   *  in this order among the positions they hold, with their sizes, titles,
   *  hidden state and editors, and the workspace's columns. */
  applyWorkspaceLayout: (workspaceId: string, layout: { tiles: { id: string; name: string; span?: { c: number; r: number }; title?: string; hidden?: boolean; code?: TileCode }[]; columns?: number }) => void;
  moveTileToEnd: (id: string) => void;
  setActive: (id: string) => void;
  seedPreview: () => void;

  // Each window can flip into an inline code editor rooted at its own folder,
  // keyed by the tile id. The terminal stays alive underneath while it is open.
  tileCode: Record<string, TileCode>;
  toggleTileCode: (id: string, defaultRoot?: string) => void;
  setTileCodeLayout: (id: string, layout: TileCodeLayout) => void;
  setTileCodeSizes: (id: string, sizes: Pick<TileCode, "split" | "treeWidth">) => void;
  setTileCodeRoot: (id: string, root: string) => void;
  setTileCodePath: (id: string, path: string) => void;
  closeTileFile: (id: string) => void;
  /** Opens the tile's editor on a folder, and on a file of it. */
  openTileFile: (id: string, root: string, path?: string) => void;
  setTileCodeView: (id: string, view: TileCodeView) => void;
  /** Shows a served page where the editor opens; an empty one waits for the session's server. */
  openTilePage: (id: string, page: string) => void;
  closeTilePage: (id: string) => void;
  /** Shows or hides the editor's left pane (file tree or changes). */
  setTileCodeTree: (id: string, open: boolean) => void;
  /** Opens the tile's editor (rooted at its current folder, else `folder`) on
   *  the Changes view. */
  openTileChanges: (id: string, folder: string) => void;
  /** Bumped by openTileChanges so a panel already on Changes shows its list again (not persisted). */
  changesReveal: Record<string, number>;
}

// Per-device RDP account (the password lives in the Keychain under
// keychainService) plus what the last launch found on the device.
export interface DeviceRdp {
  user: string;
  keychainService: string;
  port?: number; // RDP port on the device (the headless daemon uses its own)
  mode?: string; // "headless" or "session"
}

export type TileCodeLayout = "full" | "side-by-side" | "stacked";

export interface TileCode {
  open: boolean;
  layout?: TileCodeLayout;
  split?: number; // terminal share of the tile body when split, 0-1
  treeWidth?: number; // file tree width in px
  root?: string;
  path?: string;
  view?: TileCodeView; // left pane: absent means "files"
  tree?: false; // left pane hidden; absent means shown
  page?: string; // a served page is shown in the editor's place; empty while none is chosen
}

export type TileCodeView = "files" | "changes";
// Stored entries are unvalidated JSON, so anything but "changes" is the file tree.
export function tileCodeView(code: TileCode | undefined): TileCodeView {
  return code?.view === "changes" ? "changes" : "files";
}

// Always keep a "This Mac" local device (the machine running the app), and
// make it the first entry so it is the default current device. Drop any stale
// pre-seeded "devbox" placeholder that was never actually added by the user.
const initialDevices = ((): Device[] => {
  const loaded = uniqueById(loadValid(DEVICES_KEY, listOf(parseDevice), DEFAULT_DEVICES)).filter(
    (d) => d.id !== "devbox",
  );
  const withoutMac = loaded.filter((d) => d.id !== THIS_MAC.id);
  // The local device is always this machine; only the name it was given is kept.
  const savedName = cleanDeviceName(loaded.find((d) => d.id === THIS_MAC.id)?.name ?? "");
  return [savedName ? { ...THIS_MAC, name: savedName } : THIS_MAC, ...withoutMac];
})();

// The saved workspaces. Until a default is saved it is the first launch's own
// workspace, which held every session without a workspace of its own.
const { workspaces: initialWorkspaces, defaultWorkspaceId: initialDefaultWorkspaceId } = normalizeWorkspaces(
  uniqueById(loadValid(WORKSPACES_KEY, listOf(parseWorkspace), INITIAL_WORKSPACES))
    .map((w) => (w.name === "main" ? { ...w, name: "Main", short: "M" } : w)),
  loadValid(DEFAULT_WORKSPACE_KEY, (value) => (text(value) ? value : undefined), INITIAL_WORKSPACES[0].id),
);

// Session assignments to workspaces that no longer exist would hide those
// tiles from every workspace but All: they belong to the default one instead.
const initialSessionWs = ((): Record<string, string> => {
  const known = new Set(initialWorkspaces.map((workspace) => workspace.id));
  const saved = loadValid(SESSIONWS_KEY, recordOf((value) => (text(value) ? value : undefined)), {});
  return Object.fromEntries(Object.entries(saved).filter(([, workspaceId]) => known.has(workspaceId)));
})();

// Both lists are stored together so selectors return stable references.
function deviceLists(devices: Device[]): Pick<ConsoleState, "devices" | "activeDevices"> {
  return { devices, activeDevices: devices.filter((device) => !device.disabled) };
}

/** The tiles a workspace shows on the canvas, in order. */
function shownTileIds(state: GridState & Pick<ConsoleState, "tiles">, workspaceId: string): string[] {
  return state.tiles.filter((t) => inGrid(state, workspaceId, t)).map((t) => t.id);
}

// Restores every workspace these tiles are maximized in (they left the grid
// or moved); the original object when there is none.
function withoutFullTiles(fullTiles: Record<string, string>, ids: readonly string[]): Record<string, string> {
  const kept = Object.entries(fullTiles).filter(([, tileId]) => !ids.includes(tileId));
  return kept.length === Object.keys(fullTiles).length ? fullTiles : Object.fromEntries(kept);
}

// A tile being opened shows, even if one with its id was hidden when it closed.
function withoutHidden(hiddenTiles: string[], id: string): string[] {
  if (!hiddenTiles.includes(id)) return hiddenTiles;
  const kept = hiddenTiles.filter((hidden) => hidden !== id);
  persist(HIDDEN_KEY, kept);
  return kept;
}

const newWorkspaceId = (offset = 0): string => `ws-${(Date.now() + offset).toString(36)}`;

export const useStore = create<ConsoleState>((set, get) => ({
  // On unless the user turned it off: a saved false is kept.
  semiTransparent: load<unknown>(TRANSPARENCY_KEY, true) !== false,
  setSemiTransparent: (enabled) => {
    persist(TRANSPARENCY_KEY, enabled);
    set({ semiTransparent: enabled, transparencyNotice: null });
  },
  transparencyNotice: null,
  grayscale: load<unknown>(GRAYSCALE_KEY, false) === true,
  setGrayscale: (enabled) => {
    persist(GRAYSCALE_KEY, enabled);
    set({ grayscale: enabled });
  },
  animatedBackground: load<unknown>(ANIMATED_BACKGROUND_KEY, false) === true,
  setAnimatedBackground: (enabled) => {
    persist(ANIMATED_BACKGROUND_KEY, enabled);
    set({ animatedBackground: enabled });
  },
  hiddenBarItems: validHiddenBarItems(load<unknown>(HIDDEN_BAR_ITEMS_KEY, [])),
  setBarItemShown: (id, shown) => {
    const hidden = get().hiddenBarItems.filter(item => item !== id);
    const next = shown ? hidden : [...hidden, id];
    persist(HIDDEN_BAR_ITEMS_KEY, next);
    set({ hiddenBarItems: next });
  },
  spacing: validSpacing(load<unknown>(SPACING_KEY, SPACING_RANGE.default)),
  setSpacing: (value) => {
    const next = validSpacing(value);
    persist(SPACING_KEY, next);
    set({ spacing: next });
  },
  transparencyOptions: transparencyOptions(loadValid<Partial<TransparencyOptions>>(TRANSPARENCY_OPTIONS_KEY, (value) => (isFields(value) ? value : undefined), {})),
  setTransparencyOptions: (options) => {
    const next = transparencyOptions({ ...get().transparencyOptions, ...options });
    persist(TRANSPARENCY_OPTIONS_KEY, next);
    set({ transparencyOptions: next });
  },
  setTransparencyNotice: (notice) => set({ transparencyNotice: notice }),
  themeId: (() => {
    const saved = loadValid(THEME_KEY, (value) => (text(value) ? value : undefined), DEFAULT_THEME_ID);
    const mode = migrateThemeId(saved);
    if (mode !== saved) persist(THEME_KEY, mode);
    return mode;
  })(),
  setTheme: (id) => {
    const selected = themeById(id).id;
    persist(THEME_KEY, selected);
    set({ themeId: selected });
  },

  connection: parseConnection(loadConnection()) ?? { host: null },
  setHost: (host) => {
    const connection = { host };
    saveConnection(connection);
    set({ connection });
  },

  workspaces: initialWorkspaces,
  defaultWorkspaceId: initialDefaultWorkspaceId,
  showAllWorkspace: load<unknown>(SHOW_ALL_WORKSPACE_KEY, true) !== false,
  setShowAllWorkspace: (shown) => {
    persist(SHOW_ALL_WORKSPACE_KEY, shown);
    set({ showAllWorkspace: shown });
    if (!shown && get().activeWorkspaceId === ALL_WORKSPACE_ID) get().setWorkspace(get().defaultWorkspaceId);
  },
  activeWorkspaceId: initialDefaultWorkspaceId,
  fullTiles: {},
  setFullTile: (workspaceId, tileId) => set((state) => {
    if ((state.fullTiles[workspaceId] ?? null) === tileId) return state;
    const fullTiles = { ...state.fullTiles };
    if (tileId === null) delete fullTiles[workspaceId];
    else fullTiles[workspaceId] = tileId;
    return { fullTiles };
  }),
  setWorkspace: (id) => {
    if (id === ALL_WORKSPACE_ID && !get().showAllWorkspace) return;
    set((state) => {
      // A workspace left with a maximized tile comes back to it. Otherwise it
      // opens on the session that worked there last. With none, the active
      // tile stays when it shows there, else its first tile is active:
      // nothing focused after a switch feels dead.
      const visible = shownTileIds(state, id);
      const full = visible.includes(state.fullTiles[id]) ? state.fullTiles[id] : undefined;
      const worked = id === state.activeWorkspaceId ? undefined : lastWorkedTile(visible);
      const active = full ?? worked ?? (state.activeId !== null && visible.includes(state.activeId) ? state.activeId : visible[0]);
      return {
        activeWorkspaceId: id,
        refreshNonce: state.refreshNonce + 1,
        ...(active ? { activeId: active } : {}),
      };
    });
  },
  reorderWorkspace: (id, targetId, placement) => set((state) => {
    const source = state.workspaces.find((workspace) => workspace.id === id);
    if (!source || id === targetId || !state.workspaces.some((workspace) => workspace.id === targetId)) return state;
    const workspaces = state.workspaces.filter((workspace) => workspace.id !== id);
    const target = workspaces.findIndex((workspace) => workspace.id === targetId);
    workspaces.splice(target + (placement === "after" ? 1 : 0), 0, source);
    if (workspaces.every((workspace, index) => workspace.id === state.workspaces[index].id)) return state;
    persist(WORKSPACES_KEY, workspaces);
    return { workspaces };
  }),
  addWorkspace: (name, icon, color) => {
    const trimmed = name.trim();
    if (!trimmed) return;
    const id = newWorkspaceId();
    const ws: Workspace = { id, name: trimmed, short: markFor(trimmed), icon, color };
    const workspaces = [...get().workspaces, ws];
    persist(WORKSPACES_KEY, workspaces);
    set({ workspaces });
    get().setWorkspace(id);
  },
  importWorkspaces: (added) => {
    const entries = added.flatMap((entry) => (entry.name.trim() ? [{ ...entry, name: entry.name.trim() }] : []));
    if (!entries.length) return [];
    const state = get();
    const ids = entries.map((_entry, index) => newWorkspaceId(index));
    const workspaces = [...state.workspaces, ...entries.map((entry, index): Workspace => ({
      id: ids[index], name: entry.name, short: markFor(entry.name), icon: entry.icon, color: entry.color, ...(entry.hidden ? { hidden: true } : {}),
    }))];
    const workspaceColumns = { ...state.workspaceColumns };
    entries.forEach((entry, index) => { if (entry.columns !== undefined) workspaceColumns[ids[index]] = entry.columns; });
    persist(WORKSPACES_KEY, workspaces);
    persist(WSCOLUMNS_KEY, workspaceColumns);
    set({ workspaces, workspaceColumns });
    return ids;
  },
  removeWorkspace: (id) => {
    const state = get();
    const remaining = state.workspaces.filter((w) => w.id !== id);
    if (remaining.length === 0 || remaining.length === state.workspaces.length) return; // always keep at least one
    // The default one's role, with the sessions that have no workspace of
    // their own, passes to the first visible one left.
    const { workspaces, defaultWorkspaceId } = normalizeWorkspaces(remaining, state.defaultWorkspaceId);
    const sessionWs = { ...state.sessionWs };
    for (const k of Object.keys(sessionWs)) {
      if (sessionWs[k] === id) sessionWs[k] = defaultWorkspaceId;
    }
    // Its tile sizes go with it; a workspace made later never inherits them.
    const tileSpan = { ...state.tileSpan };
    delete tileSpan[id];
    const fullTiles = { ...state.fullTiles };
    delete fullTiles[id];
    persist(WORKSPACES_KEY, workspaces);
    persist(DEFAULT_WORKSPACE_KEY, defaultWorkspaceId);
    persist(SESSIONWS_KEY, sessionWs);
    persist(TILESPAN_KEY, tileSpan);
    set({ workspaces, defaultWorkspaceId, sessionWs, tileSpan, fullTiles });
    if (state.activeWorkspaceId === id) get().setWorkspace(defaultWorkspaceId);
  },
  setWorkspaceHidden: (id, hidden) => {
    const state = get();
    const current = state.workspaces.find((w) => w.id === id);
    if (!current || !!current.hidden === hidden) return;
    if (hidden && state.workspaces.every((w) => w.id === id || w.hidden)) return; // always keep one visible
    const { workspaces, defaultWorkspaceId } = normalizeWorkspaces(
      state.workspaces.map((w) => (w.id === id ? { ...w, hidden: hidden || undefined } : w)), state.defaultWorkspaceId);
    // The default workspace is never hidden, so another takes over. Sessions
    // it held without an assignment stay with it, hidden.
    let { sessionWs } = state;
    if (defaultWorkspaceId !== state.defaultWorkspaceId) {
      sessionWs = { ...sessionWs };
      for (const tile of state.tiles) sessionWs[wsKeyOf(tile)] ??= id;
      persist(SESSIONWS_KEY, sessionWs);
    }
    persist(WORKSPACES_KEY, workspaces);
    persist(DEFAULT_WORKSPACE_KEY, defaultWorkspaceId);
    set({ workspaces, defaultWorkspaceId, sessionWs });
    if (hidden && state.activeWorkspaceId === id) get().setWorkspace(defaultWorkspaceId);
    // All gains or loses these tiles: its active one must still show there.
    else if (state.activeWorkspaceId === ALL_WORKSPACE_ID) get().setWorkspace(ALL_WORKSPACE_ID);
  },

  renameWorkspace: (id, name) => {
    const trimmed = name.trim();
    if (!trimmed) return;
    const workspaces = get().workspaces.map((w) =>
      w.id === id ? { ...w, name: trimmed, short: markFor(trimmed) } : w,
    );
    persist(WORKSPACES_KEY, workspaces);
    set({ workspaces });
  },
  setWorkspaceIcon: (id, icon) => {
    const workspaces = get().workspaces.map((w) =>
      w.id === id ? { ...w, icon } : w,
    );
    persist(WORKSPACES_KEY, workspaces);
    set({ workspaces });
  },
  setWorkspaceColor: (id, color) => {
    const workspaces = get().workspaces.map((w) =>
      w.id === id ? { ...w, color } : w,
    );
    persist(WORKSPACES_KEY, workspaces);
    set({ workspaces });
  },

  sessionWs: initialSessionWs,
  assignSession: (name, wsId) => {
    const state = get();
    const sessionWs = { ...state.sessionWs, [name]: wsId };
    persist(SESSIONWS_KEY, sessionWs);
    // Moved, its tiles no longer fill the workspace they left (All still shows them).
    const moved = new Set(state.tiles.filter((tile) => wsKeyOf(tile) === name && tileWorkspaceId(state, tile) !== wsId).map((tile) => tile.id));
    const left = Object.entries(state.fullTiles).filter(([workspaceId, tileId]) => workspaceId === ALL_WORKSPACE_ID || !moved.has(tileId));
    set({ sessionWs, ...(left.length < Object.keys(state.fullTiles).length ? { fullTiles: Object.fromEntries(left) } : {}) });
  },

  hiddenTiles: loadValid(HIDDEN_KEY, listOf((value) => (typeof value === "string" ? value : undefined)), []),
  hideTile: (name) => {
    const hiddenTiles = [...new Set([...get().hiddenTiles, name])];
    persist(HIDDEN_KEY, hiddenTiles);
    set({ hiddenTiles, fullTiles: withoutFullTiles(get().fullTiles, [name]) });
  },
  unhideTile: (name) => {
    const hiddenTiles = get().hiddenTiles.filter((n) => n !== name);
    persist(HIDDEN_KEY, hiddenTiles);
    set({ hiddenTiles });
  },
  detachedTiles: loadValid(DETACHED_KEY, listOf((value) => (typeof value === "string" ? value : undefined)), []),
  detachTile: (id) => {
    const state = get();
    if (state.detachedTiles.includes(id) || !sessionTileById(state.tiles, id)) return;
    const detachedTiles = [...state.detachedTiles, id];
    persist(DETACHED_KEY, detachedTiles);
    set({ detachedTiles, fullTiles: withoutFullTiles(state.fullTiles, [id]) });
  },
  reattachTile: (id) => {
    const detachedTiles = get().detachedTiles.filter((entry) => entry !== id);
    if (detachedTiles.length === get().detachedTiles.length) return;
    persist(DETACHED_KEY, detachedTiles);
    set({ detachedTiles });
  },
  tileObserved: {},
  setTileObserved: (id, visible) => {
    if (get().tileObserved[id] === visible) return;
    set((state) => ({ tileObserved: { ...state.tileObserved, [id]: visible } }));
  },
  clearTileObserved: (id) => {
    if (!(id in get().tileObserved)) return;
    set((state) => {
      const tileObserved = { ...state.tileObserved };
      delete tileObserved[id];
      return { tileObserved };
    });
  },

  ...deviceLists(initialDevices),
  addDevice: (name, host, user) => {
    const trimmed = name.trim();
    const h = host.trim();
    if (!trimmed || !h) return;
    const device: Device = {
      id: `dev-${Date.now().toString(36)}`,
      name: trimmed,
      host: h,
      user: user?.trim() || undefined,
    };
    const devices = [...get().devices, device];
    persist(DEVICES_KEY, devices);
    set(deviceLists(devices));
  },
  removeDevice: (id) => {
    if (id === "this-mac") return; // the local machine is always present
    if (!get().devices.some(device => device.id === id)) return;
    const devices = get().devices.filter((d) => d.id !== id);
    persist(DEVICES_KEY, devices);
    set(deviceLists(devices));
  },
  renameDevice: (id, name) => {
    const cleaned = cleanDeviceName(name);
    const current = get().devices.find((device) => device.id === id);
    if (!cleaned || !current) return false;
    if (current.name === cleaned) return true;
    const devices = get().devices.map((d) => (d.id === id ? { ...d, name: cleaned } : d));
    persist(DEVICES_KEY, devices);
    set(deviceLists(devices));
    return true;
  },
  setDeviceDisabled: (id, disabled) => {
    if (id === THIS_MAC.id) return; // the local machine always stays enabled
    const current = get().devices.find(device => device.id === id);
    if (!current || !!current.disabled === disabled) return;
    const devices = get().devices.map((d) => d.id !== id ? d : disabled ? { ...d, disabled: true } : { id: d.id, name: d.name, host: d.host, user: d.user });
    persist(DEVICES_KEY, devices);
    set(deviceLists(devices));
  },

  deviceRdp: loadValid(DEVICE_RDP_KEY, recordOf(parseDeviceRdp), {}),
  setDeviceRdp: (id, cfg) => {
    const deviceRdp = { ...get().deviceRdp, [id]: cfg };
    persist(DEVICE_RDP_KEY, deviceRdp);
    set({ deviceRdp });
  },

  tileTitles: loadValid(TILETITLES_KEY, recordOf((value) => (text(value) ? value : undefined)), {}),
  renameTile: (id, title) => {
    const tileTitles = { ...get().tileTitles };
    const trimmed = title.trim();
    if (trimmed) tileTitles[id] = trimmed;
    else delete tileTitles[id];
    persist(TILETITLES_KEY, tileTitles);
    set({ tileTitles });
  },
  renameSessionTiles: (host, oldName, newName) => {
    const moved: Record<string, string> = {};
    set((state) => {
      const hostOf = (tile: Session) => tile.host ?? state.connection.host ?? "";
      if (oldName === newName) return {};
      const oldLabel = `${tileTitle(oldName)} · `;
      const renamed = (tile: Session): Session => {
        const prefix = tile.host ? `${tile.host}::` : "";
        if (tile.window === undefined) return { ...tile, id: prefix + newName, name: newName, ...(tile.session !== undefined ? { session: newName } : {}) };
        // A window tile's name starts with its session's display name.
        const name = tile.name.startsWith(oldLabel) ? `${tileTitle(newName)} · ${tile.name.slice(oldLabel.length)}` : tile.name;
        return { ...tile, id: `${prefix}${newName}::w::${tile.window}`, session: newName, name };
      };
      // Old tile id → the tile before and after.
      const renamedTiles = new Map<string, { before: Session; after: Session }>();
      for (const tile of state.tiles) {
        if (isSessionTile(tile) && hostOf(tile) === host && (tile.session ?? tile.name) === oldName) {
          const after = renamed(tile);
          renamedTiles.set(tile.id, { before: tile, after });
          moved[tile.id] = after.id;
        }
      }
      const pairs = Object.entries(moved);
      if (!pairs.length) return {};
      const renamedId = (id: string) => (Object.hasOwn(moved, id) ? moved[id] : id);
      const targets = new Set(Object.values(moved));
      // The device just accepted the name, so a tile still open under one of
      // the new ids shows a session that no longer exists: the renamed tile
      // takes its place.
      const tiles = state.tiles.filter((tile) => renamedTiles.has(tile.id) || !targets.has(tile.id)).map((tile) => renamedTiles.get(tile.id)?.after ?? tile);
      // Every per-tile entry moves to the new id. Whatever a closed tile left
      // under a new id is dropped first, so nothing old is inherited.
      const rekey = <T,>(map: Record<string, T>): Record<string, T> => {
        const next = { ...map };
        for (const to of targets) delete next[to];
        for (const [from, to] of pairs) {
          if (Object.hasOwn(map, from)) next[to] = map[from];
          delete next[from];
        }
        return next;
      };
      const tileTitles = rekey(state.tileTitles);
      // The session is named for real now: no override hides its name,
      // except the typed one when the name alone would display differently.
      for (const { after } of renamedTiles.values()) {
        if (after.window !== undefined) continue;
        delete tileTitles[after.id];
        if (tileTitle(newName) !== newName) tileTitles[after.id] = newName;
      }
      // The workspace is kept per session (window tiles share its key).
      const keys = new Map([...renamedTiles.values()].map(({ before, after }) => [wsKeyOf(before), wsKeyOf(after)]));
      const sessionWs = { ...state.sessionWs };
      for (const to of keys.values()) delete sessionWs[to];
      for (const [from, to] of keys) {
        if (Object.hasOwn(state.sessionWs, from)) sessionWs[to] = state.sessionWs[from];
        delete sessionWs[from];
      }
      const hiddenTiles = state.hiddenTiles.filter((id) => !targets.has(id)).map(renamedId);
      // A detached tile stays detached under its new id. Its window is labelled
      // by the id, so it reopens as a new window (src/tileWindows.ts), in the
      // same place.
      const detachedTiles = state.detachedTiles.filter((id) => !targets.has(id)).map(renamedId);
      for (const id of state.detachedTiles) if (renamedId(id) !== id) moveTileWindowFrame(id, renamedId(id));
      const tileCode = rekey(state.tileCode);
      const tileSpan = mapSpans(state.tileSpan, rekey);
      const tileUsageItems = rekey(state.tileUsageItems);
      // Auto compact is kept per device and session (autoCompactKey).
      const compactKey = (session: string) => `${host}\n${session}\n`;
      const tileUsageAutoCompact = Object.fromEntries(Object.entries(state.tileUsageAutoCompact)
        .filter(([key]) => !key.startsWith(compactKey(newName)))
        .map(([key, percent]) => [key.startsWith(compactKey(oldName)) ? compactKey(newName) + key.slice(compactKey(oldName).length) : key, percent]));
      persist(TILE_USAGE_AUTO_COMPACT_KEY, tileUsageAutoCompact);
      persist(TILE_USAGE_ITEMS_KEY, tileUsageItems);
      persist(TILES_KEY, tiles);
      persist(TILETITLES_KEY, tileTitles);
      persist(SESSIONWS_KEY, sessionWs);
      persist(HIDDEN_KEY, hiddenTiles);
      persist(DETACHED_KEY, detachedTiles);
      persist(TILECODE_KEY, tileCode);
      persist(TILESPAN_KEY, tileSpan);
      return {
        tiles, tileTitles, sessionWs, hiddenTiles, detachedTiles, tileCode, tileSpan, tileUsageItems, tileUsageAutoCompact,
        tileObserved: rekey(state.tileObserved), changesReveal: rekey(state.changesReveal),
        fullTiles: Object.fromEntries(Object.entries(state.fullTiles).map(([workspaceId, id]) => [workspaceId, renamedId(id)])),
        activeId: state.activeId !== null ? renamedId(state.activeId) : null,
        refreshNonce: state.refreshNonce + 1,
      };
    });
    return moved;
  },
  renameWindowTile: (tileId, windowName) =>
    set((state) => {
      const tile = sessionTileById(state.tiles, tileId);
      const session = tile?.session;
      if (!tile || tile.window === undefined || !session) return {};
      const tiles = state.tiles.map((entry) => (entry.id === tileId ? { ...tile, name: `${tileTitle(session)} · ${windowName}` } : entry));
      const tileTitles = { ...state.tileTitles };
      delete tileTitles[tileId];
      persist(TILES_KEY, tiles);
      persist(TILETITLES_KEY, tileTitles);
      return { tiles, tileTitles };
    }),
  forgetTileState: (ids) =>
    set((state) => {
      // An open tile keeps its own state; only leftovers of closed ones go.
      const stale = ids.filter((id) => !state.tiles.some((tile) => tile.id === id));
      if (!stale.some((id) => id in state.tileTitles || id in state.tileCode || id in state.tileUsageItems || Object.values(state.tileSpan).some((map) => Object.hasOwn(map, id)) || state.hiddenTiles.includes(id))) return {};
      const drop = <T,>(map: Record<string, T>): Record<string, T> => {
        const next = { ...map };
        for (const id of stale) delete next[id];
        return next;
      };
      const tileTitles = drop(state.tileTitles);
      const tileCode = drop(state.tileCode);
      const tileUsageItems = drop(state.tileUsageItems);
      persist(TILE_USAGE_ITEMS_KEY, tileUsageItems);
      const tileSpan = dropTileSpans(state.tileSpan, stale);
      const hiddenTiles = state.hiddenTiles.filter((id) => !stale.includes(id));
      persist(TILETITLES_KEY, tileTitles);
      persist(TILECODE_KEY, tileCode);
      persist(TILESPAN_KEY, tileSpan);
      persist(HIDDEN_KEY, hiddenTiles);
      return { tileTitles, tileCode, tileSpan, tileUsageItems, hiddenTiles };
    }),

  tileSpan: loadTileSpans(),
  setTileSpan: (workspaceId, id, c, r) => {
    const current = get().tileSpan;
    const tileSpan = { ...current, [workspaceId]: { ...workspaceSpans(current, workspaceId), [id]: { c, r } } };
    persist(TILESPAN_KEY, tileSpan);
    set((state) => ({ tileSpan, refreshNonce: state.refreshNonce + 1 }));
  },
  clearTileSpan: (workspaceId, id) => {
    const current = get().tileSpan;
    if (!Object.hasOwn(workspaceSpans(current, workspaceId), id)) return;
    const map = { ...current[workspaceId] };
    delete map[id];
    const tileSpan = { ...current };
    if (Object.keys(map).length) tileSpan[workspaceId] = map;
    else delete tileSpan[workspaceId];
    persist(TILESPAN_KEY, tileSpan);
    set((state) => ({ tileSpan, refreshNonce: state.refreshNonce + 1 }));
  },
  autoArrange: (workspaceId) => {
    const state = get();
    // Only this workspace's sizes: the same tiles keep theirs in the others.
    const visible = new Set(state.tiles.filter((tile) => tileInWorkspace(state, workspaceId, tile)).map((tile) => tile.id));
    const cleared = Object.keys(workspaceSpans(state.tileSpan, workspaceId)).filter((id) => visible.has(id)).length;
    const tileSpan = { ...state.tileSpan };
    delete tileSpan[workspaceId];
    const workspaceColumns = { ...state.workspaceColumns, [workspaceId]: AUTO_COLUMNS };
    persist(TILESPAN_KEY, tileSpan);
    persist(WSCOLUMNS_KEY, workspaceColumns);
    set((current) => ({ tileSpan, workspaceColumns, refreshNonce: current.refreshNonce + 1 }));
    return cleared;
  },

  // Fall back to the old global columns value for workspaces without their own;
  // without either the canvas arranges itself.
  defaultColumns: loadValid(COLUMNS_KEY, parseColumns, AUTO_COLUMNS),
  workspaceColumns: loadValid(WSCOLUMNS_KEY, recordOf(parseColumns), {}),
  setColumns: (n, workspaceId) => {
    const id = workspaceId ?? get().activeWorkspaceId;
    const workspaceColumns = { ...get().workspaceColumns, [id]: n };
    persist(WSCOLUMNS_KEY, workspaceColumns);
    set((state) => ({ workspaceColumns, refreshNonce: state.refreshNonce + 1 }));
  },

  fontSize: loadValid(FONT_KEY, (value) => (finite(value) ? clampFontSize(value) : undefined), FONT_SIZE.default),
  setFontSize: (n) => {
    const clamped = clampFontSize(n);
    persist(FONT_KEY, clamped);
    set({ fontSize: clamped });
  },
  cursorBlink: loadValid(CURSOR_KEY, bool, true),
  setCursorBlink: (v) => {
    persist(CURSOR_KEY, v);
    set({ cursorBlink: v });
  },
  tileUsageItems: loadValid(TILE_USAGE_ITEMS_KEY, recordOf(parseTileUsageItems), {}),
  setTileUsageShown: (id, item, shown) => {
    const items = (get().tileUsageItems[id] ?? DEFAULT_TILE_USAGE).filter((entry) => entry !== item);
    const tileUsageItems = { ...get().tileUsageItems, [id]: shown ? [...items, item] : items };
    persist(TILE_USAGE_ITEMS_KEY, tileUsageItems);
    set({ tileUsageItems });
  },
  tileUsageAutoCompact: loadValid(TILE_USAGE_AUTO_COMPACT_KEY, recordOf(autoCompactPercent), {}),
  setTileUsageAutoCompact: (key, percent) => {
    const next = { ...get().tileUsageAutoCompact };
    delete next[key];
    const valid = percent === null ? undefined : autoCompactPercent(percent);
    // Set last, so the oldest settings (of panes long gone) are the ones dropped.
    if (valid !== undefined) next[key] = valid;
    const keys = Object.keys(next);
    for (const old of keys.slice(0, Math.max(0, keys.length - AUTO_COMPACT_LIMIT))) delete next[old];
    persist(TILE_USAGE_AUTO_COMPACT_KEY, next);
    set({ tileUsageAutoCompact: next });
  },
  copyOnSelect: loadValid(COPY_ON_SELECT_KEY, bool, false),
  setCopyOnSelect: (v) => {
    persist(COPY_ON_SELECT_KEY, v);
    set({ copyOnSelect: v });
  },
  optionAsMeta: loadValid(OPTION_AS_META_KEY, bool, false),
  setOptionAsMeta: (v) => {
    persist(OPTION_AS_META_KEY, v);
    set({ optionAsMeta: v });
  },
  terminalScrollbar: loadValid(SCROLLBAR_KEY, bool, false),
  setTerminalScrollbar: (v) => {
    persist(SCROLLBAR_KEY, v);
    set({ terminalScrollbar: v });
  },
  idleShade: loadValid(IDLE_SHADE_KEY, bool, true),
  setIdleShade: (v) => {
    persist(IDLE_SHADE_KEY, v);
    set({ idleShade: v });
  },
  osc52Clipboard: loadValid(OSC52_KEY, bool, false),
  setOsc52Clipboard: (v) => {
    persist(OSC52_KEY, v);
    set({ osc52Clipboard: v });
  },
  autoTrustFolders: loadValid(AUTO_TRUST_KEY, bool, false),
  setAutoTrustFolders: (v) => {
    persist(AUTO_TRUST_KEY, v);
    set({ autoTrustFolders: v });
  },
  refreshReminder: loadValid(REFRESH_REMINDER_KEY, bool, true),
  setRefreshReminder: (v) => {
    persist(REFRESH_REMINDER_KEY, v);
    set({ refreshReminder: v });
  },

  settingsOpen: false,
  setSettingsOpen: (v) => set({ settingsOpen: v }),

  wizardOpen: false,
  setWizardOpen: (v) => set({ wizardOpen: v }),
  setupVisible: false,
  setSetupVisible: (v) => set({ setupVisible: v }),

  showPorts: false,
  togglePorts: () => set((s) => ({ showPorts: !s.showPorts })),

  allSessions: [],
  tiles: uniqueById(loadValid(TILES_KEY, listOf(parseTile), [])).filter(tile => isFileTile(tile) || (tile.session ?? tile.name) !== QUICK_CHAT_SESSION),
  activeId: null,
  refreshing: false,
  refreshNonce: 0,

  loadSessions: async () => {
    const load = ++sessionLoads;
    // Read before anything below saves the tiles. A saved empty list is a
    // canvas the user cleared, not a first run.
    const firstRun = localStorage.getItem(TILES_KEY) === null;
    set({ refreshing: true });
    try {
      // Retry a few times: the devbox server may be briefly unreachable (e.g.
      // autoforward still catching up), and a single failed fetch must not
      // leave the list stuck on "no sessions".
      let all: RemoteSession[] | null = null;
      for (let attempt = 0; attempt < 4; attempt++) {
        try {
          all = await listSessions(get().connection);
          break;
        } catch {
          await new Promise((r) => setTimeout(r, 700));
        }
      }
      if (all === null) return; // keep whatever was shown before
      // A load started later has answered already: this list is older.
      if (load < shownSessionLoad) return;
      shownSessionLoad = load;

      // Quick Chat owns its terminal in the dropdown, outside the workspace grid.
      all = all.filter(session => session.name !== QUICK_CHAT_SESSION);
      set({ allSessions: all });

      if (!HAS_TAURI) {
        try {
          const wins = (await fetchWindows()).filter(window => window.session !== QUICK_CHAT_SESSION);
          if (load < shownSessionLoad) return;

          // One-time: surface the extra windows of multi-window sessions
          // (agent codex/claude tabs) as their own tiles.
          if (!localStorage.getItem("pzza.seed.windows.v1")) {
            const counts: Record<string, number> = {};
            for (const w of wins) counts[w.session] = (counts[w.session] ?? 0) + 1;
            const tiles = [...get().tiles];
            const has = (id: string) => tiles.some((t) => t.id === id);
            for (const w of wins) {
              if ((counts[w.session] ?? 1) <= 1) continue; // single window: session tile covers it
              if (w.active && has(w.session)) continue; // active window shown by the session tile
              const id = `${w.session}::w::${w.window}`;
              if (has(id)) continue;
              tiles.push({
                id,
                name: `${tileTitle(w.session)} · ${w.windowName}`,
                session: w.session,
                window: w.window,
                ...(validWindowId(w.windowId) ? { windowId: w.windowId } : {}),
                command: w.command,
                path: w.path,
              });
            }
            persist(TILES_KEY, tiles);
            set({ tiles });
            localStorage.setItem("pzza.seed.windows.v1", "1");
          }
        } catch {
          /* windows optional */
        }
      }

      // First run with nothing saved: open every session so the whole devbox is
      // visible at a glance.
      if (firstRun && get().tiles.length === 0 && all.length > 0) {
        const tiles: Session[] = all.map((s) => ({ id: s.name, name: s.name }));
        persist(TILES_KEY, tiles);
        set({ tiles, activeId: tiles[0]?.id ?? null });
      }
      if (get().tiles.some(untiedWindowTile)) void get().recordWindowIds();
    } finally {
      if (load === sessionLoads) set({ refreshing: false });
    }
  },

  openSession: (name, cwd, host) =>
    set((state) => {
      if (name === QUICK_CHAT_SESSION) return state;
      // A remote session's tile id is namespaced by host so the same session
      // name on two devices never collides on the grid.
      const id = host ? `${host}::${name}` : name;
      if (state.tiles.some((t) => t.id === id)) return { activeId: id };
      const tile: Session = host !== undefined ? { id, name, session: name, host, cwd } : { id, name, cwd };
      const tiles = [...state.tiles, tile];
      persist(TILES_KEY, tiles);
      // Fresh tiles always start on the automatic grid layout: drop any span
      // saved by an earlier tile with the same id so an old explicit size
      // never leaks into a newly created session.
      const tileSpan = dropTileSpan(state.tileSpan, id);
      return { tiles, tileSpan, hiddenTiles: withoutHidden(state.hiddenTiles, id), activeId: id, refreshNonce: state.refreshNonce + 1 };
    }),

  openWindow: (w, displayName, host) =>
    set((state) => {
      if (w.session === QUICK_CHAT_SESSION) return state;
      const id = `${host ? `${host}::` : ""}${w.session}::w::${w.window}`;
      if (state.tiles.some((t) => t.id === id)) return { activeId: id };
      const tile: Session = {
        id,
        name: displayName,
        session: w.session,
        window: w.window,
        ...(validWindowId(w.windowId) ? { windowId: w.windowId } : {}),
        ...(host !== undefined ? { host } : {}),
        command: w.command,
        path: w.path,
      };
      const tiles = [...state.tiles, tile];
      persist(TILES_KEY, tiles);
      // Its id is tied to the window's session (or, opened by index alone by
      // app control, looked up) right away.
      queueMicrotask(() => void get().recordWindowIds());
      // Fresh tiles always start on the automatic grid layout (see openSession).
      const tileSpan = dropTileSpan(state.tileSpan, id);
      return { tiles, tileSpan, hiddenTiles: withoutHidden(state.hiddenTiles, id), activeId: id, refreshNonce: state.refreshNonce + 1 };
    }),

  // A window tile opened by index alone (app control, or saved without a
  // tied id) gets the id of the window at that index together with its
  // session's creation time, read from its device. After its terminal server
  // was replaced, ids read under the old one are replaced the same way. An
  // unreachable device is tried again on the next load.
  recordWindowIds: async (recheckHost) => {
    const hostOf = (tile: Session, state: ConsoleState) => tile.host ?? state.connection.host ?? "";
    const pending = get().tiles.filter(isSessionTile).filter((tile) => tile.window !== undefined &&
      (untiedWindowTile(tile) || (recheckHost !== undefined && hostOf(tile, get()) === recheckHost)));
    const hosts = [...new Set(pending.map((tile) => hostOf(tile, get())))];
    await Promise.all(hosts.map(async (host) => {
      let windows: LocatedWindow[];
      try { windows = await locateWindows(host); } catch { return; }
      set((state) => {
        let changed = false;
        const tiles = state.tiles.map((tile) => {
          if (!isSessionTile(tile) || tile.window === undefined || hostOf(tile, state) !== host) return tile;
          const row = windows.find((window) => window.session === (tile.session ?? tile.name) && window.window === tile.window);
          const identity = refreshedIdentity(tile, row);
          if (!identity || (identity.windowId === tile.windowId && identity.windowSessionCreatedAt === tile.windowSessionCreatedAt)) return tile;
          changed = true;
          return { ...tile, ...identity };
        });
        if (!changed) return state;
        persist(TILES_KEY, tiles);
        return { tiles };
      });
    }));
  },

  closeTile: (id) => {
    set((state) => {
      const tiles = state.tiles.filter((t) => t.id !== id);
      // Only a tile on screen takes over: becoming active marks a tile's
      // notifications as read.
      const activeId = state.activeId === id
        ? shownTileIds({ ...state, tiles }, state.activeWorkspaceId).at(-1) ?? null
        : state.activeId;
      persist(TILES_KEY, tiles);
      const tileObserved = { ...state.tileObserved };
      delete tileObserved[id];
      return { tiles, activeId, tileObserved, fullTiles: withoutFullTiles(state.fullTiles, [id]), refreshNonce: state.refreshNonce + 1 };
    });
  },

  openFileTile: (file, root, workspaceId, host) => {
    const target = editorTileTarget(file, host);
    const id = fileTileId(target.path, target.host);
    // A single file reads best on its own; the tree stays a click away.
    if (!get().tiles.some((tile) => tile.id === id)) set((state) => withEditorTile(state, { kind: "file", id, name: fileBaseName(target.path), file: target.path, ...target.onHost }, workspaceId, { root, path: target.path, tree: false }));
    get().revealTile(id);
    return id;
  },

  openFolderTile: (folder, workspaceId, host) => {
    const target = editorTileTarget(folder, host);
    const id = folderTileId(target.path, target.host);
    // A folder opens on its tree, ready to pick a file from.
    if (!get().tiles.some((tile) => tile.id === id)) set((state) => withEditorTile(state, { kind: "file", id, name: fileBaseName(target.path) || target.path, folder: target.path, ...target.onHost }, workspaceId, { root: target.path }));
    get().revealTile(id);
    return id;
  },

  revealTile: (id) => {
    const state = get();
    const tile = state.tiles.find((entry) => entry.id === id);
    if (!tile) return;
    state.setWorkspace(tileWorkspaceId(state, tile));
    if (state.hiddenTiles.includes(id)) state.unhideTile(id);
    get().setActive(id);
  },

  replaceFileTile: (fileId, sessionId) =>
    set((state) => {
      const session = state.tiles.find((tile) => tile.id === sessionId);
      if (!session || !isSessionTile(session) || !state.tiles.some((tile) => tile.id === fileId && isFileTile(tile))) return {};
      const tiles = state.tiles.filter((tile) => tile.id !== sessionId).map((tile) => (tile.id === fileId ? session : tile));
      const sessionWs = { ...state.sessionWs, [wsKeyOf(session)]: state.sessionWs[fileId] ?? state.defaultWorkspaceId };
      delete sessionWs[fileId];
      // The editor carries over as it was (root, open file, sizes), split so the
      // new terminal shows next to it.
      const tileCode = { ...state.tileCode };
      const code = tileCode[fileId];
      delete tileCode[fileId];
      if (code) tileCode[sessionId] = { ...code, open: true, layout: "side-by-side" };
      // In every workspace the terminal takes the file tile's size.
      const tileSpan = mapSpans(state.tileSpan, (map) => {
        if (!Object.hasOwn(map, fileId) && !Object.hasOwn(map, sessionId)) return map;
        const next = { ...map };
        delete next[fileId];
        if (Object.hasOwn(map, fileId)) next[sessionId] = map[fileId];
        else delete next[sessionId];
        return next;
      });
      const tileTitles = { ...state.tileTitles };
      delete tileTitles[fileId];
      const hiddenTiles = state.hiddenTiles.filter((hidden) => hidden !== fileId && hidden !== sessionId);
      const tileObserved = { ...state.tileObserved };
      delete tileObserved[fileId];
      persist(TILES_KEY, tiles);
      persist(SESSIONWS_KEY, sessionWs);
      persist(TILECODE_KEY, tileCode);
      persist(TILESPAN_KEY, tileSpan);
      persist(TILETITLES_KEY, tileTitles);
      persist(HIDDEN_KEY, hiddenTiles);
      return { tiles, sessionWs, tileCode, tileSpan, tileTitles, hiddenTiles, tileObserved, fullTiles: withoutFullTiles(state.fullTiles, [fileId]), activeId: sessionId, refreshNonce: state.refreshNonce + 1 };
    }),

  // Move one tile to another tile's position (drag-to-reorder in the grid).
  reorderTile: (fromId, toId) =>
    set((state) => {
      const arr = [...state.tiles];
      const from = arr.findIndex((t) => t.id === fromId);
      const to = arr.findIndex((t) => t.id === toId);
      if (from < 0 || to < 0 || from === to) return {};
      const [moved] = arr.splice(from, 1);
      arr.splice(to, 0, moved);
      persist(TILES_KEY, arr);
      return { tiles: arr };
    }),

  applyWorkspaceLayout: (workspaceId, layout) =>
    set((state) => {
      const wanted = layout.tiles.filter((entry) => state.tiles.some((tile) => tile.id === entry.id));
      if (!wanted.length && layout.columns === undefined) return {};
      // The snapshot's tiles take the positions they already hold, in its order;
      // every other tile stays where it is.
      const ids = new Set(wanted.map((entry) => entry.id));
      const slots = state.tiles.flatMap((tile, index) => (ids.has(tile.id) ? [index] : []));
      const tiles = [...state.tiles];
      wanted.forEach((entry, position) => { tiles[slots[position]] = state.tiles.find((tile) => tile.id === entry.id)!; });
      // The snapshot's sizes are this workspace's.
      const spans = { ...workspaceSpans(state.tileSpan, workspaceId) };
      const tileTitles = { ...state.tileTitles };
      const hidden = new Set(state.hiddenTiles);
      const tileCode = { ...state.tileCode };
      for (const entry of wanted) {
        if (entry.span) spans[entry.id] = entry.span;
        else delete spans[entry.id];
        if (entry.title) tileTitles[entry.id] = entry.title;
        else delete tileTitles[entry.id];
        // Hidden tiles are kept by id (a remote or window tile's name is not its id).
        if (entry.hidden) hidden.add(entry.id);
        else hidden.delete(entry.id);
        // A snapshot without a view restores the file tree, not whatever view is showing now.
        tileCode[entry.id] = entry.code ? { ...tileCode[entry.id], ...entry.code, view: entry.code.view, page: entry.code.page } : { ...tileCode[entry.id], open: false, path: undefined, page: undefined };
      }
      const tileSpan = { ...state.tileSpan };
      if (Object.keys(spans).length) tileSpan[workspaceId] = spans;
      else delete tileSpan[workspaceId];
      const hiddenTiles = [...hidden];
      const workspaceColumns = layout.columns !== undefined ? { ...state.workspaceColumns, [workspaceId]: layout.columns } : state.workspaceColumns;
      persist(TILES_KEY, tiles);
      persist(TILESPAN_KEY, tileSpan);
      persist(TILETITLES_KEY, tileTitles);
      persist(HIDDEN_KEY, hiddenTiles);
      persist(TILECODE_KEY, tileCode);
      persist(WSCOLUMNS_KEY, workspaceColumns);
      return { tiles, tileSpan, tileTitles, hiddenTiles, tileCode, workspaceColumns, refreshNonce: state.refreshNonce + 1 };
    }),

  moveTileToEnd: (id) =>
    set((state) => {
      const moved = state.tiles.find((t) => t.id === id);
      if (!moved) return {};
      const tiles = [...state.tiles.filter((t) => t.id !== id), moved];
      persist(TILES_KEY, tiles);
      return { tiles };
    }),

  setActive: (id) => set({ activeId: id }),

  seedPreview: () =>
    set(() => ({
      tiles: [
        { id: "preview-1", name: "preview 1" },
        { id: "preview-2", name: "preview 2" },
      ],
      activeId: "preview-1",
    })),

  tileCode: loadValid(TILECODE_KEY, recordOf(parseTileCode), {}),
  openTilePage: (id, page) =>
    set((state) => {
      const cur = state.tileCode[id];
      const tileCode = { ...state.tileCode, [id]: { ...cur, open: true, layout: cur?.layout ?? "side-by-side", path: undefined, page: webPage(page) ?? "" } satisfies TileCode };
      persist(TILECODE_KEY, tileCode);
      return { tileCode, activeId: id };
    }),
  closeTilePage: (id) =>
    set((state) => {
      const cur = state.tileCode[id];
      if (!cur || cur.page === undefined) return {};
      const tileCode = { ...state.tileCode, [id]: { ...cur, open: false, page: undefined } };
      persist(TILECODE_KEY, tileCode);
      return { tileCode, activeId: id };
    }),
  toggleTileCode: (id, defaultRoot) =>
    set((state) => {
      const cur = state.tileCode[id];
      const opening = !editorOpen(cur);
      // Closing the editor also closes the file that was open in it; reopening
      // starts back at the folder tree with nothing selected.
      const next: TileCode = opening
        ? { ...cur, open: true, layout: cur?.layout ?? "side-by-side", root: cur?.root ?? defaultRoot, path: undefined, view: undefined, page: undefined }
        : { ...cur, open: false, layout: cur?.layout ?? "side-by-side", root: cur?.root, path: undefined };
      const tileCode = { ...state.tileCode, [id]: next };
      persist(TILECODE_KEY, tileCode);
      return { tileCode, activeId: id };
    }),
  setTileCodeLayout: (id, layout) =>
    set((state) => {
      const cur = state.tileCode[id];
      if (!cur || cur.layout === layout) return {};
      const tileCode = { ...state.tileCode, [id]: { ...cur, layout } };
      persist(TILECODE_KEY, tileCode);
      return { tileCode };
    }),
  setTileCodeSizes: (id, sizes) =>
    set((state) => {
      const cur = state.tileCode[id];
      if (!cur) return {};
      const tileCode = { ...state.tileCode, [id]: { ...cur, ...sizes } };
      persist(TILECODE_KEY, tileCode);
      return { tileCode };
    }),
  setTileCodeRoot: (id, root) =>
    set((state) => {
      const cur = state.tileCode[id] ?? { open: true };
      const tileCode = { ...state.tileCode, [id]: { ...cur, open: true, root, path: undefined, page: undefined } };
      persist(TILECODE_KEY, tileCode);
      return { tileCode };
    }),
  setTileCodePath: (id, filePath) =>
    set((state) => {
      const cur = state.tileCode[id] ?? { open: true };
      const tileCode = { ...state.tileCode, [id]: { ...cur, open: true, path: filePath, page: undefined } };
      persist(TILECODE_KEY, tileCode);
      return { tileCode, activeId: id };
    }),
  closeTileFile: (id) =>
    set((state) => {
      const cur = state.tileCode[id];
      if (!cur) return {};
      const tileCode = { ...state.tileCode, [id]: { ...cur, path: undefined } };
      persist(TILECODE_KEY, tileCode);
      return { tileCode };
    }),
  setTileCodeView: (id, view) =>
    set((state) => {
      const cur = state.tileCode[id];
      if (!cur || tileCodeView(cur) === view) return {};
      const tileCode = { ...state.tileCode, [id]: { ...cur, view: view === "changes" ? view : undefined } };
      persist(TILECODE_KEY, tileCode);
      return { tileCode };
    }),
  setTileCodeTree: (id, open) =>
    set((state) => {
      const cur = state.tileCode[id];
      if (!cur || (cur.tree !== false) === open) return {};
      const tileCode = { ...state.tileCode, [id]: { ...cur, tree: open ? undefined : false as const } };
      persist(TILECODE_KEY, tileCode);
      return { tileCode };
    }),
  changesReveal: {},
  openTileFile: (id, root, path) =>
    set((state) => {
      const cur = state.tileCode[id];
      const tileCode = { ...state.tileCode, [id]: { ...cur, open: true, layout: cur?.layout ?? "side-by-side", root, path, view: "files", page: undefined } satisfies TileCode };
      persist(TILECODE_KEY, tileCode);
      return { tileCode, activeId: id };
    }),
  openTileChanges: (id, folder) =>
    set((state) => {
      const cur = state.tileCode[id];
      // An open editor keeps its file; a closed one opens like toggleTileCode.
      const next: TileCode = cur && editorOpen(cur)
        ? { ...cur, root: cur.root || folder, view: "changes" }
        : { ...cur, open: true, layout: cur?.layout ?? "side-by-side", root: cur?.root || folder, path: undefined, view: "changes", page: undefined };
      const tileCode = { ...state.tileCode, [id]: next };
      persist(TILECODE_KEY, tileCode);
      return { tileCode, activeId: id, changesReveal: { ...state.changesReveal, [id]: (state.changesReveal[id] ?? 0) + 1 } };
    }),
}));

// One-time migration: "full" used to be the default editor layout, so existing
// stored entries carry it without the user ever choosing it. Move those to the
// new side-by-side default once; explicit choices made afterwards are kept.
(function migrateTileCodeLayout() {
  const FLAG = "pzza.tileCodeLayoutMigrated";
  try {
    if (localStorage.getItem(FLAG)) return;
    const state = useStore.getState();
    let changed = false;
    const tileCode: Record<string, TileCode> = {};
    for (const [id, entry] of Object.entries(state.tileCode)) {
      if (entry && entry.layout === "full") {
        tileCode[id] = { ...entry, layout: "side-by-side" };
        changed = true;
      } else if (entry) {
        tileCode[id] = entry;
      }
    }
    if (changed) {
      persist(TILECODE_KEY, tileCode);
      useStore.setState({ tileCode });
    }
    localStorage.setItem(FLAG, "1");
  } catch {
    /* preview / private mode - defaults apply */
  }
})();

// One-time cleanup: explicit tile sizes used to survive their tile, so a span
// saved long ago could leak into a newly created session with the same id.
// Fresh tiles always start auto now (see openSession/openWindow); drop spans
// whose tile is no longer open, keep the ones still on the grid.
(function migrateStaleTileSpans() {
  const FLAG = "pzza.tileSpanStaleCleaned";
  try {
    if (localStorage.getItem(FLAG)) return;
    const state = useStore.getState();
    const open = new Set(state.tiles.map((tile) => tile.id));
    const closed = new Set(Object.values(state.tileSpan).flatMap((map) => Object.keys(map)).filter((id) => !open.has(id)));
    const tileSpan = dropTileSpans(state.tileSpan, [...closed]);
    if (tileSpan !== state.tileSpan) {
      persist(TILESPAN_KEY, tileSpan);
      useStore.setState({ tileSpan });
    }
    localStorage.setItem(FLAG, "1");
  } catch {
    /* preview / private mode - defaults apply */
  }
})();

// The app opens on the session that worked last in the workspace it shows, or
// its first one: with none, nothing takes the keyboard and commands about the
// active tile are missing.
{
  const state = useStore.getState();
  const shown = shownTileIds(state, state.activeWorkspaceId);
  const active = lastWorkedTile(shown) ?? shown[0];
  if (state.activeId === null && active) useStore.setState({ activeId: active });
}
