import { invoke } from "@tauri-apps/api/core";
import { create } from "zustand";
import { isSessionTile, useStore } from "./store";
import { noteDetectedAgents, useSessionAgents } from "./sessionAgents";
import { PERMISSIONS, PERMISSIONS_SUPPORTED, permissionStatuses, type PermissionId, type PermissionStatus } from "./permissions";
import { autoSavedLocalAgents } from "./workspaceSnapshots";
import { sessionConnection } from "../connection";
import { tileInWorkspace } from "../workspaces";
import { dialogOnScreen } from "../shortcuts";
import { fetchSessionActivity, type AgentLauncher, type SessionActivity } from "../serverApi";
import { rowAgent } from "../ui/LiveSessionIcon";
import { sessionAgentResumeCommand, type SessionAgentChoice } from "../../server/lib/session-agents.js";

// Refreshing local sessions: the local tmux server keeps the privacy grants
// it started with, so a new grant reaches terminals only after it restarts.
// The native side saves every local session, restarts the server and puts
// them back under the same names; local tiles detach meanwhile and attach
// again afterwards. Remote devices are never touched.
//
// Restoring local sessions: while the app runs, the native side keeps a copy
// of the local sessions (windows, folders) and the agents seen in them. When
// the server was replaced (at launch, or while running) and sessions are
// missing, the same restore brings them back and continues their agents' chats.

/**
 * Why the running terminals cannot use the app's permissions until they are
 * refreshed: they still run on the version before an update, or a permission
 * was granted after they started.
 */
export type RefreshReason = "update" | "permission";

export interface SessionRefreshNotice {
  tone: "ok" | "fail";
  message: string;
  /** Sessions that could not be restored, or whose agent could not be resumed, by name. */
  failed: string[];
}

interface SessionRefreshState {
  running: boolean;
  /** The running work restores lost sessions rather than refreshing them. */
  restoring: boolean;
  /** Until the launch check has looked for lost sessions, local tiles wait to attach. */
  pending: boolean;
  /** Bumped after each refresh so local terminals attach again. */
  generation: number;
  notice: SessionRefreshNotice | null;
  /** Set while the terminals need a full refresh to use the app's permissions. */
  needed: RefreshReason | null;
  /** The sessions a refresh in place is working on; null while every local session refreshes (or none does). */
  sessions: string[] | null;
  /** The Refresh sessions dialog is open. */
  dialogOpen: boolean;
}

// The local terminal server and its saved state exist in the macOS app only.
const LOCAL_SESSIONS_KEPT = PERMISSIONS_SUPPORTED;
// How often the saved local sessions are brought up to date.
const RECORD_MS = 10_000;

export const useSessionRefresh = create<SessionRefreshState>(() => ({ running: false, restoring: false, pending: false, generation: 0, notice: null, needed: null, sessions: null, dialogOpen: false }));

export interface AgentResume {
  session: string;
  /** Omitted: the session's active window. */
  window?: number;
  command: string;
  /** Only recorded, not detected: resume only if that pane runs a program that can be this agent. */
  onlyIfBusy: boolean;
  /** The exact conversation to continue, when the agent reported it; otherwise the native side decides from its record. */
  conversation?: string;
  /** The user's launcher the agent was started through: it resumes through that (`ca --resume <id>`). */
  launcher?: AgentLauncher;
}

interface RefreshReport {
  restored: string[];
  resumed: string[];
  failed: { session: string; error: string }[];
  /** Restored sessions whose agent stayed at its shell: another pane in the same folder continues that agent's last conversation. */
  skipped: { session: string; error: string }[];
  /** Sessions whose programs (other than agents) were started again. */
  restarted: string[];
}

/** A pane whose program starts again after the refresh: the line it was shown, which must still be what it runs. */
export interface ProgramRestart {
  pane: string;
  command: string;
}

export interface LocalTile {
  session: string;
  window?: number;
  choice?: SessionAgentChoice;
}

type ActivityRow = Pick<SessionActivity, "session" | "window" | "active" | "command" | "effectiveProvider" | "launch" | "panes">;

/**
 * Which agents to start again after the restart, from the catalog. Detected
 * agents (activity rows) resume the way they were started: in the mode and
 * with the account folder their process was started with (a shell function
 * such as `CLAUDE_CONFIG_DIR=~/.claude-work claude --dangerously-skip-permissions`
 * resumes as exactly that), else in the mode their tile recorded when it is
 * the same agent. Without activity (null), agents recorded for tiles resume
 * only where their program is running. Agents whose "continue" could pick up
 * a conversation from another folder (or that cannot continue at all) are
 * left at the shell.
 */
export function agentsToResume(rows: readonly ActivityRow[] | null, tiles: readonly LocalTile[]): AgentResume[] {
  if (!rows) {
    return tiles.flatMap(tile => {
      const command = tile.choice ? sessionAgentResumeCommand(tile.choice.id, tile.choice) : null;
      return command ? [{ session: tile.session, ...(tile.window !== undefined ? { window: tile.window } : {}), command, onlyIfBusy: true }] : [];
    });
  }
  return rows.flatMap(row => {
    const agent = rowAgent(row);
    // Its account folder cannot be typed back: resuming would open the
    // default account's conversation instead, so it stays at the shell.
    if (!agent || row.launch?.accountUnusable) return [];
    const tile = tiles.find(item => item.session === row.session && (item.window === undefined ? row.active : item.window === row.window));
    const recorded = tile?.choice?.id === agent ? tile.choice.mode : undefined;
    const mode = row.launch?.mode ?? recorded;
    const account = row.launch?.account ?? undefined;
    const command = sessionAgentResumeCommand(agent, mode !== undefined || account !== undefined ? { id: agent, mode: mode ?? "", account } : undefined);
    const conversation = row.launch?.conversation;
    return command ? [{ session: row.session, window: row.window, command, onlyIfBusy: false, ...(conversation ? { conversation } : {}), ...(row.launch?.launcher ? { launcher: row.launch.launcher } : {}) }] : [];
  });
}

// Programs a pane can sit at with nothing running (pane_current_command, as
// the native restore and folder sync count shells).
const SHELLS = new Set(["bash", "zsh", "fish", "sh", "dash", "ksh", "mksh", "tcsh", "csh", "nu", "xonsh", "elvish", "login"]);

/**
 * The sessions a restart would stop work in: a window running any program
 * but a shell, or an agent that is not known to be idle (waiting for you).
 * Only a window's active pane is read, so a window with more panes always
 * counts as busy. Empty when every window is at a shell or an idle agent.
 */
export function busySessions(rows: readonly ActivityRow[]): string[] {
  return [...new Set(rows.filter(row => {
    if ((row.panes ?? 1) > 1) return true;
    if (SHELLS.has(row.command.split("/").pop()?.replace(/^-/, "") ?? "")) return false;
    return !(rowAgent(row) && row.launch?.status === "idle");
  }).map(row => row.session))];
}

/** Silence this long tells a waiting agent from one in a quiet step. */
const QUIET_AGENT_MS = 60_000;

/**
 * This Mac's activity rows with the agents that do not report their turns
 * marked idle once their window printed nothing for a minute, since their
 * working lines redraw every second. `output` has each window's last output
 * in epoch seconds; an unknown time leaves the row as it is.
 */
export function settleQuietAgents<Row extends ActivityRow & { window: number }>(rows: readonly Row[], output: readonly { session: string; window: number; activity: number }[], now: number): Row[] {
  return rows.map(row => {
    if (!rowAgent(row) || row.launch?.status) return row;
    const last = Math.max(0, ...output.filter(entry => entry.session === row.session && entry.window === row.window).map(entry => entry.activity));
    if (!last || now - last * 1000 < QUIET_AGENT_MS) return row;
    return { ...row, launch: { ...(row.launch ?? { mode: null, account: null }), status: "idle" as const } };
  });
}

/**
 * The agents auto-saved snapshots recorded for local sessions the list does
 * not cover yet: resumed only where their program still runs, for agents
 * activity detection missed.
 */
export function snapshotAgents(covered: readonly AgentResume[], saved: ReadonlyMap<string, SessionAgentChoice>): AgentResume[] {
  const sessions = new Set(covered.map(agent => agent.session));
  return [...saved].flatMap(([session, choice]) => {
    const command = sessions.has(session) ? null : sessionAgentResumeCommand(choice.id, choice);
    return command ? [{ session, command, onlyIfBusy: true }] : [];
  });
}

type CanvasState = Pick<ReturnType<typeof useStore.getState>, "tiles" | "connection" | "hiddenTiles" | "activeWorkspaceId" | "sessionWs" | "workspaces" | "defaultWorkspaceId">;

/**
 * Whether a local tile is on the canvas: in the active workspace and not
 * hidden. Such a tile shows its own refresh state, so the shared notice only
 * needs to say so when none is in view.
 */
export function localTileOnCanvas(state: CanvasState): boolean {
  return state.tiles.filter(isSessionTile).some(tile => !sessionConnection(tile.host, state.connection).host && !state.hiddenTiles.includes(tile.id) &&
    tileInWorkspace(state, state.activeWorkspaceId, tile));
}

function localTiles(): LocalTile[] {
  const state = useStore.getState();
  const choices = useSessionAgents.getState().agents;
  return state.tiles
    .filter(isSessionTile).filter(tile => !sessionConnection(tile.host, state.connection).host)
    .map(tile => ({ session: tile.session ?? tile.name, window: tile.window, choice: choices[tile.id] }));
}

// The new terminal server hands out window ids afresh, so local window tiles
// tie their ids to the restored sessions again.
function retieLocalWindowIds(): void {
  void useStore.getState().recordWindowIds("").catch(() => {});
}

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

/**
 * The notice for a refresh or restore: `ok` when everything came back,
 * otherwise each session that was not restored, and each restored one whose
 * agent was not resumed, by name. Sessions whose agent was left at its shell
 * on purpose (another pane in the same folder continues that conversation)
 * are named too, without making it a failure.
 */
export function reportNotice(report: RefreshReport, ok: string, lead = ""): SessionRefreshNotice {
  const restored = new Set(report.restored);
  const sessions = [...new Set(report.failed.filter(item => !restored.has(item.session)).map(item => item.session))];
  const agents = [...new Set(report.failed.filter(item => restored.has(item.session)).map(item => item.session))];
  const atShell = [...new Set(report.skipped.map(item => item.session))].filter(session => !sessions.includes(session) && !agents.includes(session));
  const skipped = atShell.length ? `Agents left at the shell in ${atShell.join(", ")}: another session in the same folder continues that conversation.` : "";
  if (!sessions.length && !agents.length) return { tone: "ok", message: [ok, skipped].filter(Boolean).join(" "), failed: [] };
  const parts = [
    lead,
    sessions.length ? `Some sessions could not be restored: ${sessions.join(", ")}.` : "",
    agents.length ? `Agents could not be resumed in: ${agents.join(", ")}.` : "",
    skipped,
  ];
  return { tone: "fail", message: parts.filter(Boolean).join(" "), failed: [...sessions, ...agents] };
}

function refreshOk(report: RefreshReport): string {
  if (!report.restored.length) return "Terminal server restarted. There were no sessions to restore.";
  return `Sessions refreshed.${programsAgain(report)}`;
}

// " Programs started again in 2 sessions." when any were.
function programsAgain(report: RefreshReport): string {
  return report.restarted.length ? ` Programs started again in ${plural(report.restarted.length, "session")}.` : "";
}

/** "Restored 3 sessions and resumed 2 agents." */
export function restoredMessage(report: RefreshReport): string {
  return `Restored ${plural(report.restored.length, "session")}${report.resumed.length ? ` and resumed ${plural(report.resumed.length, "agent")}` : ""}.`;
}

function failureReason(error: unknown): string {
  return error instanceof Error ? error.message : typeof error === "string" ? error : "";
}

/**
 * Saves, restarts and restores the local sessions. Throws only when a
 * refresh is already running; any other outcome is reported in the notice.
 * With `onlyIfIdle` nothing happens (false) unless every local window is at a
 * shell or an idle agent at this moment, so no running work is stopped.
 */
export async function refreshLocalSessions(options: { onlyIfIdle?: boolean; programs?: readonly ProgramRestart[] } = {}): Promise<boolean> {
  if (useSessionRefresh.getState().running) throw new Error("Sessions are already refreshing.");
  useSessionRefresh.setState({ running: true, restoring: false });
  let refreshed = false;
  try {
    const tiles = localTiles();
    const rows = await fetchSessionActivity("").catch(() => null);
    if (options.onlyIfIdle && (!rows || busySessions(rows).length)) return false;
    refreshed = true;
    useSessionRefresh.setState({ notice: null, dialogOpen: false });
    const detected = agentsToResume(rows, tiles);
    const agents = [...detected, ...snapshotAgents(detected, autoSavedLocalAgents())];
    const report = await invoke<RefreshReport>("local_tmux_refresh_sessions", { agents, programs: options.programs ?? [] });
    // The restarted terminal server runs on this version, with today's permissions.
    useSessionRefresh.setState({ notice: reportNotice(report, refreshOk(report)), needed: null });
  } catch (error) {
    useSessionRefresh.setState({ notice: { tone: "fail", message: `Sessions could not be refreshed. ${failureReason(error)}`.trim(), failed: [] } });
  } finally {
    useSessionRefresh.setState(state => ({ running: false, generation: state.generation + (refreshed ? 1 : 0) }));
    if (refreshed) retieLocalWindowIds();
  }
  return refreshed;
}

/** The local sessions a refresh would stop work in now; null when activity is unavailable. */
export async function busyLocalSessions(): Promise<string[] | null> {
  const rows = await fetchSessionActivity("").catch(() => null);
  return rows ? busySessions(rows) : null;
}

/**
 * Refresh sessions as asked for by hand (Setup, or the top bar while the
 * terminals wait for a new version): opens the dialog where every session or
 * only chosen ones are refreshed. Nothing restarts before a choice there.
 */
export function openRefreshSessions(): void {
  useSessionRefresh.setState({ dialogOpen: true });
}

export function closeRefreshSessions(): void {
  useSessionRefresh.setState({ dialogOpen: false });
  // Put off, the question comes back: the app can stay open for days.
  if (useSessionRefresh.getState().needed) askIn(REMIND_MS, remind);
}

// How often a waiting question looks whether nothing is in its way.
const ASK_RETRY_MS = 1000;
// How long after a Later the question comes back.
const REMIND_MS = 60 * 60 * 1000;
let askTimer: number | undefined;

function askIn(ms: number, ask: () => void): void {
  window.clearTimeout(askTimer);
  askTimer = window.setTimeout(ask, ms);
}

// Read when the hour is over, so the setting counts whenever it changes.
function remind(): void {
  if (useStore.getState().refreshReminder) showQuestion();
  else if (useSessionRefresh.getState().needed) askIn(REMIND_MS, remind);
}

function showQuestion(): void {
  const state = useSessionRefresh.getState();
  if (!state.needed) return;
  if (state.pending || state.running || dialogOnScreen()) askIn(ASK_RETRY_MS, showQuestion);
  else openRefreshSessions();
}

/**
 * Puts the Refresh sessions dialog in front of the user: without a refresh the
 * permissions look granted but fail in every running terminal. It waits for
 * any open dialog (Settings, setup) and for work on the sessions to finish.
 * Dismissed, the top bar keeps the reminder and the question comes back
 * after REMIND_MS, until the sessions are refreshed or the reminder is
 * turned off in Settings (then it is asked once per launch).
 */
function askForRefresh(reason: RefreshReason): void {
  const { needed } = useSessionRefresh.getState();
  if (needed === reason || needed === "update") return;
  useSessionRefresh.setState({ needed: reason });
  // A question for the other reason is already waiting or was put off.
  if (!needed) showQuestion();
}

/** "Refreshed 2 sessions and resumed 1 agent." */
export function refreshedMessage(report: RefreshReport): string {
  return `Refreshed ${plural(report.restored.length, "session")}${report.resumed.length ? ` and resumed ${plural(report.resumed.length, "agent")}` : ""}.${programsAgain(report)}`;
}

/**
 * Refreshes the chosen local sessions in place: their panes start their
 * shells again with their recent output, and their agents continue their
 * conversations the way they were started. The terminal server keeps
 * running, so other sessions are untouched (and these keep the permissions
 * it has). Throws only when a refresh is already running.
 */
export async function refreshSelectedSessions(names: readonly string[], programs: readonly ProgramRestart[] = []): Promise<void> {
  if (useSessionRefresh.getState().running) throw new Error("Sessions are already refreshing.");
  const sessions = [...new Set(names)];
  if (!sessions.length) return;
  useSessionRefresh.setState({ running: true, restoring: false, sessions, notice: null });
  try {
    const rows = await fetchSessionActivity("").catch(() => null);
    const detected = agentsToResume(rows, localTiles());
    const agents = [...detected, ...snapshotAgents(detected, autoSavedLocalAgents())].filter(agent => sessions.includes(agent.session));
    const report = await invoke<RefreshReport>("local_tmux_refresh_selected", { sessions, agents, programs });
    useSessionRefresh.setState({ notice: reportNotice(report, refreshedMessage(report)) });
  } catch (error) {
    useSessionRefresh.setState({ notice: { tone: "fail", message: `Sessions could not be refreshed. ${failureReason(error)}`.trim(), failed: [] } });
  } finally {
    useSessionRefresh.setState({ running: false, sessions: null });
  }
}

/**
 * Brings back local sessions a replaced terminal server lost, with their
 * agents continuing their chats, and says so briefly. Sessions still running
 * are left alone; nothing happens while a refresh or restore runs.
 */
export async function restoreLostSessions(options: { quiet?: boolean } = {}): Promise<void> {
  if (useSessionRefresh.getState().running) return;
  useSessionRefresh.setState({ running: true, restoring: true });
  let changed = false;
  try {
    const agents = snapshotAgents([], autoSavedLocalAgents());
    const report = await invoke<RefreshReport>("local_tmux_restore_sessions", { agents });
    changed = report.restored.length > 0 || report.failed.length > 0;
    if (changed) {
      const message = restoredMessage(report);
      useSessionRefresh.setState({ notice: reportNotice(report, message, report.restored.length ? message : "") });
    }
  } catch (error) {
    // At launch a missing terminal server only means there is nothing to restore.
    if (!options.quiet) {
      useSessionRefresh.setState({ notice: { tone: "fail", message: `Sessions could not be restored. ${failureReason(error)}`.trim(), failed: [] } });
      changed = true;
    }
  } finally {
    // Tiles attach again only when sessions changed under them.
    useSessionRefresh.setState(state => ({ running: false, restoring: false, generation: state.generation + (changed ? 1 : 0) }));
    if (changed) retieLocalWindowIds();
  }
}

// The agents detected in local sessions now, for the native record and for
// snapshots; null when activity is unavailable.
async function detectLocalAgents(): Promise<AgentResume[] | null> {
  const rows = await fetchSessionActivity("").catch(() => null);
  if (!rows) return null;
  noteDetectedAgents(Object.fromEntries(rows.flatMap(row => {
    // An agent whose account folder cannot be typed back is not relaunched.
    const agent = row.active && !row.launch?.accountUnusable ? rowAgent(row) : undefined;
    return agent ? [[row.session, { id: agent, mode: row.launch?.mode ?? null, account: row.launch?.account ?? null }]] : [];
  })));
  return agentsToResume(rows, localTiles());
}

/**
 * Keeps local sessions safe across terminal server restarts: right away it
 * restores sessions lost while the app was closed (tiles wait for this
 * check), then keeps the native record of sessions and agents current and
 * restores whenever the server was replaced. Start it before the first
 * render, so no tile attaches before the check. Returns a stop.
 */
export function startLocalSessionGuard(intervalMs = RECORD_MS): () => void {
  if (!LOCAL_SESSIONS_KEPT) return () => {};
  useSessionRefresh.setState({ pending: true });
  let stopped = false;
  let timer: number | undefined;
  const tick = async () => {
    try {
      if (!useSessionRefresh.getState().running) {
        const agents = await detectLocalAgents();
        const status = stopped ? null : await invoke<{ restarted: boolean }>("local_tmux_record_sessions", { agents });
        if (status?.restarted && !stopped) await restoreLostSessions();
      }
    } catch {
      /* No local terminal server right now: try again on the next round. */
    } finally {
      if (!stopped) timer = window.setTimeout(() => void tick(), intervalMs);
    }
  };
  // The launch check: silent when nothing was lost, so tiles attach as usual.
  void restoreLostSessions({ quiet: true }).finally(() => {
    useSessionRefresh.setState({ pending: false });
    if (!stopped) void tick();
  });
  return () => {
    stopped = true;
    window.clearTimeout(timer);
  };
}

export function dismissSessionRefreshNotice(): void {
  useSessionRefresh.setState({ notice: null });
}

// The last statuses seen, kept across launches: a grant macOS applies only
// after a relaunch shows up as a change on the next start.
const LAST_KNOWN_KEY = "pzza.permissions.lastKnown.v1";
type Statuses = Partial<Record<PermissionId, PermissionStatus>>;
let lastKnown: Statuses | null = null;

function loadLastKnown(): Statuses {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(LAST_KNOWN_KEY) ?? "{}");
    if (!value || typeof value !== "object" || Array.isArray(value)) return {};
    const statuses: Statuses = {};
    for (const { id } of PERMISSIONS) {
      const status = (value as Record<string, unknown>)[id];
      if (status === "granted" || status === "notGranted" || status === "denied" || status === "unknown") statuses[id] = status;
    }
    return statuses;
  } catch {
    return {};
  }
}

async function localSessionsExist(): Promise<boolean> {
  const sessions = await invoke<{ name: string }[]>("tmux_list_sessions", { host: null });
  return sessions.some(session => !session.name.startsWith("pzza-v-") && session.name !== "pzza-quick-chat");
}

interface HelperState {
  /** The terminals still run on the app version before an update. */
  outdated: boolean;
  /** This run of the terminal helper; null when none runs. */
  run: string | null;
}

const helperState = () => invoke<HelperState>("local_tmux_helper").catch(() => null);

// The helper run that was going when a permission was granted. While that run
// goes on, also after the app restarts, its terminals lack the permission.
const GRANTED_DURING_KEY = "pzza.permissions.grantedDuring.v1";

/**
 * Feeds every permission status read. When a permission terminals need goes
 * from not allowed to allowed while local sessions exist, the Refresh
 * sessions dialog asks to refresh them. Running programs are never stopped
 * without that answer: a restart ends them, and a status read can change for
 * reasons that are not a new grant (another copy of the app, a reinstalled
 * tmux). Without sessions the terminal server just restarts.
 */
export function observePermissionStatuses(next: Statuses): void {
  const previous = lastKnown ?? loadLastKnown();
  lastKnown = { ...previous, ...next };
  try {
    localStorage.setItem(LAST_KNOWN_KEY, JSON.stringify(lastKnown));
  } catch {
    /* Without storage, changes are still seen while the app stays open. */
  }
  const granted = PERMISSIONS.filter(item => item.refreshSessions && next[item.id] === "granted" &&
    (previous[item.id] === "notGranted" || previous[item.id] === "denied"));
  if (!granted.length) return;
  void Promise.all([localSessionsExist(), helperState()])
    .then(async ([exist, helper]) => {
      if (!helper?.run) return;
      if (!exist && await refreshLocalSessions({ onlyIfIdle: true })) return;
      try {
        localStorage.setItem(GRANTED_DURING_KEY, helper.run);
      } catch {
        /* Without storage, the question is only asked while the app stays open. */
      }
      askForRefresh("permission");
    })
    .catch(() => { /* No local terminal server: nothing is running without it. */ });
}

// How often terminals left on the previous version are checked for idleness.
const IDLE_POLL_MS = 15_000;

/**
 * After an update the terminals keep running on the previous version (an
 * update never stops them). macOS then lets none of the app's permissions
 * reach them, and asks for none: Full Disk Access, Automation and the rest
 * look granted in System Settings but fail in every terminal. Moving them
 * onto the new version restarts every program in them, so it never stops
 * work without asking: when nothing runs they move right away; otherwise
 * the Refresh sessions dialog asks, and after a Later (the top bar keeps the
 * reminder) they move on their own once every local window is at a shell or
 * an idle agent (checked again right before the restart). Agents then
 * continue their own conversations. A permission granted since the terminals
 * started, in this run of the app or an earlier one, is asked about too.
 */
export function checkTerminalsUpdated(delayMs = 3000, pollMs = IDLE_POLL_MS): () => void {
  if (!LOCAL_SESSIONS_KEPT) return () => {};
  let stopped = false;
  let timer: number | undefined;
  const settled = async () => {
    // Wait for the launch restore (or a refresh started by hand) to finish.
    while (!stopped && (useSessionRefresh.getState().pending || useSessionRefresh.getState().running)) {
      await new Promise(resolve => window.setTimeout(resolve, 500));
    }
  };
  const moveWhenIdle = async () => {
    if (stopped) return;
    const state = useSessionRefresh.getState();
    if (!state.pending && !state.running) {
      // Refreshed by hand meanwhile: nothing is left on the previous version.
      const helper = await helperState();
      if (helper && !helper.outdated) { useSessionRefresh.setState({ needed: null }); return; }
      // A quiet look first, so tiles show no refresh while work still runs.
      const busy = await busyLocalSessions();
      if (busy && !busy.length && !stopped && await refreshLocalSessions({ onlyIfIdle: true }).catch(() => false)) return;
    }
    timer = window.setTimeout(() => void moveWhenIdle(), pollMs);
  };
  const offer = async () => {
    const helper = await helperState();
    if (!helper || stopped) return;
    if (!helper.outdated) {
      if (helper.run && helper.run === localStorage.getItem(GRANTED_DURING_KEY)) askForRefresh("permission");
      return;
    }
    await settled();
    if (stopped) return;
    const busy = await busyLocalSessions();
    // Nothing would be stopped: move them now, still checked right before the restart.
    if (busy && !busy.length && await refreshLocalSessions({ onlyIfIdle: true }).catch(() => false)) return;
    if (stopped) return;
    askForRefresh("update");
    timer = window.setTimeout(() => void moveWhenIdle(), pollMs);
  };
  timer = window.setTimeout(() => void offer(), delayMs);
  return () => { stopped = true; window.clearTimeout(timer); };
}

/** One status read shortly after launch, for grants made while the app was closed or that needed a relaunch. */

export function checkPermissionsAtLaunch(delayMs = 3000): () => void {
  if (!PERMISSIONS_SUPPORTED) return () => {};
  const timer = window.setTimeout(() => {
    void permissionStatuses().then(observePermissionStatuses, () => { /* Read again when Setup opens. */ });
  }, delayMs);
  return () => window.clearTimeout(timer);
}
