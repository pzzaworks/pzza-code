import type { LayoutWindow, RestoreSessionInput, SessionActivity, SessionLayout } from "./serverApi";

// What the app keeps about each remote device's sessions, and what it
// restores after that device restarted. Plain data in and out, so the rules
// can be checked without the app (see src/state/remoteSessions.ts for the
// guard that runs them).
//
// Only a restart of the device (a new boot id) counts as losing sessions. A
// terminal server that simply has no sessions left on the same boot means
// they ended (the last shell exited, or they were closed), and nothing comes
// back then.

export interface RecordedAgent { id: string; mode: string | null; account: string | null; conversation?: string }
export interface RecordedWindow { index: number; path: string; agent?: RecordedAgent }
export interface RecordedSession { name: string; windows: RecordedWindow[] }
export interface DeviceRecord { boot: string; at: number; sessions: RecordedSession[] }

/** A record older than this is not restored from: the sessions are likely long forgotten. */
export const RECORD_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
// An empty session a reconnecting tile recreates has printed at most a prompt
// or two (PLACEHOLDER_HISTORY in server/lib/session-restore.js, which checks
// the same shape again on the device).
const PLACEHOLDER_HISTORY = 100;

const SHELLS = new Set(["bash", "zsh", "fish", "sh", "dash", "ksh", "mksh", "tcsh", "csh", "nu", "xonsh", "elvish", "login"]);
export const isShell = (command: string) => SHELLS.has((command || "").toLowerCase().replace(/^-/, "").split("/").pop() || "");
const RESTORABLE = /^[A-Za-z0-9_ -]{1,128}$/;
const restorable = (name: string) => RESTORABLE.test(name) && name.trim() === name && !name.startsWith("pzza-v-") && name !== "pzza-quick-chat";

/**
 * The record for a device now: its sessions and windows from the layout, and
 * the agent in each window from the activity rows (`agentOf` names it). When
 * the rows are unavailable (null), each window keeps the agent recorded
 * before, if it is the same session and window.
 */
export function recordFrom(
  layout: SessionLayout,
  rows: readonly SessionActivity[] | null,
  previous: DeviceRecord | undefined,
  agentOf: (row: SessionActivity) => string | undefined,
  now: number,
): DeviceRecord {
  const sessions = layout.sessions.filter((session) => restorable(session.name)).map((session) => ({
    name: session.name,
    windows: session.windows.map((window) => {
      const recorded: RecordedWindow = { index: window.index, path: window.path };
      const agent = rows ? detectedAgent(rows, session.name, window.index, agentOf) : previous?.sessions.find((item) => item.name === session.name)?.windows.find((item) => item.index === window.index)?.agent;
      return agent ? { ...recorded, agent } : recorded;
    }),
  }));
  return { boot: layout.boot, at: now, sessions };
}

function detectedAgent(rows: readonly SessionActivity[], session: string, window: number, agentOf: (row: SessionActivity) => string | undefined): RecordedAgent | undefined {
  const row = rows.find((item) => item.session === session && item.window === window);
  const id = row ? agentOf(row) : undefined;
  // An agent whose account folder cannot be passed back stays at the shell.
  if (!row || !id || row.launch?.accountUnusable) return undefined;
  return {
    id,
    mode: row.launch?.mode ?? null,
    account: row.launch?.account ?? null,
    ...(row.launch?.conversation ? { conversation: row.launch.conversation } : {}),
  };
}

/**
 * An empty session a tile recreated under a lost session's name when it
 * reconnected: one window with one pane, at a shell prompt, with almost no
 * output. The restore goes into it, so the tile stays attached.
 */
export function isPlaceholder(windows: readonly LayoutWindow[]): boolean {
  return windows.length === 1 && windows[0].panes === 1 && isShell(windows[0].command) && windows[0].history <= PLACEHOLDER_HISTORY;
}

/**
 * What to restore on a device: the recorded sessions missing from its
 * terminal server after it restarted (or only recreated empty by a tile).
 * Nothing when the device did not restart, when either boot is unknown, or
 * when the record is too old.
 */
export function sessionsToRestore(record: DeviceRecord | undefined, layout: SessionLayout, now: number): RestoreSessionInput[] {
  if (!record || !record.boot || !layout.boot || record.boot === layout.boot) return [];
  if (now - record.at > RECORD_MAX_AGE_MS) return [];
  return record.sessions.flatMap((session) => {
    if (!restorable(session.name) || session.windows.length === 0) return [];
    const current = layout.sessions.find((item) => item.name === session.name);
    if (current && !isPlaceholder(current.windows)) return [];
    return [{ name: session.name, windows: session.windows.map((window) => ({ index: window.index, path: window.path, ...(window.agent ? { agent: window.agent } : {}) })) }];
  });
}

/**
 * The record to keep after a restore. It moves to the new boot, so the same
 * loss is never restored twice; while the device was not reachable for some
 * sessions, those stay under the old boot and are tried again.
 */
export function recordAfterRestore(previous: DeviceRecord, boot: string, unreachable: readonly string[], now: number): DeviceRecord {
  if (!unreachable.length) return { ...previous, boot, at: now };
  return { ...previous, sessions: previous.sessions.filter((session) => unreachable.includes(session.name)) };
}

/** Reads a saved record, dropping anything malformed. */
export function parseDeviceRecord(value: unknown): DeviceRecord | undefined {
  if (!value || typeof value !== "object") return undefined;
  const v = value as Record<string, unknown>;
  if (typeof v.boot !== "string" || typeof v.at !== "number" || !Array.isArray(v.sessions)) return undefined;
  // A Mac's boot time, as it was recorded once: it cannot be compared with a boot id.
  if (v.boot.startsWith("{")) return undefined;
  const text = (field: unknown): field is string => typeof field === "string";
  const sessions = v.sessions.flatMap((entry: unknown): RecordedSession[] => {
    if (!entry || typeof entry !== "object") return [];
    const s = entry as Record<string, unknown>;
    if (!text(s.name) || !restorable(s.name) || !Array.isArray(s.windows)) return [];
    const windows = s.windows.flatMap((item: unknown): RecordedWindow[] => {
      if (!item || typeof item !== "object") return [];
      const w = item as Record<string, unknown>;
      if (!Number.isInteger(w.index) || (w.index as number) < 0 || !text(w.path)) return [];
      const a = w.agent as Record<string, unknown> | undefined;
      const agent = a && typeof a === "object" && text(a.id)
        ? { id: a.id, mode: text(a.mode) ? a.mode : null, account: text(a.account) ? a.account : null, ...(text(a.conversation) ? { conversation: a.conversation } : {}) }
        : undefined;
      return [{ index: w.index as number, path: w.path, ...(agent ? { agent } : {}) }];
    });
    return windows.length ? [{ name: s.name, windows }] : [];
  });
  return { boot: v.boot, at: v.at, sessions };
}
