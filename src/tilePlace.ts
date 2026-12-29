import { deviceForHost, type Device } from "./devices";
import type { Tile } from "./state/store";
import { ALL_WORKSPACE_ID, tileInWorkspace, type WorkspaceState } from "./workspaces";

// Where a tile is when it is not on the grid. The grid, the store and the
// workspace menu all ask here, so the menu never lists a session as on screen
// that the grid leaves out.

/** The store's part that decides which tiles the grid takes. */
export type GridState = WorkspaceState & {
  devices: Device[];
  hiddenTiles: readonly string[];
  detachedTiles: readonly string[];
};

/** Why a tile is out of the grid of its own workspace, else null. */
export function outOfGrid(state: Pick<GridState, "devices" | "hiddenTiles" | "detachedTiles">, tile: Tile): "own-window" | "device-off" | "hidden" | null {
  if (state.detachedTiles.includes(tile.id)) return "own-window";
  // Sessions on a disabled device stay running there but leave the grid, and
  // so do file and folder tiles on it.
  if (tile.host && deviceForHost(state.devices, tile.host)?.disabled) return "device-off";
  return state.hiddenTiles.includes(tile.id) ? "hidden" : null;
}

/** Whether the grid of `viewId` (a workspace or All) takes the tile. */
export const inGrid = (state: GridState, viewId: string, tile: Tile): boolean =>
  tileInWorkspace(state, viewId, tile) && outOfGrid(state, tile) === null;

/**
 * The maximized tile that covers `tile`, if any: the one of its workspace, or
 * of All while All is showing. A saved one the grid no longer takes covers nothing.
 */
export function coveredBy(state: GridState & { tiles: readonly Tile[]; fullTiles: Readonly<Record<string, string>>; activeWorkspaceId: string }, workspaceId: string, tile: Tile): Tile | undefined {
  const viewId = state.activeWorkspaceId === ALL_WORKSPACE_ID ? ALL_WORKSPACE_ID : workspaceId;
  const full = state.tiles.find((entry) => entry.id === state.fullTiles[viewId]);
  return full && full.id !== tile.id && inGrid(state, viewId, full) && inGrid(state, viewId, tile) ? full : undefined;
}
