import { noticeDeviceFor } from "../devices";
import { OUTPUT_ACTIVITY_SHARE_MS, readPaneOutputActivity } from "./outputActivityCache";
import { FULL_SCREEN_COMMANDS, sessionDisplayName } from "../sessionMeta";
import { notify, useNotifications } from "../state/notifications";
import { isSessionTile, useStore, type Session } from "../state/store";
import { outputWorking } from "../tasks/taskStatus";
import { paneForeground } from "./permissionForeground";
import { paneLines } from "./paneMode";
import { detectPermissionPrompt } from "./permissionPrompts";
import { holdTile } from "./tileHold";
import { hasPendingPermission } from "../state/permissionPrompts";
import { agentLastWords, asksUser, endsWithHousekeeping } from "../../server/lib/agent-last-words.js";
import { sessionAgent, type SessionAgentId } from "../../server/lib/session-agents.js";

// Live dots for hidden tiles without streaming pty output. The visible-only
// transport (Terminal.tsx) holds credit while a tile is off-screen, so its
// xterm stops parsing - and with it the bell/OSC notifications. This poller
// watches tmux window_activity (a tiny JSON poll, no output bytes) instead.
// A coding agent printing output is just working, so its tile is dotted only
// once the output goes quiet after moving (the idle rule of the checkpoint
// turn watch and the task tracker): it finished its turn or waits for you.
// A shell or other program is dotted the moment it produces output. Viewing
// the tile clears the dot via the existing readTile path, and the resumed
// terminal replays everything in order.

const POLL_MS = 4000;

const shortCommand = (value: string) =>
  value.split("/").pop()?.replace(/^-/, "") ?? "";

// Last activity epoch observed per tile. Updated for visible tiles too, so a
// resume redraw never causes an instant dot when the tile hides again.
const lastSeen = new Map<string, number>();
// Consecutive polls a tile has spent hidden. The first hidden poll only
// baselines (its output was already seen while visible); dots start from the
// second poll, so rapid gidip-gelme never flashes a stale dot.
const hiddenStreak = new Map<string, number>();
// Tiles already dotted for their current hidden burst. One dot until viewed.
const dotted = new Set<string>();
// Hidden tiles whose coding agent is working: the agent, when (this
// machine's clock) its output was last seen moving, and whether the agent
// itself reported a turn (`busy`) while it moved. An agent that reports its
// state (Claude Code) and never said busy only printed housekeeping, such as
// compacting while idle: that is no turn to tell anyone about. `since` is when
// the output started moving, so a status change after it (a turn quicker
// than a poll) still counts.
// `looked` is the `movedAt` its screen was last searched for a prompt at.
const agentTurns = new Map<string, { agent: SessionAgentId; since: number; movedAt: number; reports: boolean; busy: boolean; looked?: number }>();
// Slack for the device and this machine reading time a little apart.
const CLOCK_SLACK_MS = 5000;

function prune(known: Set<string>) {
  for (const id of [...lastSeen.keys()]) if (!known.has(id)) lastSeen.delete(id);
  for (const id of [...hiddenStreak.keys()]) if (!known.has(id)) hiddenStreak.delete(id);
  for (const id of [...dotted]) if (!known.has(id)) dotted.delete(id);
  for (const id of [...agentTurns.keys()]) if (!known.has(id)) agentTurns.delete(id);
}

function hasUnreadBgDot(tileId: string): boolean {
  return useNotifications.getState().items.some(
    (item) => !item.read && item.target?.tileId === tileId &&
      item.dedupeKey?.startsWith(`bg-activity:${tileId}:`),
  );
}

type Tile = Session;

// One dot per hidden burst, and only for a tile that is still hidden.
function dot(tile: Tile, activity: number, title: string, body: string, agent?: SessionAgentId): void {
  if (useStore.getState().tileObserved[tile.id] !== false || hasPendingPermission(tile.id)) return;
  if (dotted.has(tile.id) || hasUnreadBgDot(tile.id)) return;
  const live = useStore.getState();
  const label = sessionDisplayName(tile, live.tileTitles)
    .replace(/[\x00-\x1f\x7f-\x9f]/g, "").slice(0, 100);
  const device = noticeDeviceFor(live.devices, tile.host);
  dotted.add(tile.id);
  notify({
    category: "terminal",
    event: "terminal-bell",
    title,
    body,
    target: { tileId: tile.id },
    dedupeKey: `bg-activity:${tile.id}:${activity}`,
    source: label || "Terminal", device, agent,
  });
}

// Rows read from the bottom of a pane for a prompt.
const PROMPT_ROWS = 60;
// How long a tile found with a prompt stays attached for its terminal to read
// it; from then on the prompt itself keeps it attached.
const PROMPT_HOLD_MS = 15_000;

/**
 * Whether a hidden tile's agent stopped at a prompt. Its terminal is detached
 * and cannot see it, so the pane is read once and, with a prompt there, the
 * terminal is attached again: it raises the notice that can answer it.
 */
async function wakeForPrompt(tile: Tile, target: { host?: string; session: string; window?: number }, agent: SessionAgentId): Promise<boolean> {
  const lines = await paneLines(target).catch(() => null);
  if (!lines || !detectPermissionPrompt({ rows: lines.slice(-PROMPT_ROWS) }, agent)) return false;
  holdTile(tile.id, PROMPT_HOLD_MS);
  return true;
}

/**
 * Tells about a finished turn with what the agent said last, read from its
 * pane: a question reads as one, anything else as the end of its turn. When
 * nothing of its own can be read, the notice stays general.
 */
async function announceTurn(tile: Tile, target: { host?: string; session: string; window?: number }, agent: SessionAgentId, activity: number): Promise<void> {
  const label = sessionAgent(agent)?.label ?? "The agent";
  const lines = await paneLines(target).catch(() => null);
  // A note printed while idle (compacting) is not the end of a turn.
  if (lines && endsWithHousekeeping(lines)) return;
  const words = lines ? agentLastWords(lines, agent) : null;
  if (words && asksUser(words)) {
    dot(tile, activity, `${label} is asking you`, words, agent);
  } else if (words) {
    dot(tile, activity, `${label} finished its turn`, words, agent);
  } else {
    dot(tile, activity, `${label} finished and may need you`,
      `${label} stopped working while this tile was hidden. Open it to see where it left off.`, agent);
  }
}

/** One reading of every hidden tile's output activity; `now` is this machine's clock. */
export async function pollBackgroundActivity(now = Date.now()): Promise<void> {
  if (document.hidden) return;
  const state = useStore.getState();
  const known = new Set(state.tiles.map((t) => t.id));
  prune(known);
  // A detached tile is off the grid but on screen in its own window, which
  // streams its output and raises its own notices.
  const isHiddenTile = (id: string) => state.tileObserved[id] === false && !state.detachedTiles.includes(id);
  const hidden = state.tiles.filter(isSessionTile).filter(
    (t) => !t.id.startsWith("quick-chat:") && isHiddenTile(t.id),
  );
  // Visible tiles leave the streak so a later hide starts with a fresh
  // baseline instead of a stale dot; a turn seen on screen needs no dot.
  for (const tile of state.tiles) {
    if (tile.id.startsWith("quick-chat:") || !isHiddenTile(tile.id)) {
      hiddenStreak.delete(tile.id);
      dotted.delete(tile.id);
      agentTurns.delete(tile.id);
    }
  }
  if (!hidden.length) return;
  const byHost = new Map<string, typeof hidden>();
  for (const tile of hidden) {
    const hostKey = tile.host ?? state.connection.host ?? "";
    const group = byHost.get(hostKey) ?? [];
    group.push(tile);
    byHost.set(hostKey, group);
  }
  await Promise.all([...byHost].map(async ([hostKey, tiles]) => {
    const host = hostKey === "" ? undefined : hostKey;
    let rows;
    try {
      rows = await readPaneOutputActivity(host, { maxAge: OUTPUT_ACTIVITY_SHARE_MS, now });
    } catch {
      return;
    }
    if (!Array.isArray(rows)) return;
    // The first foreground lookup of a poll reads the device afresh; the
    // other tiles there share that reading.
    let freshForeground = true;
    for (const tile of tiles) {
      const session = tile.session ?? tile.name;
      const candidates = rows.filter(
        (row) => row && row.session === session &&
          (tile.window === undefined || row.window === tile.window),
      );
      if (!candidates.length) continue;
      const peak = candidates.reduce((a, b) => (b.activity > a.activity ? b : a));
      if (!Number.isInteger(peak.activity) || peak.activity < 0) continue;
      // A dot for a full-screen program is pure noise. Shells, REPLs and
      // coding agents get dots.
      if (FULL_SCREEN_COMMANDS.has(shortCommand(peak.command))) {
        lastSeen.set(tile.id, peak.activity);
        continue;
      }
      const previous = lastSeen.get(tile.id);
      // First hidden poll only baselines: everything up to this epoch was
      // already on screen while the tile was visible.
      const streak = (hiddenStreak.get(tile.id) ?? 0) + 1;
      hiddenStreak.set(tile.id, streak);
      const turn = agentTurns.get(tile.id);
      if (streak >= 2 && previous !== undefined && peak.activity > previous) {
        // New output: is a coding agent producing it (the pane's foreground
        // program, from the device's activity rows and the agent catalog)?
        let agent: SessionAgentId | undefined;
        let status: "busy" | "idle" | undefined;
        try {
          const pane = await paneForeground(host, session, tile.window, freshForeground);
          freshForeground = false;
          agent = sessionAgent(pane?.agent)?.id;
          status = pane?.status;
        } catch {
          // Unknown for now: this output is read again on the next poll.
          continue;
        }
        lastSeen.set(tile.id, peak.activity);
        // An agent that just exited still finishes its turn quietly.
        const working = agent ?? turn?.agent;
        if (working) {
          agentTurns.set(tile.id, {
            agent: working,
            since: turn?.since ?? now,
            movedAt: now,
            reports: (turn?.reports ?? false) || status !== undefined,
            busy: (turn?.busy ?? false) || status === "busy",
            looked: turn?.looked,
          });
          continue;
        }
        dot(tile, peak.activity, "Terminal has new activity",
          "New output arrived while this tile was hidden. Open it to catch up.");
        continue;
      }
      lastSeen.set(tile.id, peak.activity);
      // First sight of a tile that started out hidden: its agent may have been
      // waiting since before the app opened.
      if (previous === undefined && !hasPendingPermission(tile.id)) {
        const pane = await paneForeground(host, session, tile.window, false).catch(() => null);
        const agent = sessionAgent(pane?.agent)?.id;
        if (agent) await wakeForPrompt(tile, { host, session, window: tile.window }, agent);
      }
      if (!turn || hasPendingPermission(tile.id) || outputWorking({ now, outputMovedAt: turn.movedAt })) continue;
      if (turn.looked !== turn.movedAt) {
        agentTurns.set(tile.id, { ...turn, looked: turn.movedAt });
        if (await wakeForPrompt(tile, { host, session, window: tile.window }, turn.agent)) continue;
      }
      // An agent that reports its state is asked again: quiet output with the
      // agent still busy is a long step (a build, a test run), not the end.
      let tookTurn = turn.busy;
      if (turn.reports) {
        let pane;
        try {
          pane = await paneForeground(host, session, tile.window, freshForeground);
          freshForeground = false;
        } catch {
          continue;
        }
        if (pane?.status === "busy") {
          agentTurns.set(tile.id, { ...turn, busy: true });
          continue;
        }
        // Went idle after the output began: it was busy in between.
        if (pane?.statusSince !== undefined && pane.statusSince >= turn.since - CLOCK_SLACK_MS) tookTurn = true;
      }
      agentTurns.delete(tile.id);
      // It printed without ever taking a turn: housekeeping, nothing to say.
      if (turn.reports && !tookTurn) continue;
      await announceTurn(tile, { host, session, window: tile.window }, turn.agent, peak.activity);
    }
  }));
}

let timer: ReturnType<typeof setInterval> | undefined;

export function startBackgroundActivityPoll(): () => void {
  if (timer !== undefined) return stopBackgroundActivityPoll;
  void pollBackgroundActivity().catch(() => {});
  timer = setInterval(() => {
    void pollBackgroundActivity().catch(() => {});
  }, POLL_MS);
  return stopBackgroundActivityPoll;
}

export function stopBackgroundActivityPoll(): void {
  clearInterval(timer);
  timer = undefined;
}
