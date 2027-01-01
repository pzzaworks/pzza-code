import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { create } from "zustand";
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { PictureInPicture } from "lucide-react";
import { Canvas } from "../grid/Canvas";
import { sessionDisplayName } from "../sessionMeta";
import { initializeDictation } from "../state/dictation";
import { mirrorNoticesTo, useNotifications } from "../state/notifications";
import { useSessionRefresh } from "../state/sessionRefresh";
import { sessionTileById, useStore } from "../state/store";
import { confirmUnsavedWork, hasPendingSaves, hasUnsavedWork } from "../state/unsavedWork";
import { installTerminalDrops } from "../terminal/fileDrop";
import { ThemeProvider } from "../theme/ThemeProvider";
import {
  TILE_WINDOW_EVENTS, type TileWindowFrame, type TileWindowReattach, type TileWindowReattachRequest, type TileWindowState,
  type TileWindowUnsaved,
} from "../tileWindows";
import { AsciiBackdrop } from "../ui/AsciiBackdrop";
import { ConfirmationHost } from "../ui/ConfirmDialog";
import { ContextMenu } from "../ui/ContextMenu";
import { moveInMenu, useMenuFocus } from "../ui/menuKeyboard";
import { Modal } from "../ui/Modal";
import { Tooltip } from "../ui/Tooltip";
import { useWorkspaceIconSet, workspaceIcon } from "../workspaceIcons";
import { tileWorkspaceId } from "../workspaces";
import { bridgeStoreToMain } from "./storeBridge";
import { DockIcon } from "./DockIcon";
import "./TileWindow.css";

// A detached session window: one session tile as its own native window
// (src/tileWindows.ts has the main window's side). It is the grid's own tile,
// maximized (Canvas with `windowTile`): the same header, editor, footer and
// dialogs. The header is the title bar: macOS draws the traffic lights where a
// grid tile shows its status dot, and its free space drags the window.
// Reattach puts the tile back in the grid, in its own workspace or (after
// asking) another, and so does dragging the window onto a workspace tab or the
// grid; closing the window puts it back in its own. What it shows comes from
// the main window, and what it changes runs there too (storeBridge).

// This window runs as a process of its own; its page events reach the main
// window over the main app's socket (src-tauri/src/tile_window.rs).
const toMain = (event: string, payload: unknown) => invoke<void>("tile_window_to_main", { event, payload }).catch(() => {});

// The state has come from the main window at least once: until then nothing
// renders, so a local terminal never attaches during a launch check or refresh
// this window has not heard about yet.
const useSynced = create<{ synced: boolean }>(() => ({ synced: false }));

/** How long a closing window waits for the main window to take its tile back before it closes anyway. */
const CLOSE_FALLBACK_MS = 2500;
/** How often unsaved edits are checked. */
const UNSAVED_POLL_MS = 1000;

function currentWorkspace(tileId: string): string {
  const state = useStore.getState();
  const tile = sessionTileById(state.tiles, tileId);
  return tile ? tileWorkspaceId(state, tile) : state.defaultWorkspaceId;
}

/** Puts the tile back in the grid, once any unsaved edits here are saved or let go. */
async function requestReattach(request: TileWindowReattach): Promise<boolean> {
  if (!await confirmUnsavedWork()) return false;
  void toMain(TILE_WINDOW_EVENTS.reattach, request);
  return true;
}

// The window moves by its header's free space (marked data-tile-window-drag by
// Canvas's SessionHeader) with the native window drag, so macOS tiling and
// window managers work on it. A press there first has the native side follow
// the pointer for the main window (src-tauri/src/tile_window.rs: it highlights
// the workspace tab or grid the window would land on, and takes the drop),
// then starts the drag. A double click zooms the window, as a title bar does.
// The header's left end under the traffic lights (TileWindow.css leaves it
// clear): a press there is a press on a light, never the start of a drag.
const TRAFFIC_LIGHTS = { width: 86, height: 38 };
const onTrafficLights = (event: MouseEvent) => !document.querySelector(".tile-window.is-fullscreen") && event.clientX < TRAFFIC_LIGHTS.width && event.clientY < TRAFFIC_LIGHTS.height;

function followDrags(): void {
  const onHeader = (event: MouseEvent) => event.button === 0 && !onTrafficLights(event) && event.target instanceof Element && event.target.hasAttribute("data-tile-window-drag");
  window.addEventListener("mousedown", (event) => {
    if (!onHeader(event)) return;
    event.preventDefault();
    // The second press of a double click zooms (the drag swallows the click events).
    if (event.detail === 2) {
      void getCurrentWindow().toggleMaximize().catch(() => {});
      return;
    }
    if (event.detail > 2) return;
    void invoke("tile_window_drag_begin")
      .catch(() => {})
      .then(() => getCurrentWindow().startDragging())
      .catch(() => {});
  }, true);
}

/** The main window learns when this one holds unsaved edits, so quitting asks first. */
function reportUnsaved(tileId: string): void {
  let last = "";
  const check = () => {
    const report: TileWindowUnsaved = { tileId, dirty: hasUnsavedWork(), saving: hasPendingSaves() };
    const key = `${report.dirty}:${report.saving}`;
    if (key === last) return;
    last = key;
    void toMain(TILE_WINDOW_EVENTS.unsaved, report);
  };
  window.setInterval(check, UNSAVED_POLL_MS);
}

/**
 * Wires this window to the main one, for the life of the page. It runs before
 * the first render, so the store and the notices are bridged before anything
 * uses them.
 */
export function connectTileWindow(tileId: string): void {
  const native = getCurrentWindow();
  useStore.setState({ activeId: tileId });
  bridgeStoreToMain((action) => void toMain(TILE_WINDOW_EVENTS.action, action));
  mirrorNoticesTo((changes) => void toMain(TILE_WINDOW_EVENTS.notices, changes));
  void native.listen<TileWindowState>(TILE_WINDOW_EVENTS.state, ({ payload }) => {
    useStore.setState(payload.store);
    useSessionRefresh.setState(payload.refresh);
    useSynced.setState({ synced: true });
  });
  // The red light puts the tile back in its own workspace; the main window
  // then closes this one (destroying it, so this never runs twice). If the
  // main window cannot answer, the window closes itself, and the tile goes
  // back to the grid then (see tileWindows' closed event).
  void native.onCloseRequested((event) => {
    event.preventDefault();
    void requestReattach({ tileId, workspaceId: currentWorkspace(tileId), show: false }).then((leaving) => {
      if (leaving) window.setTimeout(() => void native.destroy().catch(() => {}), CLOSE_FALLBACK_MS);
    });
  });
  void native.onFocusChanged(({ payload: focused }) => {
    if (!focused) return;
    useNotifications.getState().readTile(tileId);
    void toMain(TILE_WINDOW_EVENTS.read, tileId);
  });
  followDrags();
  // A drop on the main window, while this one holds unsaved edits: asked here first.
  void native.listen<TileWindowReattachRequest>(TILE_WINDOW_EVENTS.reattachRequest, ({ payload }) => {
    void requestReattach({ tileId, workspaceId: payload.workspaceId, show: true });
  });
  reportUnsaved(tileId);
  void initializeDictation().catch(() => {});
  void toMain(TILE_WINDOW_EVENTS.ready, tileId);

  // The main window keeps where this one is, so it opens there next time.
  let timer: number | undefined;
  const saveFrame = () => {
    window.clearTimeout(timer);
    timer = window.setTimeout(() => {
      void Promise.all([native.outerPosition(), native.innerSize(), native.scaleFactor(), native.isFullscreen()]).then(([position, size, scale, fullscreen]) => {
        if (fullscreen) return;
        const frame: TileWindowFrame = { x: position.x / scale, y: position.y / scale, width: size.width / scale, height: size.height / scale };
        void toMain(TILE_WINDOW_EVENTS.frame, { tileId, frame });
      }).catch(() => {});
    }, 300);
  };
  void native.onMoved(saveFrame);
  void native.onResized(saveFrame);
}

/** Whether the window is full screen, where macOS hides the traffic lights. */
function useFullscreen(): boolean {
  const [fullscreen, setFullscreen] = useState(false);
  useEffect(() => {
    const native = getCurrentWindow();
    const sync = () => void native.isFullscreen().then(setFullscreen).catch(() => {});
    sync();
    const stop = native.onResized(sync);
    return () => { void stop.then((unlisten) => unlisten()); };
  }, []);
  return fullscreen;
}

function ReattachMenu({ tileId, onMove }: { tileId: string; onMove: (workspaceId: string) => void }) {
  const [anchor, setAnchor] = useState<DOMRect | null>(null);
  const menu = useRef<HTMLDivElement>(null);
  useMenuFocus(anchor !== null, menu);
  const workspaces = useStore((state) => state.workspaces);
  const current = useStore((state) => {
    const tile = sessionTileById(state.tiles, tileId);
    return tile ? tileWorkspaceId(state, tile) : state.defaultWorkspaceId;
  });
  useWorkspaceIconSet();
  useEffect(() => {
    if (!anchor) return;
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") setAnchor(null); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [anchor]);
  const choose = (workspaceId: string) => {
    setAnchor(null);
    if (workspaceId === current) void requestReattach({ tileId, workspaceId, show: true });
    else onMove(workspaceId);
  };
  return <>
    <button
      type="button"
      className={`tile-btn ${anchor ? "tile-btn-on" : ""}`}
      title="Reattach to the grid"
      aria-label="Reattach to the grid"
      aria-haspopup="menu"
      aria-expanded={!!anchor}
      onMouseDown={(event) => event.stopPropagation()}
      onClick={(event) => {
        event.stopPropagation();
        setAnchor(anchor ? null : event.currentTarget.getBoundingClientRect());
      }}
    >
      <PictureInPicture size={13} />
    </button>
    {anchor ? createPortal(
      <div className="layout-pop-backdrop pzza-portal" onMouseDown={() => setAnchor(null)}>
        <div ref={menu} className="menu layout-pop tile-window-reattach" role="menu" aria-label="Reattach to" tabIndex={-1} style={{ right: window.innerWidth - anchor.right, top: anchor.bottom + 6 }}
          onMouseDown={(event) => event.stopPropagation()} onKeyDown={moveInMenu}>
          <div className="menu-head-title">Reattach to</div>
          {workspaces.map((workspace) => {
            const Icon = workspaceIcon(workspace.icon);
            return <button key={workspace.id} type="button" role="menuitem" className={`menu-item ${current === workspace.id ? "menu-item-on" : ""}`} onClick={() => choose(workspace.id)}>
              <Icon size={14} className="ws-tab-icon" style={workspace.color ? { color: workspace.color } : undefined} aria-hidden="true" />
              <span className="tile-window-reattach-name">{workspace.name}</span>
            </button>;
          })}
        </div>
      </div>,
      document.body,
    ) : null}
  </>;
}

function TileWindow({ tileId }: { tileId: string }) {
  const synced = useSynced((state) => state.synced);
  const tile = useStore((state) => sessionTileById(state.tiles, tileId));
  const titles = useStore((state) => state.tileTitles);
  const workspaces = useStore((state) => state.workspaces);
  const animatedBackground = useStore((state) => state.animatedBackground);
  const fullscreen = useFullscreen();
  const [moveTo, setMoveTo] = useState<string | null>(null);

  const name = tile ? sessionDisplayName(tile, titles) : "Session";
  // The window and its process (its Dock and Cmd+Tab name) follow the session's name.
  const hasTile = !!tile;
  useEffect(() => {
    void getCurrentWindow().setTitle(name).catch(() => {});
    if (hasTile) void invoke("tile_window_rename", { name }).catch(() => {});
  }, [name, hasTile]);
  const moveTarget = moveTo ? workspaces.find((workspace) => workspace.id === moveTo) : undefined;

  return <div className={`tile-window ${fullscreen ? "is-fullscreen" : ""}`}>
    {animatedBackground ? <AsciiBackdrop theme="graphite" seed={13} scrim="dim" /> : null}
    {!synced || !tile
      // Before the main window has answered, an empty (draggable) window rather than a wrong message.
      ? <div className="tile-window-empty" data-tauri-drag-region>{synced ? "This session is no longer open." : null}</div>
      : <main className="canvas tile-window-canvas">
        {/* The grid's empty state (and its New Session) never shows here: without its tile the window shows the line above. */}
        <Canvas windowTile={{ tileId, actions: <ReattachMenu tileId={tileId} onMove={setMoveTo} /> }} />
      </main>}
    <Modal open={!!moveTarget} onClose={() => setMoveTo(null)} title="Move session" size="sm">
      {moveTarget ? <>
        <p className="move-q">Move <b>{name}</b> to <b>{moveTarget.name}</b>?</p>
        <div className="modal-actions">
          <button type="button" className="btn" onClick={() => setMoveTo(null)}>Cancel</button>
          <button type="button" className="btn btn-accent" onClick={() => {
            setMoveTo(null);
            void requestReattach({ tileId, workspaceId: moveTarget.id, show: true });
          }}>Move</button>
        </div>
      </> : null}
    </Modal>
  </div>;
}

/** The whole page of a detached session window. */
export function TileWindowApp({ tileId }: { tileId: string }) {
  // A file dropped on the terminal pastes its paths, as in the grid.
  useEffect(() => installTerminalDrops(), []);
  useEffect(() => {
    const isMac = /mac/i.test(navigator.platform || navigator.userAgent || "");
    if (isMac) document.documentElement.classList.add("tauri-mac");
  }, []);
  return <ThemeProvider>
    <ConfirmationHost />
    <ContextMenu />
    <Tooltip />
    <TileWindow tileId={tileId} />
    {/* Its own Dock icon: the session's field under the app's mark. */}
    <DockIcon tileId={tileId} />
  </ThemeProvider>;
}
