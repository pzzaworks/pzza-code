import { fetchSessionSteps } from "../serverApi";
import { playStep, soundOn, useSounds } from "./sounds";
import { loudestStep } from "./soundRules";

// The sounds of agents at work: while one is mid-turn, its device is asked
// what it did since, one request for all its sessions.

const LOCAL_MS = 1500, REMOTE_MS = 4000;
/** A device whose agent is too old for this, or that does not answer, is asked again after this long. */
const RETRY_MS = 60_000;

interface Worker { tileId: string; session: string; window?: number; agent: string; after?: string }
const devices = new Map<string, { workers: Set<Worker>; timer?: ReturnType<typeof setTimeout> }>();

async function read(host: string): Promise<void> {
  const device = devices.get(host);
  if (!device) return;
  let next = host ? REMOTE_MS : LOCAL_MS;
  if (soundOn(useSounds.getState(), "step")) {
    const workers = [...device.workers].slice(0, 32);
    try {
      const rows = await fetchSessionSteps(host, workers.map(({ session, window, after }) => ({ session, window, after })));
      workers.forEach((worker, at) => {
        const row = rows[at];
        if (!row || !device.workers.has(worker)) return;
        worker.after = row.cursor;
        const step = loudestStep(row.steps);
        if (step) playStep(step, worker.tileId, worker.agent);
      });
    } catch { next = RETRY_MS; }
  } else {
    // What happened while nobody listened is not told later.
    for (const worker of device.workers) worker.after = undefined;
  }
  if (devices.get(host) === device) device.timer = setTimeout(() => void read(host), next);
}

/** Follows the steps of an agent until the returned function runs. `host` is "" for this Mac. */
export function followSteps(host: string, worker: Worker): () => void {
  let device = devices.get(host);
  if (!device) {
    device = { workers: new Set() };
    devices.set(host, device);
    device.timer = setTimeout(() => void read(host), 0);
  }
  const { workers } = device;
  workers.add(worker);
  return () => {
    workers.delete(worker);
    const now = devices.get(host);
    if (workers.size || now?.workers !== workers) return;
    clearTimeout(now.timer);
    devices.delete(host);
  };
}
