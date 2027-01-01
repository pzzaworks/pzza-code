import type { AgentSessionRow } from "../../server/lib/agent-sessions.js";

// What the Agent sessions window holds of one device's list: a run of rows that
// starts at `base` and grows at its end.

export interface LoadedRows { rows: AgentSessionRow[]; base: number }

const sameRow = (row: AgentSessionRow) => `${row.agent}\u0000${row.id}`;

/** The rows after a page came in: added at the end (`append`), or in the place of what was there. */
export function withPage(list: LoadedRows, page: readonly AgentSessionRow[], offset: number, append: boolean): LoadedRows {
  if (!append) return { rows: [...page], base: offset };
  const seen = new Set(list.rows.map(sameRow));
  // The first row on screen stays the first: only the end moved.
  return { rows: [...list.rows, ...page.filter((row) => !seen.has(sameRow(row)))], base: list.base };
}

/** "151-227": which of `total` are on screen. Never past the end, also while a scan still counts. */
export function shownRange(base: number, count: number, total: number): string {
  const last = Math.max(1, Math.min(base + count, total));
  return `${Math.min(base + 1, last).toLocaleString()}-${last.toLocaleString()}`;
}
