// Wheel scrolling for a program that reads the mouse (an agent's full-screen
// view, or tmux's copy-mode). The terminal would send one report per wheel
// event, and a trackpad fires 60-120 of them a second: each makes tmux and
// the program redraw the whole screen, so a slow redraw builds a backlog that
// stutters and keeps scrolling after the fingers stop. Here the steps go out
// as one write per frame, and the next write waits until the program drew
// the last one, so only as many steps queue as one batch holds and the
// scroll stops when the fingers do.

// The most steps one write carries; a wait drops any beyond it.
export const MAX_BATCH = 12;
// A program that draws nothing for a batch (already at the top) must not hold
// the next one forever.
export const DRAW_TIMEOUT_MS = 90;

export interface WheelBatcher {
  /** One wheel step (-1 up, 1 down) over the 1-based cell, with SGR modifier bits. */
  step(direction: -1 | 1, column: number, row: number, modifiers: number): void;
  /** Output arrived: the program drew, so the next batch may go. */
  drew(): void;
  dispose(): void;
}

export interface WheelBatcherHost {
  send(reports: string): void;
  frame(callback: () => void): number;
  cancelFrame(handle: number): void;
  setTimer(callback: () => void, ms: number): ReturnType<typeof setTimeout>;
  clearTimer(timer: ReturnType<typeof setTimeout>): void;
}

// An SGR wheel report: button 64 up, 65 down, plus shift/meta/ctrl bits.
export function wheelReport(direction: -1 | 1, column: number, row: number, modifiers: number): string {
  return `\x1b[<${(direction < 0 ? 64 : 65) + modifiers};${column};${row}M`;
}

export function createWheelBatcher(host: WheelBatcherHost): WheelBatcher {
  // Steps not sent yet, up negative and down positive; opposite steps cancel.
  let pending = 0;
  let at = { column: 1, row: 1, modifiers: 0 };
  let frame: number | null = null;
  let waiting: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;

  const schedule = () => {
    if (disposed || pending === 0 || frame !== null || waiting !== null) return;
    frame = host.frame(flush);
  };
  const release = () => {
    if (waiting === null) return;
    host.clearTimer(waiting);
    waiting = null;
    schedule();
  };
  const flush = () => {
    frame = null;
    if (disposed || pending === 0) return;
    const direction = pending < 0 ? -1 : 1;
    const count = Math.min(Math.abs(pending), MAX_BATCH);
    pending -= direction * count;
    waiting = host.setTimer(release, DRAW_TIMEOUT_MS);
    host.send(wheelReport(direction, at.column, at.row, at.modifiers).repeat(count));
  };

  return {
    step(direction, column, row, modifiers) {
      if (disposed) return;
      // A turn drops what was still going the other way.
      if (pending !== 0 && Math.sign(pending) !== direction) pending = 0;
      pending = Math.max(-MAX_BATCH, Math.min(MAX_BATCH, pending + direction));
      at = { column, row, modifiers };
      schedule();
    },
    drew: release,
    dispose() {
      disposed = true;
      pending = 0;
      if (frame !== null) host.cancelFrame(frame);
      if (waiting !== null) host.clearTimer(waiting);
      frame = null;
      waiting = null;
    },
  };
}
