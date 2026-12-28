import { sessionAgent, type SessionAgentId } from "../../server/lib/session-agents.js";
import { sessionTileById, useStore } from "../state/store";
import { BROADCAST_PENDING_APPROVAL, sendReplyToTile } from "./broadcast";
import { paneForeground } from "./permissionForeground";
import { detectPermissionPrompt } from "./permissionPrompts";
import { paneLines } from "./paneMode";
import { attachTile } from "./tileHold";

// "Yes" or "No" clicked in a notification and sent to its agent's chat. The
// tile may be hidden, so its terminal is attached first; and nobody is looking
// at it, so every step is checked against the pane itself: the same agent
// still runs there, no prompt would take the keys, and the answer stands alone
// in the agent's input before Enter is pressed.

export type AgentAnswer = "Yes" | "No";
const HOLD_MS = 20_000;
const ECHO_TIMEOUT_MS = 3000;
const ECHO_POLL_MS = 120;
const SCREEN_ROWS = 60;
// What an input row carries besides its text: the box around it and the prompt mark.
const INPUT_FRAME = /^[\s│┃|]*[>❯›→]?\s*|[\s│┃|]+$/gu;

/** How many rows hold this answer and nothing else, so one added to a draft does not count. */
export function answerRows(rows: readonly string[], answer: AgentAnswer): number {
  return rows.filter((row) => row.replace(INPUT_FRAME, "") === answer).length;
}

/** Sends the answer to the agent a notification came from; throws with what to do when it cannot. */
export async function answerAgent(tileId: string, agent: SessionAgentId, answer: AgentAnswer): Promise<void> {
  const label = sessionAgent(agent)?.label ?? "The agent";
  const state = useStore.getState();
  const tile = sessionTileById(state.tiles, tileId);
  if (!tile) throw new Error("This session's tile is closed.");
  const host = tile.host ?? state.connection.host ?? undefined;
  const session = tile.session ?? tile.name;
  if (!(await attachTile(tileId, HOLD_MS))) throw new Error("This terminal did not connect. Open the tile and try again.");
  const foreground = await paneForeground(host, session, tile.window, true).catch(() => null);
  // Anything else there, a shell above all, would run the answer.
  if (foreground?.agent !== agent) throw new Error(`${label} is not running in this session any more, so nothing was sent.`);
  const target = { host, session, window: tile.window };
  const rows = async () => (await paneLines(target)).slice(-SCREEN_ROWS);
  const before = await rows();
  if (detectPermissionPrompt({ rows: before }, agent)) throw new Error(BROADCAST_PENDING_APPROVAL);
  const shown = answerRows(before, answer);
  await sendReplyToTile(tileId, answer, async () => {
    const deadline = performance.now() + ECHO_TIMEOUT_MS;
    while (answerRows(await rows(), answer) <= shown) {
      if (performance.now() >= deadline) throw new Error(`“${answer}” did not show alone in ${label}'s input, so Enter was not pressed. Open the tile to check.`);
      await new Promise((resolve) => setTimeout(resolve, ECHO_POLL_MS));
    }
  });
}
