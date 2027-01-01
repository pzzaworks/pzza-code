import { deviceForHost } from "../devices";
import { closeHubs } from "../ui/hubStack";
import { ALL_WORKSPACE_ID, existingWorkspaceId, tileInWorkspace, tileWorkspaceId } from "../workspaces";
import { rememberSessionAgent } from "../state/sessionAgents";
import { useStore } from "../state/store";
import { startBotSession, type Bot, type BotRun } from "./botApi";
import type { BotMood } from "./BotFace";

export const botTileId = (bot: Pick<Bot, "host" | "session">) => (bot.host ? `${bot.host}::${bot.session}` : bot.session ?? "");

export function moodOf(run: BotRun | undefined): BotMood {
  return !run ? "asleep" : run.state === "waiting" ? "waiting" : "working";
}

/** Opens a bot's session as a tile, like any other session: watch it, type into it, take over. One that has none yet gets it here. */
export async function openBotSession(bot: Bot): Promise<void> {
  if (bot.host && !deviceForHost(useStore.getState().activeDevices, bot.host)) throw new Error("Its device is turned off in Settings.");
  const session = await startBotSession(bot.id);
  const id = botTileId({ host: bot.host, session });
  const before = useStore.getState();
  if (!before.tiles.some((tile) => tile.id === id)) {
    rememberSessionAgent(id, { id: bot.agent.id, mode: bot.agent.mode });
    before.assignSession(id, existingWorkspaceId(before, before.activeWorkspaceId === ALL_WORKSPACE_ID ? undefined : before.activeWorkspaceId));
    before.openSession(session, bot.cwd.startsWith("/") ? bot.cwd : undefined, bot.host);
  }
  const state = useStore.getState();
  const tile = state.tiles.find((entry) => entry.id === id);
  if (tile && !tileInWorkspace(state, state.activeWorkspaceId, tile)) state.setWorkspace(tileWorkspaceId(state, tile));
  if (state.hiddenTiles.includes(id)) state.unhideTile(id);
  state.setActive(id);
  closeHubs();
}
