import { LiveSessionIcon } from "../ui/LiveSessionIcon";
import { DeviceIcon } from "../ui/DeviceIcon";
import { useState } from "react";
import { Eye, EyeOff, FileText, Folder, Trash2 } from "lucide-react";
import { useWorkspaceSnapshots } from "../state/workspaceSnapshots";
import { useShallow } from "zustand/react/shallow";
import { isFileTile, isFolderTile, useStore, type Tile } from "../state/store";
import { sessionDisplayName } from "../sessionMeta";
import { tileWorkspaceId, visibleWorkspaces } from "../workspaces";
import { deviceNameFor } from "../devices";
import { SnapshotSection } from "./WorkspaceSnapshots";
import { WorkspaceAvatar, WorkspaceLook, WorkspaceName, deleteWorkspace } from "./WorkspaceIdentity";
import { AUTO_COLUMNS } from "../grid/autoLayout";
import { scrollToTile } from "../grid/scrollToTile";
import { coveredBy, outOfGrid } from "../tilePlace";
import { showTileWindow } from "../tileWindows";

// Grid columns for the workspace: Auto fits them to the window and tile count.
const COLUMN_CHOICES = [
  { value: AUTO_COLUMNS, label: "Auto" },
  { value: 2, label: "2" },
  { value: 3, label: "3" },
  { value: 4, label: "4" },
] as const;

// Workspace settings: a compact chip (click the icon for icon & color, click the
// name to rename), the workspace's sessions (visible + hidden) with a per-row
// show/hide toggle, its snapshots, hide and delete. A session that is not on
// the grid says where it is; clicking one brings it up.
export function WorkspaceSettings({ id, close }: { id: string; close: () => void }) {
  const workspaces = useStore((s) => s.workspaces);
  const setWorkspaceHidden = useStore((s) => s.setWorkspaceHidden);
  const allSnapshots = useWorkspaceSnapshots((s) => s.snapshots);
  const grid = useStore(useShallow((s) => ({
    workspaces: s.workspaces, sessionWs: s.sessionWs, defaultWorkspaceId: s.defaultWorkspaceId, activeWorkspaceId: s.activeWorkspaceId,
    tiles: s.tiles, devices: s.devices, hiddenTiles: s.hiddenTiles, detachedTiles: s.detachedTiles, fullTiles: s.fullTiles,
  })));
  const hideTile = useStore((s) => s.hideTile);
  const unhideTile = useStore((s) => s.unhideTile);
  const tileTitles = useStore((s) => s.tileTitles);
  const { tiles, devices, hiddenTiles } = grid;

  const [pickerOpen, setPickerOpen] = useState(false);
  const columns = useStore((s) => s.workspaceColumns[id] ?? s.defaultColumns);
  const setColumns = useStore((s) => s.setColumns);

  const ws = workspaces.find((w) => w.id === id);
  if (!ws) return null;

  const sessions = tiles.filter(
    (t) => tileWorkspaceId(grid, t) === id,
  );

  // Where a session is when it is not on the grid, and what clicking it does.
  const placeOf = (t: Tile): { label?: string; title: string } => {
    const name = sessionDisplayName(t, tileTitles);
    switch (outOfGrid(grid, t)) {
      case "own-window": return { label: "Own window", title: `Bring ${name}'s window forward` };
      case "device-off": return { label: "Device off", title: `Turn on ${deviceNameFor(devices, t.host)} in Settings > Devices to show ${name}` };
      case "hidden": return { label: "Hidden", title: `Show ${name}` };
    }
    const cover = coveredBy(grid, id, t);
    if (!cover) return { title: `Go to ${name}` };
    const coverName = sessionDisplayName(cover, tileTitles);
    return { label: `Behind ${coverName}`, title: `${coverName} is maximized. Restore the grid and go to ${name}` };
  };
  const goTo = (t: Tile) => {
    close();
    if (outOfGrid(grid, t) === "own-window") { void showTileWindow(t.id).catch(() => {}); return; }
    useStore.getState().revealTile(t.id);
    // The grid scrolls to a tile that becomes active; one that was already is
    // brought into view here, once the grid has rendered.
    requestAnimationFrame(() => scrollToTile(t.id));
  };

  const lastVisible = !ws.hidden && visibleWorkspaces(workspaces).length === 1;

  return (
    <div className="menu-body">
      <div className="ws-chip">
        <WorkspaceAvatar workspace={ws} open={pickerOpen} onToggle={() => setPickerOpen((v) => !v)} />
        <WorkspaceName workspace={ws} />
      </div>

      {pickerOpen ? <WorkspaceLook workspace={ws} /> : null}

      <div className="field">
        <span className="field-label">Layout</span>
        {/* The same segmented switch as the usage panel. */}
        <div className="usage-seg ws-columns" role="group" aria-label="Grid columns">
          {COLUMN_CHOICES.map(({ value, label }) => (
            <button key={value} type="button" className={columns === value ? "on" : ""} aria-pressed={columns === value} onClick={() => setColumns(value, id)}>{label}</button>
          ))}
        </div>
      </div>

      <div className="field">
        <span className="field-label">
          Sessions
          {sessions.length ? <span className="field-hint">{sessions.length}</span> : null}
        </span>
        {sessions.length === 0 ? (
          <p className="set-note" style={{ margin: 0 }}>
            No sessions in this workspace.
          </p>
        ) : (
          <div className="ws-sess-list">
            {sessions.map((t) => {
              const file = isFileTile(t);
              const isHidden = hiddenTiles.includes(t.id);
              const place = placeOf(t);
              return (
                <div key={t.id} className={`ws-sess-row ${isHidden ? "hidden" : ""}`}>
                  <button type="button" className="ws-sess-open" title={place.title} disabled={place.label === "Device off"} onClick={() => goTo(t)}>
                    <span className="ws-sess-icon">
                      {file ? (isFolderTile(t) ? <Folder size={14} aria-hidden="true" /> : <FileText size={14} aria-hidden="true" />) : <LiveSessionIcon session={t.session ?? t.name} window={t.window} host={t.host} />}
                    </span>
                    <span className="ws-sess-text">
                      <span className="ws-sess-name">{sessionDisplayName(t, tileTitles)}</span>
                      {place.label ? <span className="ws-sess-place">{place.label}</span> : null}
                    </span>
                  </button>
                  <span className="ws-sess-device" title="Running on">
                    <DeviceIcon host={file ? undefined : t.host} size={11} />{deviceNameFor(devices, file ? undefined : t.host)}
                  </span>
                  <button
                    className="ws-sess-toggle"
                    title={isHidden ? "Show" : "Hide"}
                    onClick={() => (isHidden ? unhideTile(t.id) : hideTile(t.id))}
                  >
                    {isHidden ? <EyeOff size={14} /> : <Eye size={14} />}
                  </button>
                </div>
              );
            })}
          </div>
        )}
      </div>

      <SnapshotSection workspace={{ id, name: ws.name, hasSessions: sessions.length > 0 }} snapshots={allSnapshots.filter((snapshot) => snapshot.workspaceId === id)} />

      {workspaces.length > 1 ? (
        <div className="ws-foot">
          {lastVisible ? null : (
            <button type="button" className="btn" title={ws.hidden ? "Back in the tabs and in All" : "Out of the tabs and All. Bring it back in Settings > Workspaces."}
              onClick={() => { setWorkspaceHidden(id, !ws.hidden); close(); }}>
              {ws.hidden ? <Eye size={14} strokeWidth={2} /> : <EyeOff size={14} strokeWidth={2} />}
              {ws.hidden ? "Show" : "Hide"}
            </button>
          )}
          <button type="button" className="btn btn-danger" onClick={() => void deleteWorkspace(id).then((deleted) => { if (deleted) close(); })}>
            <Trash2 size={14} strokeWidth={2} />
            Delete
          </button>
        </div>
      ) : null}
    </div>
  );
}
