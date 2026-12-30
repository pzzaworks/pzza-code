import { deviceForHost } from "../devices";
import { ALL_WORKSPACE_ID, existingWorkspaceId, tileInWorkspace, tileWorkspaceId } from "../workspaces";
import { rememberSessionAgent } from "../state/sessionAgents";
import { useStore } from "../state/store";
import type { Bot, BotRun } from "./botApi";
import type { BotMood } from "./BotFace";

export const botTileId = (bot: Pick<Bot, "host" | "session">) => (bot.host ? `${bot.host}::${bot.session}` : bot.session ?? "");

export function moodOf(run: BotRun | undefined): BotMood {
  return !run ? "asleep" : run.state === "waiting" ? "waiting" : "working";
}

/** Opens a bot's session as a tile, like any other session: watch it, type into it, take over. */
export function openBotSession(bot: Bot): void {
  if (!bot.session) throw new Error(`${bot.name} has not worked yet, so it has no session.`);
  if (bot.host && !deviceForHost(useStore.getState().activeDevices, bot.host)) throw new Error("Its device is turned off in Settings.");
  const id = botTileId(bot);
  const before = useStore.getState();
  if (!before.tiles.some((tile) => tile.id === id)) {
    rememberSessionAgent(id, { id: bot.agent.id, mode: bot.agent.mode });
    before.assignSession(id, existingWorkspaceId(before, before.activeWorkspaceId === ALL_WORKSPACE_ID ? undefined : before.activeWorkspaceId));
    before.openSession(bot.session, bot.cwd.startsWith("/") ? bot.cwd : undefined, bot.host);
  }
  const state = useStore.getState();
  const tile = state.tiles.find((entry) => entry.id === id);
  if (tile && !tileInWorkspace(state, state.activeWorkspaceId, tile)) state.setWorkspace(tileWorkspaceId(state, tile));
  if (state.hiddenTiles.includes(id)) state.unhideTile(id);
  state.setActive(id);
}
