// Brings a tile back after its connection dropped (the Mac slept, the network
// changed, the device restarted). The session itself keeps running in tmux, so
// only the attachment is made again. A session that ended, or was detached on
// purpose, is never reopened without being asked.

export type TileLink =
  | { phase: "reconnecting"; waiting: boolean }
  | { phase: "lost" }
  | { phase: "ended" }
  | { phase: "detached" }
  | { phase: "failed"; message: string };

/** ssh's own exit status for a connection that failed or dropped. */
const SSH_CONNECTION_LOST = 255;
// Spread out: a device's firewall may refuse many quick connections, and every
// visible tile of that device asks.
const DELAYS_MS = [1000, 3000, 8000, 15_000, 30_000, 60_000, 60_000, 60_000];
// An attachment that drops sooner never really came back.
const STABLE_MS = 15_000;

/** What a closed attachment means, from its exit status and the last thing it printed. */
export function closedLink(code: number, lastOutput: string): TileLink {
  if (code === SSH_CONNECTION_LOST) return { phase: "lost" };
  if (code !== 0) return { phase: "failed", message: `The terminal stopped with status ${code}.` };
  return { phase: /\[detached \(/.test(lastOutput) ? "detached" : "ended" };
}

interface ReconnectOptions {
  attach: () => void;
  onChange: (link: TileLink | null) => void;
  random?: () => number;
  now?: () => number;
  schedule?: (callback: () => void, milliseconds: number) => ReturnType<typeof setTimeout>;
  unschedule?: (timer: ReturnType<typeof setTimeout>) => void;
}

export function createTileReconnect({
  attach, onChange, random = Math.random, now = Date.now,
  schedule = (callback, milliseconds) => setTimeout(callback, milliseconds), unschedule = (timer) => clearTimeout(timer),
}: ReconnectOptions) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let link: TileLink | null = null;
  let attempt = 0;
  let attachedAt: number | undefined;
  const clear = () => {
    if (timer !== undefined) unschedule(timer);
    timer = undefined;
  };
  const show = (next: TileLink | null) => {
    if (link === next) return;
    link = next;
    onChange(next);
  };
  const connect = () => {
    clear();
    attempt++;
    show({ phase: "reconnecting", waiting: false });
    attach();
  };
  return {
    /** The attachment closed. Returns whether it is now up to the user. */
    closed(next: TileLink): boolean {
      clear();
      if (attachedAt !== undefined && now() - attachedAt >= STABLE_MS) attempt = 0;
      attachedAt = undefined;
      if (next.phase !== "lost" || attempt >= DELAYS_MS.length) { show(next); return true; }
      show({ phase: "reconnecting", waiting: true });
      timer = schedule(connect, Math.round(DELAYS_MS[attempt] * (0.8 + random() * 0.4)));
      return false;
    },
    /** The session's screen is being drawn again. */
    attached() {
      attachedAt ??= now();
      show(null);
    },
    /** The network or the window came back: a lost connection is worth another try. */
    wake() {
      if (link?.phase === "lost" || (link?.phase === "reconnecting" && link.waiting)) { attempt = 0; connect(); }
    },
    /** Asked for by the user. */
    retry() {
      if (!link || (link.phase === "reconnecting" && !link.waiting)) return;
      attempt = 0;
      connect();
    },
    /** The tile was hidden or closed; it attaches afresh when it is shown. */
    cancel() {
      clear();
      attempt = 0;
      attachedAt = undefined;
      show(null);
    },
  };
}
