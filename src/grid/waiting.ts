import type { Notice } from "../state/notifications";

// What a session's unread notices come down to in its tile's header: one state, how
// long it has been so, and the words that say why.

export type WaitingKind = "asks" | "done" | "ended" | "note";
export interface WaitingSession { tileId: string; kind: WaitingKind; since: number; text: string }

const KINDS: Partial<Record<NonNullable<Notice["event"]>, WaitingKind>> = {
  "agent-permission": "asks", "terminal-bell": "asks", "agent-start-failed": "asks", "setup-failed": "asks", "agent-finished": "done", "terminal-exit": "ended",
};
// Of several notices from one session the most pressing one speaks for it.
const ORDER: readonly WaitingKind[] = ["asks", "done", "ended", "note"];
const firstLine = (text: string): string => text.split("\n").map((line) => line.trim()).find(Boolean) ?? "";

/**
 * The sessions with something unread. Those that ask come first, and the one
 * that has waited longest leads: the newest notice is the one people see
 * anyway, the one from half an hour ago is the one they forget.
 */
export function waitingSessions(items: readonly Notice[]): WaitingSession[] {
  const byTile = new Map<string, WaitingSession>();
  for (const item of items) {
    const tileId = item.target?.tileId;
    if (item.read || !tileId) continue;
    const kind = (item.event && KINDS[item.event]) ?? "note";
    const known = byTile.get(tileId);
    const more = known ? ORDER.indexOf(kind) - ORDER.indexOf(known.kind) : -1;
    // The same kind twice: it waits since the first, and the newest words say why.
    if (known && more === 0) {
      const newest = item.createdAt > known.since ? firstLine(item.body) || item.title : known.text;
      byTile.set(tileId, { ...known, since: Math.min(known.since, item.createdAt), text: newest });
    } else if (more < 0) byTile.set(tileId, { tileId, kind, since: item.createdAt, text: firstLine(item.body) || item.title });
  }
  return [...byTile.values()].sort((a, b) => ORDER.indexOf(a.kind) - ORDER.indexOf(b.kind) || a.since - b.since);
}

export const WAITING_LABELS: Record<WaitingKind, string> = { asks: "Needs you", done: "Done", ended: "Ended", note: "News" };

/** How long, in the space of a few letters: "now", "4m", "2h", "3d". */
export function shortAge(since: number, now: number): string {
  const minutes = Math.floor(Math.max(0, now - since) / 60000);
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes}m`;
  return minutes < 1440 ? `${Math.floor(minutes / 60)}h` : `${Math.floor(minutes / 1440)}d`;
}
