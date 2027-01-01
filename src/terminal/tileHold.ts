// A tile off screen lets go of its terminal a moment after it is hidden, so
// nothing reads its screen or types into it. A hold keeps it attached (or
// attaches it again) for as long as a notification needs it: to read a prompt
// its agent waits on, or to take a reply.

interface HoldTarget {
  /** Looks again at whether the terminal should be attached. */
  recheck(): void;
  /** Whether the terminal is attached and takes input. */
  ready(): boolean;
  /** Attaches again when the tile shows that its session ended or its connection was lost. */
  relink(): void;
}

const targets = new Map<string, HoldTarget>();
const heldUntil = new Map<string, number>();
const POLL_MS = 80;

export function registerHoldTarget(tileId: string, target: HoldTarget): () => void {
  targets.set(tileId, target);
  return () => { if (targets.get(tileId) === target) targets.delete(tileId); };
}

/** Whether a tile is kept attached while hidden right now. */
export function tileHeld(tileId: string): boolean {
  const until = heldUntil.get(tileId);
  if (until === undefined) return false;
  if (until > performance.now()) return true;
  heldUntil.delete(tileId);
  return false;
}

/** Keeps a tile's terminal attached for at least `ms`, hidden or not. */
export function holdTile(tileId: string, ms: number): void {
  const until = performance.now() + ms;
  if (until <= (heldUntil.get(tileId) ?? 0)) return;
  heldUntil.set(tileId, until);
  targets.get(tileId)?.recheck();
  // Past the end, so the check that lets it go again finds the hold over.
  setTimeout(() => targets.get(tileId)?.recheck(), ms + 20);
}

/** A session with the tile's name was just started: a tile left from an earlier one attaches to it. */
export function relinkTile(tileId: string): void {
  targets.get(tileId)?.relink();
}

/** Holds a tile and waits until its terminal takes input; false when it does not in time. */
export async function attachTile(tileId: string, holdMs: number, timeoutMs = 6000): Promise<boolean> {
  holdTile(tileId, holdMs);
  const deadline = performance.now() + timeoutMs;
  while (!targets.get(tileId)?.ready()) {
    if (!targets.has(tileId) || performance.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
  return true;
}
