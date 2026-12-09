import { invoke } from "@tauri-apps/api/core";
import { create } from "zustand";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { useTileDragTarget, workspaceTabAt, workspaceTabBoxes } from "./grid/tileDrag";
import { sessionDisplayName } from "./sessionMeta";
import { applyMirroredNotices, useNotifications } from "./state/notifications";
import { useSessionRefresh } from "./state/sessionRefresh";
import { registerUnsavedDraft } from "./state/unsavedWork";
import { sessionTileById, useStore } from "./state/store";
import { HAS_TAURI } from "./tauriEnv";
import { tileIdOfLabel, tileWindowFrameKey, tileWindowLabel } from "./windowRole";
import { ALL_WORKSPACE_ID, DEFAULT_WORKSPACE_ID, wsKeyOf } from "./workspaces";

// Detached session windows, from the main window's side. A tile detached from
// the grid (store.detachedTiles) gets a window that shows only that tile
// (src/tileWindow/TileWindowApp.tsx), run as a process of its own so macOS
// treats it as a separate app (src-tauri/src/tile_window.rs; its events travel
// over the main app's socket, not between windows). In the grid it stays mounted
// as a hidden tile does, so its terminal hands the tmux client over to the
// window. The main window stays the one place anything is saved: it sends each
// window the whole app state but what is the window's own, runs the actions
// the window takes (src/tileWindow/storeBridge.ts), takes in its notices, and
// puts the tile back when the window asks (Reattach, its close button, or
// being dragged onto a workspace tab or the grid) or goes. Windows open again
// on launch for tiles still detached, and close when their session is gone or
// the main app quits.

export const TILE_WINDOW_EVENTS = {
  /** Main → tile window: the state it shows (TileWindowState). */
  state: "pzza:tile-window-state",
  /** Tile window → main: loaded, send the state. */
  ready: "pzza:tile-window-ready",
  /** Tile window → main: run this store action here too (TileWindowAction). */
  action: "pzza:tile-window-action",
  /** Tile window → main: put the tile back in the grid (TileWindowReattach). */
  reattach: "pzza:tile-window-reattach",
  /** Tile window → main: what changed in its notices (NoticeChange[]). */
  notices: "pzza:tile-window-notices",
  /** Tile window → main: it is focused, so its tile's notices are read. */
  read: "pzza:tile-window-read",
  /** Tile window → main: whether it holds unsaved edits (TileWindowUnsaved). */
  unsaved: "pzza:tile-window-unsaved",
  /** Native → main: a tile window is being dragged, the pointer is here (TileWindowDragOver); no point once the drag ends. */
  dragOver: "pzza:tile-window-drag-over",
  /** Native → main: a tile window was dropped with the pointer here (TileWindowDrop). */
  drop: "pzza:tile-window-drop",
  /** Main → tile window: put your tile back in this workspace, once its unsaved edits are dealt with (TileWindowReattachRequest). */
  reattachRequest: "pzza:tile-window-reattach-request",
  /** Tile window → main: where the window is now (TileWindowFrame), kept here so it opens there next time. */
  frame: "pzza:tile-window-frame",
  /** Native → main: a tile window is gone, however it went (its label). */
  closed: "pzza:tile-window-closed",
} as const;

type StoreState = ReturnType<typeof useStore.getState>;
type RefreshState = ReturnType<typeof useSessionRefresh.getState>;

/**
 * State each window keeps for itself: which tile and workspace it has active,
 * what it sees, and its own dialogs. Everything else comes from the main window.
 */
export const TILE_WINDOW_LOCAL_STATE: ReadonlySet<string> = new Set<keyof StoreState>([
  "activeWorkspaceId", "activeId", "tileObserved", "settingsOpen", "wizardOpen", "setupVisible", "showPorts",
  "transparencyNotice", "refreshNonce",
]);
/** Actions on that state: a tile window runs them only for itself. */
export const TILE_WINDOW_LOCAL_ACTIONS: ReadonlySet<string> = new Set<keyof StoreState>([
  "setActive", "setTileObserved", "clearTileObserved", "setSettingsOpen", "setWizardOpen", "setSetupVisible", "togglePorts",
  "setTransparencyNotice", "setWorkspace", "seedPreview",
]);
/** Actions only the main window runs (they read the devices and save what they find). */
export const TILE_WINDOW_MAIN_ACTIONS: ReadonlySet<string> = new Set<keyof StoreState>(["loadSessions", "recordWindowIds"]);

/** The local session refresh, so a window's local terminal waits and reattaches as a grid tile does. */
const SHARED_REFRESH = ["running", "restoring", "pending", "generation", "sessions"] as const satisfies readonly (keyof RefreshState)[];

export interface TileWindowState {
  store: Partial<StoreState>;
  refresh: Pick<RefreshState, (typeof SHARED_REFRESH)[number]>;
}
export interface TileWindowAction { name: string; args: unknown[] }
/** `show`: switch the main window to the tile's workspace and bring it forward (Reattach); not when the window is just closed. */
export interface TileWindowReattach { tileId: string; workspaceId: string; show: boolean }
export interface TileWindowUnsaved { tileId: string; dirty: boolean; saving: boolean }
/** A screen point in points (global display space, top-left origin), as src-tauri/src/tile_window.rs reads it. */
export interface TileWindowPointer { x: number; y: number }
/** The dragged window's label (tile-…). */
export interface TileWindowDrop extends TileWindowPointer { label: string }
export interface TileWindowDragOver { label: string; point: TileWindowPointer | null }
export interface TileWindowReattachRequest { workspaceId: string }

/** Where a tile window last was, in logical pixels; the window saves it itself. */
export interface TileWindowFrame { x: number; y: number; width: number; height: number }

function savedFrame(tileId: string): TileWindowFrame | null {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(tileWindowFrameKey(tileId)) || "null");
    if (!value || typeof value !== "object") return null;
    const frame = value as Record<string, unknown>;
    const numbers = [frame.x, frame.y, frame.width, frame.height];
    if (!numbers.every((entry) => typeof entry === "number" && Number.isFinite(entry))) return null;
    return { x: frame.x as number, y: frame.y as number, width: frame.width as number, height: frame.height as number };
  } catch {
    return null;
  }
}

/** Sends a page event to a tile window (its process, over the main app's socket; see tile_window.rs). */
function toTileWindow(tileId: string, event: string, payload: unknown): Promise<void> {
  return invoke<void>("tile_window_send", { label: tileWindowLabel(tileId), event, payload }).catch(() => {});
}

/** The smallest frame a tile window opens at (src-tauri/src/tile_window.rs MIN_SIZE). */
const MIN_FRAME = { width: 420, height: 260 };

/** Where a tile's window opens next (a tile dropped outside the main window opens where it was dropped). */
export function placeTileWindow(tileId: string, frame: TileWindowFrame): void {
  const placed = { ...frame, width: Math.max(MIN_FRAME.width, Math.round(frame.width)), height: Math.max(MIN_FRAME.height, Math.round(frame.height)) };
  try { localStorage.setItem(tileWindowFrameKey(tileId), JSON.stringify(placed)); } catch { /* It opens centred instead. */ }
}

/** The state a tile window shows: every value but the functions and its own state. */
function sharedStore(state: StoreState): Partial<StoreState> {
  return Object.fromEntries(Object.entries(state).filter(([key, value]) => typeof value !== "function" && !TILE_WINDOW_LOCAL_STATE.has(key))) as Partial<StoreState>;
}
const sharedStoreChanged = (state: StoreState, previous: StoreState) => (Object.keys(state) as (keyof StoreState)[])
  .some((key) => state[key] !== previous[key] && typeof state[key] !== "function" && !TILE_WINDOW_LOCAL_STATE.has(key));

function sharedRefresh(): TileWindowState["refresh"] {
  const refresh = useSessionRefresh.getState();
  return { running: refresh.running, restoring: refresh.restoring, pending: refresh.pending, generation: refresh.generation, sessions: refresh.sessions };
}

function windowTitle(tileId: string): string {
  const state = useStore.getState();
  const tile = sessionTileById(state.tiles, tileId);
  return tile ? sessionDisplayName(tile, state.tileTitles) : "PzzaCode";
}

// Opening and closing a tile's window run one after another, so a close that
// follows an open (detach, then terminate at once) never finds the window
// still being built and leaves it behind.
const queues = new Map<string, Promise<void>>();
function queued(tileId: string, run: () => Promise<void>): Promise<void> {
  const next = (queues.get(tileId) ?? Promise.resolve()).then(run, run);
  const settled = next.catch(() => {});
  queues.set(tileId, settled);
  void settled.then(() => { if (queues.get(tileId) === settled) queues.delete(tileId); });
  return next;
}

/** Opens (or brings forward) a detached tile's window. */
export function showTileWindow(tileId: string): Promise<void> {
  return queued(tileId, () => invoke("tile_window_open", { label: tileWindowLabel(tileId), title: windowTitle(tileId), frame: savedFrame(tileId) }));
}

function closeTileWindow(tileId: string): Promise<void> {
  return queued(tileId, () => invoke("tile_window_close", { label: tileWindowLabel(tileId) }));
}

// The tiles whose window this page has opened. Module state, so running the
// manager again (a remount) never opens a second window for one.
const open = new Set<string>();

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object";
const isPointer = (value: unknown): value is TileWindowPointer =>
  isRecord(value) && typeof value.x === "number" && Number.isFinite(value.x) && typeof value.y === "number" && Number.isFinite(value.y);

function tileWorkspace(tileId: string): string {
  const state = useStore.getState();
  const tile = sessionTileById(state.tiles, tileId);
  return tile ? state.sessionWs[wsKeyOf(tile)] ?? DEFAULT_WORKSPACE_ID : DEFAULT_WORKSPACE_ID;
}

/** Puts a detached tile back in the grid, in `workspaceId`; with `show`, shows it there. */
function reattach({ tileId, workspaceId, show }: TileWindowReattach): void {
  const state = useStore.getState();
  const tile = sessionTileById(state.tiles, tileId);
  const workspace = state.workspaces.some((entry) => entry.id === workspaceId) ? workspaceId : null;
  if (tile && workspace && (state.sessionWs[wsKeyOf(tile)] ?? DEFAULT_WORKSPACE_ID) !== workspace) state.assignSession(wsKeyOf(tile), workspace);
  state.reattachTile(tileId);
  if (!show || !tile) return;
  if (workspace) state.setWorkspace(workspace);
  state.setActive(tileId);
  void getCurrentWindow().setFocus().catch(() => {});
}

// Dropping a tile window on this one: onto a workspace tab, or onto the grid
// (the workspace showing; with All, the tile's own).
/** Where a tile window being dragged over this one would land: a workspace tab, or the grid (`tab` false). */
export type WindowDropTarget = { workspaceId: string; tab: boolean; moves: boolean };
type DropTarget = WindowDropTarget | null;

/** The drop a tile window being dragged over this one would make, for WindowDropOverlay. */
export const useWindowDropTarget = create<{ target: WindowDropTarget | null }>(() => ({ target: null }));

// Where this window's content starts on screen, in points. Kept up to date
// from its own move, resize and scale events rather than asked for during a
// drag: the drag holds every native call until it ends.
let contentOrigin: { x: number; y: number } | null = null;
async function measureContentOrigin(): Promise<void> {
  const main = getCurrentWindow();
  const [position, scale] = await Promise.all([main.innerPosition(), main.scaleFactor()]);
  contentOrigin = { x: position.x / scale, y: position.y / scale };
}

function dropTargetAt(tileId: string, point: TileWindowPointer): DropTarget {
  // Only a main window on screen takes a drop: minimized, covered or in
  // another Space, its place on screen still matches the pointer, but nothing
  // of it is there to drop on.
  if (!contentOrigin || document.visibilityState !== "visible") return null;
  const x = point.x - contentOrigin.x;
  const y = point.y - contentOrigin.y;
  if (x < 0 || y < 0 || x >= window.innerWidth || y >= window.innerHeight) return null;
  const tab = workspaceTabAt(workspaceTabBoxes(), x, y);
  if (tab && tab !== ALL_WORKSPACE_ID) return { workspaceId: tab, tab: true, moves: tab !== tileWorkspace(tileId) };
  const canvas = document.querySelector(".canvas")?.getBoundingClientRect();
  if (!canvas || x < canvas.left || x >= canvas.right || y < canvas.top || y >= canvas.bottom) return null;
  const active = useStore.getState().activeWorkspaceId;
  const workspaceId = active === ALL_WORKSPACE_ID ? tileWorkspace(tileId) : active;
  return { workspaceId, tab: false, moves: workspaceId !== tileWorkspace(tileId) };
}

// Tiles whose window holds unsaved edits, as the windows report them; each
// holds the app's quit as this window's own edits do.
const unsavedWindows = new Map<string, () => void>();

/**
 * Puts a dropped tile window's tile back in `workspaceId` and shows it there:
 * at once, or, when its window holds unsaved edits, once that window has
 * asked about them (it then asks to be put back itself).
 */
export function reattachDropped(tileId: string, workspaceId: string): void {
  if (unsavedWindows.has(tileId)) {
    void toTileWindow(tileId, TILE_WINDOW_EVENTS.reattachRequest, { workspaceId } satisfies TileWindowReattachRequest);
    return;
  }
  reattach({ tileId, workspaceId, show: true });
}

function showDropTarget(target: DropTarget): void {
  const current = useWindowDropTarget.getState().target;
  if (current?.workspaceId === target?.workspaceId && current?.tab === target?.tab) return;
  useTileDragTarget.setState({ overWorkspace: target?.tab ? target.workspaceId : null });
  useWindowDropTarget.setState({ target });
}

/** Starts managing tile windows in the main window; returns the stop. */
export function startTileWindows(): () => void {
  if (!HAS_TAURI) return () => {};
  const main = getCurrentWindow();
  const detached = (tileId: unknown): tileId is string => typeof tileId === "string" && useStore.getState().detachedTiles.includes(tileId);
  const sendState = (tileId: string) => toTileWindow(tileId, TILE_WINDOW_EVENTS.state, {
    store: sharedStore(useStore.getState()),
    refresh: sharedRefresh(),
  } satisfies TileWindowState);

  const unsaved = unsavedWindows;
  const forgetUnsaved = (tileId: string) => { unsaved.get(tileId)?.(); unsaved.delete(tileId); };

  // Where this window is on screen, for drops (see contentOrigin).
  void measureContentOrigin().catch(() => {});
  const remeasure = () => { void measureContentOrigin().catch(() => {}); };
  const measured = [main.onMoved(remeasure), main.onResized(remeasure), main.onScaleChanged(remeasure)];

  const listeners = [
    // A window whose tile is no longer detached (put back meanwhile) closes
    // instead of showing it twice.
    main.listen<unknown>(TILE_WINDOW_EVENTS.ready, ({ payload }) => {
      if (detached(payload)) void sendState(payload);
      else if (typeof payload === "string") void closeTileWindow(payload).catch(() => {});
    }),
    // The window ran the action already for itself; here it is saved and
    // reaches the grid. Only store actions, never the window's own ones.
    main.listen<unknown>(TILE_WINDOW_EVENTS.action, ({ payload }) => {
      if (!isRecord(payload) || typeof payload.name !== "string" || !Array.isArray(payload.args)) return;
      if (TILE_WINDOW_LOCAL_ACTIONS.has(payload.name)) return;
      const action = (useStore.getState() as unknown as Record<string, unknown>)[payload.name];
      if (typeof action !== "function") return;
      try {
        const result: unknown = (action as (...args: unknown[]) => unknown)(...payload.args);
        if (result instanceof Promise) void result.catch(() => {});
      } catch {
        /* The window shows its own result; the next state it gets corrects it. */
      }
    }),
    main.listen<unknown>(TILE_WINDOW_EVENTS.reattach, ({ payload }) => {
      if (!isRecord(payload) || typeof payload.tileId !== "string" || typeof payload.workspaceId !== "string" || typeof payload.show !== "boolean") return;
      const request: TileWindowReattach = { tileId: payload.tileId, workspaceId: payload.workspaceId, show: payload.show };
      if (detached(request.tileId)) reattach(request);
      // Put back already, or never was: the window just goes.
      else void closeTileWindow(request.tileId).catch(() => {});
    }),
    main.listen<unknown>(TILE_WINDOW_EVENTS.notices, ({ payload }) => applyMirroredNotices(payload)),
    main.listen<unknown>(TILE_WINDOW_EVENTS.frame, ({ payload }) => {
      if (!isRecord(payload) || !detached(payload.tileId) || !isRecord(payload.frame)) return;
      const { x, y, width, height } = payload.frame;
      if ([x, y, width, height].every((value) => typeof value === "number" && Number.isFinite(value))) {
        placeTileWindow(payload.tileId, { x: x as number, y: y as number, width: width as number, height: height as number });
      }
    }),
    main.listen<unknown>(TILE_WINDOW_EVENTS.read, ({ payload }) => {
      if (detached(payload)) useNotifications.getState().readTile(payload);
    }),
    main.listen<unknown>(TILE_WINDOW_EVENTS.unsaved, ({ payload }) => {
      if (!isRecord(payload) || !detached(payload.tileId)) return;
      const tileId = payload.tileId;
      forgetUnsaved(tileId);
      if (payload.dirty !== true && payload.saving !== true) return;
      const state = { label: `the detached ${windowTitle(tileId)} window`, dirty: payload.dirty === true, saving: payload.saving === true };
      unsaved.set(tileId, registerUnsavedDraft(`tile-window:${tileId}`, () => state));
    }),
    main.listen<unknown>(TILE_WINDOW_EVENTS.dragOver, ({ payload }) => {
      const tileId = isRecord(payload) && typeof payload.label === "string" ? tileIdOfLabel(payload.label) : null;
      if (!tileId || !detached(tileId) || !isRecord(payload) || !isPointer(payload.point)) { showDropTarget(null); return; }
      showDropTarget(dropTargetAt(tileId, payload.point));
    }),
    // Dropped on a tab or the grid: back in that workspace, after asking when
    // it is another one than the tile's (WorkspaceTabs asks, as for a tile
    // dragged onto a tab).
    main.listen<unknown>(TILE_WINDOW_EVENTS.drop, ({ payload }) => {
      showDropTarget(null);
      const tileId = isRecord(payload) && typeof payload.label === "string" ? tileIdOfLabel(payload.label) : null;
      if (!tileId || !detached(tileId) || !isPointer(payload)) return;
      const target = dropTargetAt(tileId, payload);
      const tile = sessionTileById(useStore.getState().tiles, tileId);
      if (!target || !tile) return;
      if (target.workspaceId === tileWorkspace(tileId)) {
        reattachDropped(tileId, target.workspaceId);
        return;
      }
      useTileDragTarget.setState({ drop: { session: wsKeyOf(tile), tileId, wsId: target.workspaceId, reattach: true } });
      void main.setFocus().catch(() => {});
    }),
    // However a window went, its tile is back in the grid: a window closed
    // before its page could ask, or one that closed itself when this window
    // did not answer.
    main.listen<unknown>(TILE_WINDOW_EVENTS.closed, ({ payload }) => {
      const tileId = typeof payload === "string" ? tileIdOfLabel(payload) : null;
      if (!tileId) return;
      open.delete(tileId);
      forgetUnsaved(tileId);
      if (detached(tileId)) reattach({ tileId, workspaceId: tileWorkspace(tileId), show: false });
    }),
  ];

  // The windows open: the tiles detached at the last quit, then each one as
  // it is detached; a window goes once its tile is back or its session ends.
  // A local tile's window waits out the launch check, as its grid tile does,
  // so it never attaches before a lost session is restored.
  const reconcile = () => {
    const state = useStore.getState();
    const gone = state.detachedTiles.filter((id) => !sessionTileById(state.tiles, id));
    for (const id of gone) {
      state.reattachTile(id);
      try { localStorage.removeItem(tileWindowFrameKey(id)); } catch { /* Nothing to forget. */ }
    }
    const wanted = new Set(useStore.getState().detachedTiles);
    for (const id of [...open]) {
      if (wanted.has(id)) continue;
      open.delete(id);
      forgetUnsaved(id);
      void closeTileWindow(id).catch(() => {});
    }
    if (useSessionRefresh.getState().pending) return;
    for (const id of wanted) {
      if (open.has(id)) continue;
      open.add(id);
      void showTileWindow(id).catch(() => {
        // It could not open: the tile goes back to the grid rather than nowhere.
        open.delete(id);
        useStore.getState().reattachTile(id);
      });
    }
  };
  reconcile();

  // What the windows show follows this window. Timers rather than animation
  // frames: those stop while this window is minimised or covered, and the
  // windows still need their titles and devices then.
  let pending: ReturnType<typeof setTimeout> | undefined;
  const push = () => {
    if (!open.size || pending !== undefined) return;
    pending = setTimeout(() => {
      pending = undefined;
      for (const id of open) void sendState(id);
    }, 0);
  };
  const stopStore = useStore.subscribe((state, previous) => {
    if (state.detachedTiles !== previous.detachedTiles || state.tiles !== previous.tiles) reconcile();
    if (sharedStoreChanged(state, previous)) push();
  });
  const stopRefresh = useSessionRefresh.subscribe((state, previous) => {
    if (state.pending !== previous.pending) reconcile();
    if (SHARED_REFRESH.some((key) => state[key] !== previous[key])) push();
  });

  // A detached tile chosen in the main window (a notice, the palette, a
  // shortcut) comes forward in its own window. Only while the main window has
  // focus: a tile window focusing itself must not pull back the other way.
  const stopActive = useStore.subscribe((state, previous) => {
    const id = state.activeId;
    if (!id || id === previous.activeId || !state.detachedTiles.includes(id) || !document.hasFocus()) return;
    void showTileWindow(id).catch(() => {});
  });

  return () => {
    stopStore();
    stopRefresh();
    stopActive();
    if (pending !== undefined) clearTimeout(pending);
    showDropTarget(null);
    for (const stop of unsaved.values()) stop();
    unsaved.clear();
    for (const listener of listeners) void listener.then((stop) => stop());
    for (const listener of measured) void listener.then((stop) => stop());
  };
}
