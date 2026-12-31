// Folders the user picked in the app for an agent it then started: the agent's
// question whether to trust that folder is answered for them, once, in that
// terminal. Kept in memory only; a session an agent or a script opened through
// app control is never listed here.

/** A worktree's setup commands run before its agent starts, so this is generous. */
const VALID_MS = 15 * 60_000;

const picked = new Map<string, { folder: string; until: number }>();

export function folderPicked(tileId: string, folder: string): void {
  picked.set(tileId, { folder, until: Date.now() + VALID_MS });
}

/** The folder the agent starting in this tile may trust, or null. */
export function pickedFolder(tileId: string): string | null {
  const entry = picked.get(tileId);
  if (!entry) return null;
  if (Date.now() < entry.until) return entry.folder;
  picked.delete(tileId);
  return null;
}

export function forgetPickedFolder(tileId: string): void {
  picked.delete(tileId);
}
