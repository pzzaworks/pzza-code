import { useBotsUi } from "../bots/botStore";
import { whenLoaded } from "../lazySurface";
import { BOT_SURFACES } from "../lazySurfaces";
import { useNotifications, type Notice } from "../state/notifications";
import { useStore } from "../state/store";
import { openTileChangesView } from "../tileGit";
import { tileWorkspaceId } from "../workspaces";

/** Opens what a notice is about: its tile, brought forward in its workspace, its bot, or its page in Settings. */
export function openNotice(item: Notice) {
  const notifications = useNotifications.getState();
  notifications.read(item.id);
  if (item.target?.tileId) notifications.readTile(item.target.tileId);
  if (item.target?.section) window.dispatchEvent(new CustomEvent("pzza-notification-section", { detail: item.target.section }));
  const botId = item.target?.botId;
  if (botId) {
    window.dispatchEvent(new Event("pzza-notification-terminal"));
    whenLoaded(BOT_SURFACES, () => useBotsUi.getState().show({ kind: "bot", id: botId }));
  }
  if (item.target?.tileId) {
    const state = useStore.getState();
    const tile = state.tiles.find(entry => entry.id === item.target?.tileId);
    if (!tile) return;
    state.setWorkspace(tileWorkspaceId(state, tile));
    state.unhideTile(tile.id); state.setActive(tile.id);
    window.dispatchEvent(new Event("pzza-notification-terminal"));
  }
}

/** A notice's follow-up: opens its tile like the notice itself, then the tile's Changes view on the folder the notice was about. */
export function runNoticeAction(item: Notice) {
  if (item.action?.kind !== "review-changes" || !item.target?.tileId) return;
  openNotice(item);
  openTileChangesView(item.target.tileId, item.action.folder);
}
