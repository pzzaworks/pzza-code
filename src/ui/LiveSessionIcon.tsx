import { useCallback, useEffect, useRef, useSyncExternalStore } from "react";
import { followSteps } from "../sound/agentSteps";
import { workSound, type WorkState } from "../sound/soundRules";
import { playSound, soundOn, useSounds } from "../sound/sounds";
import { trackWork } from "../state/lastWorked";
import { useNotifications } from "../state/notifications";
import type { SessionActivity } from "../serverApi";
import { readSessionActivity } from "../terminal/sessionActivityCache";
import { HAS_TAURI } from "../tauriEnv";
import { useStore } from "../state/store";
import { brandedAgent, FULL_SCREEN_COMMANDS, sessionIcon, iconColor, sessionIconTooltip, launcherAgent } from "../sessionMeta";
import { useOutputMoving } from "../tasks/outputActivity";
import { onLiveOutputChange, useLiveOutput } from "../terminal/liveOutput";
import { LiveTerminalIcon, TerminalIcon } from "../icons/TerminalIcon";
import { AgentCharacter, agentMotion } from "./AgentCharacter";
import { IconLayers } from "./IconLayers";
import { sessionAgent, type SessionAgentId } from "../../server/lib/session-agents.js";

// One activity poll per device, shared by every tile on it. While the window
// is hidden nothing is on screen, so it slows down (app commands and snapshot
// autosave still read these rows) and refreshes as soon as it is shown again.
const POLL_MS = 3000;
const HIDDEN_POLL_MS = 30000;
// Unless an agent works there: behind another window is where its sound is for.
const HIDDEN_WORK_POLL_MS = 6000;
// A reading this young, taken for another caller, serves a poll as well.
const SHARE_MS = 1000;

interface DeviceActivity {
  rows: SessionActivity[] | null;
  listeners: Set<() => void>;
  controller: AbortController;
  timer?: ReturnType<typeof setTimeout>;
  refresh?: (maxAge?: number) => Promise<void>;
}
const devices = new Map<string | undefined, DeviceActivity>();

if (typeof document !== "undefined") {
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "visible") return;
    // A device with no timer is mid-request; its answer is already on the way.
    for (const device of devices.values()) {
      if (device.timer === undefined || !device.refresh) continue;
      clearTimeout(device.timer);
      device.timer = undefined;
      void device.refresh();
    }
  });
}

// A session that starts or stops printing probably changed state: ask its
// device now, so an agent that reports its turns shows it without the wait.
onLiveOutputChange((host) => {
  for (const [key, device] of devices) {
    if ((key || "") !== host || device.timer === undefined || !device.refresh) continue;
    clearTimeout(device.timer);
    device.timer = undefined;
    void device.refresh(0);
  }
});

function subscribe(host: string | undefined, listener: () => void): () => void {
  let entry = devices.get(host);
  if (!entry) {
    entry = { rows: null, listeners: new Set(), controller: new AbortController() };
    devices.set(host, entry);
  }
  const device = entry;
  device.listeners.add(listener);
  if (device.listeners.size === 1) {
    const refresh = async (maxAge = SHARE_MS) => {
      const previous = device.rows;
      try {
        // Reuses a reading another feature (a foreground check) just took.
        const rows = await readSessionActivity(host, { maxAge, signal: device.controller.signal });
        if (!device.controller.signal.aborted) device.rows = reuseActivityRows(device.rows, rows);
      } catch {
        if (!device.controller.signal.aborted) device.rows = null;
      }
      if (device.controller.signal.aborted) return;
      if (device.rows !== previous) for (const notify of device.listeners) notify();
      device.timer = setTimeout(() => { device.timer = undefined; void refresh(); }, document.visibilityState !== "hidden" ? POLL_MS : soundOn(useSounds.getState(), "done") && device.rows?.some((row) => rowAgent(row) && row.launch?.status !== "idle") ? HIDDEN_WORK_POLL_MS : HIDDEN_POLL_MS);
    };
    device.refresh = refresh;
    void refresh();
  }
  return () => {
    device.listeners.delete(listener);
    if (!device.listeners.size) {
      device.controller.abort();
      clearTimeout(device.timer);
      devices.delete(host);
    }
  };
}

// A poll that returns equal data keeps the previous array, and each unchanged
// row keeps its object, so subscribers see the same snapshot and skip a render.
export function reuseActivityRows(previous: SessionActivity[] | null, next: SessionActivity[]): SessionActivity[] {
  if (!previous) return next;
  const key = (row: SessionActivity) => `${row.session}\0${row.window}`;
  const byKey = new Map(previous.map((row) => [key(row), row]));
  const sameRow = (left: SessionActivity, right: SessionActivity) => {
    const keys = Object.keys(right) as (keyof SessionActivity)[];
    // `launch` is a fresh object on every poll: compare its values instead.
    const same = (name: keyof SessionActivity) => name === "launch"
      ? left.launch?.mode === right.launch?.mode && left.launch?.account === right.launch?.account && left.launch?.accountUnusable === right.launch?.accountUnusable && left.launch?.status === right.launch?.status
      : Object.is(left[name], right[name]);
    return Object.keys(left).length === keys.length && keys.every(same);
  };
  let changed = previous.length !== next.length;
  const rows = next.map((row, index) => {
    const earlier = byKey.get(key(row));
    const kept = earlier && sameRow(earlier, row) ? earlier : row;
    if (kept !== previous[index]) changed = true;
    return kept;
  });
  return changed ? rows : previous;
}

// The live activity row for a session (its active window) or one window,
// from the shared per-device poll. Undefined until the device answers. The
// row itself is the snapshot, so a change to another session's row does not
// re-render this one.
export function useSessionActivity(session: string, windowIndex?: number, host?: string): SessionActivity | undefined {
  const connectionHost = useStore((state) => state.connection.host);
  const source = host ?? connectionHost ?? (HAS_TAURI ? "" : undefined);
  return useSyncExternalStore(
    // Keep subscriptions stable across refreshes so one poll serves a device.
    useSubscribe(source),
    () => devices.get(source)?.rows?.find((row) => row.session === session && (windowIndex === undefined ? row.active : row.window === windowIndex)),
  );
}

export type ActivityAgent = SessionAgentId;

// The coding agent an activity row shows in the foreground: the launched
// command when it is a catalog agent, else its detected model provider;
// undefined for shells and other programs.
export function activityAgent(activity: SessionActivity | undefined): ActivityAgent | undefined {
  return activity ? rowAgent(activity) : undefined;
}

/**
 * The coding agent running in a session right now (a catalog agent id), from
 * the activity rows the tiles already poll; undefined when none is known. For
 * callers outside React, such as app commands.
 */
export function runningAgent(session: string, windowIndex?: number, host?: string): SessionAgentId | undefined {
  const source = host ?? useStore.getState().connection.host ?? (HAS_TAURI ? "" : undefined);
  const row = devices.get(source)?.rows?.find((entry) => entry.session === session && (windowIndex === undefined ? entry.active : entry.window === windowIndex));
  return row ? rowAgent(row) : undefined;
}

/** The coding agent one activity row shows in the foreground, if any. */
export function rowAgent(row: Pick<SessionActivity, "command" | "effectiveProvider">): SessionAgentId | undefined {
  return launcherAgent(row.command) ?? sessionAgent(row.effectiveProvider)?.id;
}

const SHELLS: ReadonlySet<string> = new Set(["zsh", "bash", "fish", "sh", "dash", "ksh", "tcsh", "nu"]);
const programName = (command: string | undefined) => (command || "").toLowerCase().replace(/^-/, "").split("/").pop() || "";

/**
 * Whether a session is known to sit at its shell prompt (nothing else in the
 * foreground), from the same activity rows; false when unknown.
 */
export function sessionAtShell(session: string, windowIndex?: number, host?: string): boolean {
  const source = host ?? useStore.getState().connection.host ?? (HAS_TAURI ? "" : undefined);
  const row = devices.get(source)?.rows?.find((entry) => entry.session === session && (windowIndex === undefined ? entry.active : entry.window === windowIndex));
  return SHELLS.has(programName(row?.command));
}

/**
 * Whether a session's agent or program is working; undefined until the device
 * answers. An agent that reports its turns (Claude Code) is believed; for the
 * others, and for a program run in a terminal, steady output is the sign: as
 * its terminal receives it, or from the device's poll while off screen. A
 * shell at its prompt and a full-screen program (vim, htop) are idle.
 */
function useSessionWorking(row: SessionActivity | undefined, session: string, windowIndex: number | undefined, host: string | undefined): boolean | undefined {
  const connectionHost = useStore((state) => state.connection.host);
  const status = row?.launch?.status;
  const program = programName(row?.command);
  const source = (host ?? connectionHost) || undefined;
  const live = useLiveOutput(source, session, windowIndex);
  const runs = !!row && !status && (!!rowAgent(row) || (!!program && !SHELLS.has(program) && !FULL_SCREEN_COMMANDS.has(program)));
  const polled = useOutputMoving(source, session, windowIndex, runs && live === undefined);
  if (!row) return undefined;
  return status ? status === "busy" : runs && (live ?? polled);
}

/** Whether what runs in a tile's session is working; undefined until known, and for a tile without one. */
export function useTileWorking(session: string, windowIndex: number | undefined, host: string | undefined, enabled = true): boolean | undefined {
  const working = useSessionWorking(useSessionActivity(session, windowIndex, host), session, windowIndex, host);
  return enabled ? working : undefined;
}

/**
 * The icon of what runs in a session, animated by its state: an agent's
 * character moves while it works and sleeps while idle, and a terminal types
 * or blinks its cursor (.live-icon in global.css).
 */
export function LiveSessionIcon({ session, window: windowIndex, host, size = 14, onShade = false }: {
  session: string; window?: number; host?: string; size?: number;
  /** On an idle tile's shade, where a gray mark takes the shade's own bright color. */
  onShade?: boolean;
}) {
  const current = useSessionActivity(session, windowIndex, host);
  const working = useSessionWorking(current, session, windowIndex, host);
  const command = current?.command;
  const effectiveProvider = current?.effectiveProvider;
  const agent = brandedAgent(command, effectiveProvider);
  const Icon = sessionIcon(command, effectiveProvider);
  const color = onShade && agent === "opencode" ? undefined : iconColor(command, effectiveProvider);
  const tooltip = sessionIconTooltip(command, current?.effectiveModel, effectiveProvider, current?.effectiveModelEvidence);
  const state = working === undefined ? "" : working ? " is-working" : " is-idle";
  return <span className={`live-icon${state}${agent ? ` ${agentMotion(agent)}` : ""}`} title={working === undefined ? tooltip : `${working ? "Working" : "Idle"}. ${tooltip}`} style={{ color }}>{agent ? <AgentCharacter id={agent} size={size} /> : Icon === TerminalIcon ? <LiveTerminalIcon size={size} /> : <Icon size={size} />}</span>;
}

// The icon in an idle tile's corner, as wide for a shell as for an agent.
const VEIL_ICON_SIZE = 30;

/** A shell on an idle tile's shade: a quiet terminal window drawn for this size, its cursor breathing. */
function SleepingTerminal() {
  const line = { viewBox: "0 0 40 30", fill: "none", stroke: "currentColor", strokeLinecap: "round", strokeLinejoin: "round" } as const;
  return <IconLayers className="idle-terminal" width={VEIL_ICON_SIZE} height={VEIL_ICON_SIZE * 0.75}>
    <svg {...line}>
      <rect className="idle-terminal-window" x="0.75" y="0.75" width="38.5" height="28.5" rx="8" strokeWidth="1.25" />
      <path d="M11.5 10.5l4.5 4.5-4.5 4.5" strokeWidth="1.75" />
    </svg>
    <svg className="idle-terminal-cursor" {...line}><path d="M20.5 19.5h7.5" strokeWidth="1.75" /></svg>
  </IconLayers>;
}

/** Remembers when a tile's session works (see lastWorked) and lets its agent be heard; draws nothing. */
export function WorkTracker({ tileId, session, window: windowIndex, host }: { tileId: string; session: string; window?: number; host?: string }) {
  const row = useSessionActivity(session, windowIndex, host);
  const working = useSessionWorking(row, session, windowIndex, host);
  useEffect(() => (working ? trackWork(tileId) : undefined), [tileId, working]);
  const agent = row && rowAgent(row);
  const device = useStore((state) => host ?? state.connection.host) ?? "";
  const before = useRef<WorkState & { agent: string } | null>(null);
  useEffect(() => {
    // Another agent, or none: what the last one did says nothing about it.
    if (!agent || working === undefined) { before.current = null; return; }
    const last = before.current?.agent === agent ? before.current : null;
    if (last?.working !== working) {
      const now = Date.now();
      const sound = workSound(last, working, now);
      before.current = { agent, working, since: now };
      if (sound && useNotifications.getState().preferences.mutedUntil <= now) playSound(sound, tileId, agent);
    }
    return working ? followSteps(device, { tileId, session, window: windowIndex, agent }) : undefined;
  }, [tileId, agent, working, device, session, windowIndex]);
  return null;
}

/**
 * The shade over an idle tile: its terminal steps back a little, still easy to
 * read, and what ran in it sleeps in the corner. Only for an agent or a shell at its prompt, since a quiet dev server
 * or an open editor is still in use. The pointer lifts it (.idle-veil in
 * global.css); the caller turns it off on the tile being used.
 *
 * It fades in only over a tile that goes idle while it is on screen. It stays
 * mounted off screen, so a tile that comes into view idle (a workspace
 * switch, a restored grid, the app starting) is shaded from its first frame.
 */
export function IdleVeil({ session, window: windowIndex, host, onScreen, off }: { session: string; window?: number; host?: string; onScreen: boolean; off: boolean }) {
  const row = useSessionActivity(session, windowIndex, host);
  const working = useSessionWorking(row, session, windowIndex, host);
  const known = !!row && working !== undefined;
  const shaded = known && !off && working === false && !!(rowAgent(row) || SHELLS.has(programName(row.command)));
  // How the shade came up: undefined until the first answer, "clear" while the
  // tile was seen without it.
  const entrance = useRef<"clear" | "fade" | "instant">();
  if (known) {
    if (!shaded) entrance.current = "clear";
    else if (!onScreen || entrance.current === undefined) entrance.current = "instant";
    else if (entrance.current === "clear") entrance.current = "fade";
  }
  if (!shaded) return null;
  return <div className={`idle-veil ${entrance.current === "fade" ? "idle-veil-in" : ""}`} aria-hidden="true">
    <div className="idle-veil-card">
      {rowAgent(row) ? <LiveSessionIcon session={session} window={windowIndex} host={host} size={VEIL_ICON_SIZE} onShade /> : <SleepingTerminal />}
      <span className="idle-veil-z"><i>z</i><i>z</i><i>z</i></span>
    </div>
  </div>;
}

function useSubscribe(host: string | undefined) {
  return useCallback((listener: () => void) => subscribe(host, listener), [host]);
}
