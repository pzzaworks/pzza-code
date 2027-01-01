// Port forwarding (client/receiver only): mirror the devbox's listening ports
// onto this machine over the ssh master, in-process. The receiver owns the
// ssh -L forwards, so the global enable/disable lives here.
import { execFile } from "node:child_process";
import { DEVBOX, IS_CLIENT, MIN_PORT, SKIP } from "./config.js";
import { listPorts } from "./ports.js";

let fwdEnabled = true;
const active = new Set();

// A port counts as active only while the master holds its forward.
function forwardPort(port, on) {
  const spec = `${port}:127.0.0.1:${port}`;
  execFile("ssh", ["-O", on ? "forward" : "cancel", "-L", spec, DEVBOX], (err) => { if (on && err) active.delete(port); });
}

function ensureMaster(cb) {
  execFile("ssh", ["-O", "check", DEVBOX], (err) => {
    if (!err) return cb(true);
    // The forwards ended with the master that held them.
    active.clear();
    // Bound the fresh connection so a dropped source device fails fast instead
    // of blocking the reconcile on the OS default connect timeout (~75s+).
    execFile("ssh", ["-o", "BatchMode=yes", "-o", "ConnectTimeout=8", "-N", "-f", DEVBOX], () =>
      execFile("ssh", ["-O", "check", DEVBOX], (e2) => cb(!e2)),
    );
  });
}

export async function reconcile() {
  if (!IS_CLIENT) return;
  if (!fwdEnabled) {
    for (const p of active) forwardPort(p, false);
    active.clear();
    return;
  }
  ensureMaster(async (up) => {
    if (!up) return;
    // Unreadable this round: the forwards stay as they are.
    const ports = await listPorts().catch(() => null);
    if (!ports) return;
    // Turned off while the ports were read.
    if (!fwdEnabled) return;
    const wanted = ports.filter((p) => p >= MIN_PORT && !SKIP.has(p));
    for (const p of wanted) {
      if (!active.has(p)) {
        forwardPort(p, true);
        active.add(p);
      }
    }
    for (const p of [...active]) {
      if (!wanted.includes(p)) {
        forwardPort(p, false);
        active.delete(p);
      }
    }
  });
}

// Start the periodic reconcile loop (no-op on a source device).
export function startForwardLoop() {
  if (IS_CLIENT) setInterval(reconcile, 4000);
}

export function forwardStatus() {
  return { enabled: fwdEnabled, active: [...active].sort((a, b) => a - b) };
}

export function setForwardEnabled(enabled) {
  fwdEnabled = enabled !== false;
  reconcile();
  return fwdEnabled;
}
