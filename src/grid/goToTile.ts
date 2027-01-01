import { useStore } from "../state/store";
import { focusTileTerminal } from "../terminal/broadcast";
import { outOfGrid } from "../tilePlace";
import { showTileWindow } from "../tileWindows";
import { tileInWorkspace, tileWorkspaceId } from "../workspaces";
import { closeHubs } from "../ui/hubStack";
import { scrollToTile } from "./scrollToTile";

/**
 * Brings a tile up wherever it is: its own window, hidden, behind a maximized
 * tile or in another workspace. All stays open when it shows the tile. The
 * keyboard goes to its terminal.
 */
export function goToTile(id: string): void {
  const state = useStore.getState();
  const tile = state.tiles.find((entry) => entry.id === id);
  if (!tile) return;
  closeHubs();
  if (outOfGrid(state, tile) === "own-window") { void showTileWindow(id).catch(() => {}); return; }
  if (!tileInWorkspace(state, state.activeWorkspaceId, tile)) state.setWorkspace(tileWorkspaceId(state, tile));
  if (state.hiddenTiles.includes(id)) state.unhideTile(id);
  state.setActive(id);
  // The grid scrolls to a tile that becomes active; one that was already is
  // brought into view here, once the grid has rendered.
  requestAnimationFrame(() => { scrollToTile(id); focusTileTerminal(id); });
}
