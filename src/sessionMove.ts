import { isSessionTile, useStore } from "./state/store";
import { deviceForHost, deviceHost, deviceNameFor, type Device } from "./devices";
import { DEFAULT_WORKSPACE_ID, wsKeyOf } from "./workspaces";
import { fetchSessionActivity, killSession, moveSessionWork, type MovedSessionWork, type SessionActivity } from "./serverApi";
import { createSessionInApp, enqueueLaunch, placeAfter, sessionNameBase, takenSessionNames, uniqueSessionName } from "./sessionActions";
import { useSessionAgents } from "./state/sessionAgents";
import { hasPendingPermission } from "./state/permissionPrompts";
import { hasUnsavedEditors } from "./editorChanges";
import { tileGitTarget } from "./tileGit";
import { rowAgent } from "./ui/LiveSessionIcon";
import { notify } from "./state/notifications";
import { sessionAgent } from "../server/lib/session-agents.js";

// Moving a terminal session to another device. A running process cannot
// travel, so the move carries what the session is made of and starts it
// again there:
// - the Git checkout it works in: branch, commits origin lacks, and every
//   uncommitted file (server/lib/session-move.js);
// - for Claude Code, the conversation with its subagent transcripts, tool
//   output, file history and todos, resumed by id on the target.
// It runs only while the agent is idle between turns, so no turn, subagent or
// permission prompt is cut off; the caller can wait for that moment. The
// original session is stopped only after the new one started, and only if
// nobody used it meanwhile; otherwise it is left running.

const SHELLS = new Set(["zsh", "bash", "fish", "sh", "dash", "ksh", "mksh", "tcsh", "csh", "nu", "xonsh", "elvish", "login"]);
const isShell = (command: string) => SHELLS.has((command || "").toLowerCase().replace(/^-/, "").split("/").pop() || "");

/** A session that can move now, or is only waiting for its agent to finish. */
export interface MovePlan {
  tileId: string;
  session: string;
  /** The device it runs on ("" = this device). */
  host: string;
  folder: string;
  /** The Claude Code conversation to resume, or null for a session at its shell prompt. */
  conversation: { id: string; mode: string; account: string | null; statusSince: number | null } | null;
  /** Why it has to wait (the agent is mid-turn or asking for permission); null when it can move now. */
  wait: string | null;
}

export type MoveCheck = { ok: true; plan: MovePlan } | { ok: false; reason: string };

/** Devices a tile's session can move to: every enabled device except its own. */
export function moveTargets(tileId: string): Device[] {
  const state = useStore.getState();
  const tile = state.tiles.filter(isSessionTile).find((item) => item.id === tileId);
  if (!tile) return [];
  const host = tile.host ?? state.connection.host ?? "";
  return state.activeDevices.filter((device) => deviceHost(device) !== host);
}

/**
 * Whether a tile's session can move, read fresh from its device: one window
 * with one pane, at a shell prompt or running Claude Code (the agent whose
 * conversation id its device reports), in a known folder.
 */
export async function checkMove(tileId: string, signal?: AbortSignal): Promise<MoveCheck> {
  const state = useStore.getState();
  const tile = state.tiles.filter(isSessionTile).find((item) => item.id === tileId);
  if (!tile) return { ok: false, reason: "This tile is no longer open." };
  const session = tile.session ?? tile.name;
  const host = tile.host ?? state.connection.host ?? "";
  if (!deviceForHost(state.activeDevices, host)) return { ok: false, reason: "This tile's device is turned off or no longer configured." };
  if (hasUnsavedEditors([tileId])) return { ok: false, reason: "Save or discard this tile's open editor changes first." };
  const target = tileGitTarget(tileId);
  if (!target) return { ok: false, reason: "This session's folder is not known yet. Try again in a moment." };

  let rows: SessionActivity[];
  try {
    rows = (await fetchSessionActivity(host, signal)).filter((row) => row.session === session);
  } catch {
    return { ok: false, reason: "Could not read what this session is running." };
  }
  if (!rows.length) return { ok: false, reason: "This session is not running on its device." };
  // Everything in the session stops on the source, so only what the move can
  // start again is allowed in it.
  if (rows.length > 1) return { ok: false, reason: `This session has ${rows.length} windows. Only a session with one window can move; close the others first.` };
  const [row] = rows;
  if ((row.panes ?? 1) > 1) return { ok: false, reason: "This session's window is split into panes. Only a single-pane session can move." };

  const agent = rowAgent(row);
  if (!agent) {
    if (!isShell(row.command)) return { ok: false, reason: `This session is running ${row.command || "a program"}. Stop it first; only Claude Code or a shell prompt can move.` };
    return { ok: true, plan: { tileId, session, host, folder: target.folder, conversation: null, wait: null } };
  }
  if (agent !== "claude") return { ok: false, reason: `${sessionAgent(agent)?.label ?? agent} does not tell PzzaCode which conversation it is in, so it cannot be resumed on another device. Only Claude Code sessions can move.` };
  const launch = row.launch;
  if (!launch?.conversation) return { ok: false, reason: "Claude Code has not reported its conversation yet. Send it a message first, or wait a moment." };
  if (launch.accountUnusable) return { ok: false, reason: "Claude Code runs with an account folder PzzaCode cannot pass on, so it cannot be resumed elsewhere." };
  const remembered = useSessionAgents.getState().agents[tileId];
  const claude = sessionAgent("claude");
  const known = (mode: string | null | undefined) => !!mode && !!claude?.modes.some((item) => item.id === mode);
  const mode = known(launch.mode) ? launch.mode as string : remembered?.id === "claude" && known(remembered.mode) ? remembered.mode : claude?.defaultMode ?? "default";
  const wait = hasPendingPermission(tileId) ? "Claude Code is waiting for a permission answer."
    : launch.status !== "idle" ? "Claude Code is in the middle of a turn." : null;
  return {
    ok: true,
    plan: { tileId, session, host, folder: target.folder, conversation: { id: launch.conversation, mode, account: launch.account, statusSince: launch.statusSince ?? null }, wait },
  };
}

/** Resolves once the session can move now (re-checked every few seconds), or with why it cannot. */
export async function waitUntilMovable(tileId: string, signal: AbortSignal, onCheck?: (check: MoveCheck) => void): Promise<MoveCheck> {
  for (;;) {
    const check = await checkMove(tileId, signal);
    onCheck?.(check);
    if (!check.ok || !check.plan.wait) return check;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(resolve, 3000);
      signal.addEventListener("abort", () => { clearTimeout(timer); reject(new DOMException("Aborted", "AbortError")); }, { once: true });
    });
  }
}

export type MovePhase = "work" | "start" | "stop";

export interface MoveOutcome {
  tileId: string;
  work: MovedSessionWork;
  /** False when the original session was used during the move and so was left running. */
  stopped: boolean;
}

/**
 * Moves a session that checkMove found ready to `device`: its work, then a
 * new session there (resuming the conversation), placed right after the
 * original tile in the same workspace with the same title, then the original
 * is stopped. Resolves to the new tile.
 */
export async function moveSession(plan: MovePlan, device: Device, onPhase?: (phase: MovePhase) => void, signal?: AbortSignal): Promise<MoveOutcome> {
  if (plan.wait) throw new Error(plan.wait);
  const to = deviceHost(device);
  if (to === plan.host) throw new Error("Choose another device to move the session to.");
  onPhase?.("work");
  const work = await moveSessionWork({
    from: plan.host, to, folder: plan.folder,
    ...(plan.conversation ? { conversation: plan.conversation.id, ...(plan.conversation.account ? { account: plan.conversation.account } : {}) } : {}),
  }, signal);

  onPhase?.("start");
  const state = useStore.getState();
  const source = state.tiles.find((tile) => tile.id === plan.tileId);
  const workspaceId = source ? state.sessionWs[wsKeyOf(source)] ?? DEFAULT_WORKSPACE_ID : undefined;
  const name = uniqueSessionName(sessionNameBase(plan.session), takenSessionNames(to));
  const tileId = await enqueueLaunch(() => createSessionInApp({
    name, deviceId: device.id, workspaceId, cwd: work.folder,
    ...(plan.conversation && work.conversation ? {
      agent: { id: "claude", mode: plan.conversation.mode, session: work.conversation.id, ...(work.conversation.account ? { account: work.conversation.account } : {}) },
    } : {}),
  }));
  placeAfter(tileId, plan.tileId);
  const title = useStore.getState().tileTitles[plan.tileId];
  if (title) useStore.getState().renameTile(tileId, title);

  onPhase?.("stop");
  const stopped = await stopIfUnused(plan);
  return { tileId, work, stopped };
}

// The original session is stopped only when it still sits where the move
// found it: the same conversation, idle since the same moment, or still at its
// shell prompt. Anything typed into it meanwhile keeps it running.
async function stopIfUnused(plan: MovePlan): Promise<boolean> {
  let row: SessionActivity | undefined;
  try {
    row = (await fetchSessionActivity(plan.host)).find((entry) => entry.session === plan.session);
  } catch {
    return false;
  }
  if (!row) {
    // Already gone: only its tile is left.
    useStore.getState().closeTile(plan.tileId);
    return true;
  }
  const unchanged = plan.conversation
    ? row.launch?.conversation === plan.conversation.id && row.launch.status === "idle" && (row.launch.statusSince ?? null) === plan.conversation.statusSince
    : !rowAgent(row) && isShell(row.command);
  if (!unchanged || hasPendingPermission(plan.tileId)) return false;
  await killSession(plan.session, undefined, plan.host);
  useStore.getState().closeTile(plan.tileId);
  return true;
}

/** The notice after a move: where the session went and what came along. */
export function notifyMoved(plan: MovePlan, device: Device, outcome: MoveOutcome): void {
  const { work } = outcome;
  const devices = useStore.getState().devices;
  const parts = [`${plan.session} now runs on ${device.name}${plan.conversation ? ", continuing its Claude Code conversation" : ""}.`];
  if (work.changes) parts.push(`${work.changes} uncommitted ${work.changes === 1 ? "file" : "files"} came along${work.branch ? ` on ${work.branch}` : ""}.`);
  if (work.skipped) parts.push(`${work.skipped} untracked ${work.skipped === 1 ? "file was" : "files were"} too large to carry and stayed on ${deviceNameFor(devices, plan.host || undefined)}.`);
  if (work.backup) parts.push(`What the checkout on ${device.name} had of its own is saved as checkpoint ${work.backup}.`);
  if (work.replaced) parts.push(`Its local ${work.branch} branch was replaced; the old one is kept at refs/pzzacode/move-replaced.`);
  if (work.conversation?.accountMissing) parts.push(`${device.name} has no ${plan.conversation?.account?.split("/").pop()} folder, so Claude Code uses its default account there.`);
  if (!outcome.stopped) parts.push(`The original session was used during the move, so it is still running on ${deviceNameFor(devices, plan.host || undefined)}.`);
  notify({ category: "app", title: "Session moved", body: parts.join(" "), target: { tileId: outcome.tileId } });
}
