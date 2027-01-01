// Shared transport for the Devices hub (live stats, processes, Docker).
//
// A device is either this one (host "") or another one reached over SSH from
// this agent. Remote work reuses the multiplexed SSH connection device-info.js
// opens, so a poll costs one round trip on an already open connection. Code
// sent to a device is fixed text: parameters always travel as JSON or as
// single-quoted shell arguments, never spliced into the code itself.
import { execFile } from "node:child_process";
import { remoteShell } from "./remote-shell.js";
import { SSH_TOKEN, remoteNodeCommand, shQuote } from "./shell.js";
import { isJsonObject, readBody } from "./http.js";

// Shared by every probe that talks to another device, so all of them ride the
// same ControlMaster socket instead of paying a fresh SSH handshake each time.
export const SSH_MUX_OPTIONS = Object.freeze([
  "-o", "BatchMode=yes", "-o", "ConnectTimeout=5", "-o", "StrictHostKeyChecking=yes",
  "-o", "ControlMaster=auto", "-o", "ControlPath=~/.ssh/pzza-mux-%C", "-o", "ControlPersist=120",
]);

// Requests of one kind to one device share a connection with its terminals, and
// an SSH server takes only a few at a time on one (10 by default). Those above
// that would each open a connection of their own, which a firewall soon
// refuses, so they wait for their turn here.
const AT_ONCE = 4;
export function createTurns() {
  const lines = new Map();
  return async function inTurn(host, work) {
    let line = lines.get(host);
    if (!line) { line = { running: 0, waiting: [] }; lines.set(host, line); }
    // The one that ends hands its place on, so nobody slips in between.
    if (line.running < AT_ONCE) line.running++;
    else await new Promise((resolve) => line.waiting.push(resolve));
    try { return await work(); }
    finally {
      const next = line.waiting.shift();
      if (next) next();
      else if (--line.running === 0) lines.delete(host);
    }
  };
}

// An error with the HTTP status the route should answer with.
export class DeviceHubError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// "" (this device) or an SSH target; anything else is refused rather than
// silently treated as this device.
export function hubHost(value) {
  if (value === undefined || value === "") return "";
  if (typeof value !== "string" || !SSH_TOKEN.test(value)) throw new DeviceHubError(400, "Invalid device host");
  return value;
}

// Answers a route from a DeviceHubError (or a generic 503 for anything else).
export function hubFailure(json, res, error, fallback) {
  if (error instanceof DeviceHubError) return json(res, error.status, { error: error.message });
  return json(res, 503, { error: fallback });
}

// One in-flight request per key: concurrent polls for the same device and
// route share a single round trip.
export function sharedRequest(pending, key, start) {
  if (pending.has(key)) return pending.get(key);
  const request = Promise.resolve().then(start).finally(() => pending.delete(key));
  pending.set(key, request);
  return request;
}

const NODE_MISSING = "@@pzza-node-missing";

// The script `node -e` runs on a device: the probe and its helper functions,
// serialized from their source, then called with JSON options. Every helper
// must be self-contained (no references to anything outside its own body).
export function probeScript(probe, options, helpers = {}) {
  const table = Object.entries(helpers).map(([name, fn]) => `${JSON.stringify(name)}: ${fn.toString()}`).join(",\n");
  return `const helpers = {${table}};\n(${probe.toString()})(${JSON.stringify(options)}, helpers)`
    + `.then((result) => process.stdout.write(JSON.stringify({ ok: true, result })),`
    + ` () => process.stdout.write(JSON.stringify({ ok: false })));`;
}

// The reason a device command failed before its own exit status mattered:
// too much output, a timeout, or no connection. Null for an ordinary exit.
function transportFailure(error, host) {
  if (error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") return new DeviceHubError(503, "The device returned more output than expected.");
  if (error.killed || error.signal) return new DeviceHubError(503, "The device did not answer in time.");
  if (typeof error.code === "string") return new DeviceHubError(503, host ? "Could not connect to this device over SSH." : "The device command could not run.");
  // ssh itself exits 255 on connection failures; the probes and scripts never do.
  if (host && error.code === 255) return new DeviceHubError(503, "Could not connect to this device over SSH.");
  return null;
}

// Runs a probe function on a device. Locally it runs in this process; on
// another device it runs under `node -e` over the shared SSH connection.
export async function runDeviceProbe(host, probe, options, helpers, { timeout = 10_000, maxBuffer = 4 * 1024 * 1024, exec = execFile } = {}) {
  if (!host) {
    try { return await probe(options, helpers); }
    catch { throw new DeviceHubError(503, "The device probe failed."); }
  }
  const script = probeScript(probe, options, helpers);
  const command = remoteNodeCommand(script, `printf '%s' ${shQuote(NODE_MISSING)}`);
  const stdout = await new Promise((resolve, reject) => {
    exec("ssh", [...SSH_MUX_OPTIONS, host, command], { timeout, maxBuffer }, (error, out) => {
      if (error) return reject(transportFailure(error, host) || new DeviceHubError(503, "The device probe failed."));
      resolve(String(out));
    });
  });
  if (stdout.trim() === NODE_MISSING) throw new DeviceHubError(503, "Node.js is required on this device for live system details.");
  let payload = null;
  try { payload = JSON.parse(stdout); } catch { /* handled below */ }
  if (!payload || payload.ok !== true) throw new DeviceHubError(503, "The device probe failed.");
  return payload.result;
}

// Runs a fixed shell script with positional arguments ($1, $2, ...) on a
// device. Resolves with the exit code and both streams whatever the script's
// exit status; rejects only when the device itself could not be reached.
export function runDeviceShell(host, script, args = [], { timeout = 10_000, maxBuffer = 4 * 1024 * 1024, exec = execFile } = {}) {
  const [command, argv] = host
    ? ["ssh", [...SSH_MUX_OPTIONS, host, remoteShell(script, args)]]
    : ["sh", ["-c", script, "sh", ...args]];
  return new Promise((resolve, reject) => {
    exec(command, argv, { timeout, maxBuffer }, (error, stdout, stderr) => {
      const failure = error && transportFailure(error, host);
      if (failure) return reject(failure);
      resolve({ code: error ? error.code : 0, stdout: String(stdout || ""), stderr: String(stderr || "") });
    });
  });
}

// Retires this device's shared SSH connection so the next command to it signs
// in again, picking up changes such as a new group membership. It uses
// `-O stop`, not `-O exit`: the old connection stops accepting new sessions
// (its control socket goes away, so the next ssh opens a fresh one) but keeps
// serving the sessions it has, so open terminal tiles are not cut. It ends on
// its own once its last session closes; port forwards it carries end then.
export function reconnectDevice(host, { exec = execFile } = {}) {
  if (typeof host !== "string" || !host || !SSH_TOKEN.test(host)) return Promise.reject(new DeviceHubError(400, "Invalid device host"));
  return new Promise((resolve, reject) => {
    exec("ssh", [...SSH_MUX_OPTIONS, "-O", "stop", host], { timeout: 5_000, maxBuffer: 64 * 1024 }, (error) => {
      if (error && (error.killed || error.signal)) return reject(new DeviceHubError(503, "The connection did not answer in time."));
      if (error && typeof error.code === "string") return reject(new DeviceHubError(503, "ssh could not run on this device."));
      // A failing `-O stop` means no shared connection was open: the next
      // command signs in fresh anyway.
      resolve({
        host, closed: !error,
        detail: error ? "No shared connection to this device was open; the next connection signs in again."
          : "New connections to this device sign in again. Open terminals keep their current connection until they close.",
      });
    });
  });
}

// POST /device/reconnect {host}: another device only, never this one.
export async function deviceReconnectRouter(req, res, url, json) {
  if (url.pathname !== "/device/reconnect" || req.method !== "POST") return false;
  const body = await readBody(req);
  try {
    if (!isJsonObject(body)) throw new DeviceHubError(400, "invalid request");
    json(res, 200, await reconnectDevice(body.host));
  } catch (error) {
    hubFailure(json, res, error, "Could not reconnect to this device.");
  }
  return true;
}
