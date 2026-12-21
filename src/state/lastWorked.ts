// When each session tile was last seen working, so opening the app or a
// workspace lands on the session that worked there last. Kept in localStorage,
// read again on every change because detached windows write it too.

const KEY = "pzza.lastWorked";
const MAX_TILES = 200;
/** Tiles working right now, and since when. */
const working = new Map<string, number>();

function load(): Record<string, number> {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(KEY) ?? "{}");
    if (!saved || typeof saved !== "object" || Array.isArray(saved)) return {};
    return Object.fromEntries(Object.entries(saved).filter((entry): entry is [string, number] => typeof entry[1] === "number" && Number.isFinite(entry[1])));
  } catch {
    return {};
  }
}

function mark(tileId: string): void {
  const latest = Object.entries({ ...load(), [tileId]: Date.now() }).sort((a, b) => b[1] - a[1]).slice(0, MAX_TILES);
  try { localStorage.setItem(KEY, JSON.stringify(Object.fromEntries(latest))); } catch { /* Full or blocked storage only loses the preference. */ }
}

/** Notes a tile as working until the returned function runs. */
export function trackWork(tileId: string): () => void {
  working.set(tileId, Date.now());
  mark(tileId);
  // Kept fresh, so quitting the app in the middle of long work remembers it.
  const timer = setInterval(() => mark(tileId), 30_000);
  return () => {
    clearInterval(timer);
    working.delete(tileId);
    mark(tileId);
  };
}

/** Of these tiles, the one working now (the latest to start), else the last that worked; undefined when none has. */
export function lastWorkedTile(tileIds: readonly string[]): string | undefined {
  const latest = (at: (id: string) => number | undefined) => tileIds.reduce<string | undefined>((best, id) => {
    const time = at(id);
    return time !== undefined && (best === undefined || time > (at(best) ?? 0)) ? id : best;
  }, undefined);
  const saved = load();
  return latest((id) => working.get(id)) ?? latest((id) => (Object.hasOwn(saved, id) ? saved[id] : undefined));
}
