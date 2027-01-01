// Work the app does on its own (a checkpoint for every session when it opens)
// waits its turn here. The webview keeps only six connections open to the
// agent; taking them all would hold back whatever the user clicks next.

export const BACKGROUND_LIMITS = { total: 4, perDevice: 2 };

interface Waiting { device: string; start(): void }

export function createBackgroundTurns(limits = BACKGROUND_LIMITS) {
  const running = new Map<string, number>();
  const waiting: Waiting[] = [];
  let total = 0;
  const next = () => {
    for (let index = 0; index < waiting.length && total < limits.total;) {
      const { device, start } = waiting[index];
      const busy = running.get(device) ?? 0;
      // A slow device never holds back the others.
      if (busy >= limits.perDevice) { index += 1; continue; }
      waiting.splice(index, 1);
      running.set(device, busy + 1);
      total += 1;
      start();
    }
  };
  /** Runs `task` once `device` has a free turn, in the order the tasks came. */
  return <T,>(device: string, task: () => Promise<T>): Promise<T> => new Promise<T>((resolve, reject) => {
    waiting.push({
      device,
      start: () => void Promise.resolve().then(task).then(resolve, reject).finally(() => {
        const left = (running.get(device) ?? 1) - 1;
        if (left > 0) running.set(device, left); else running.delete(device);
        total -= 1;
        next();
      }),
    });
    next();
  });
}

export const inBackground = createBackgroundTurns();
