// App window control for agents on other devices.
//
// An MCP server talks to the PzzaCode agent of its own device, so an app
// window registers with every device that is allowed to control it, not only
// with this one. These routes carry the window's register/poll/asking/
// result/unregister calls to another device's agent over the multiplexed SSH
// connection the Devices hub already keeps open:
//
//   POST   /app/control/remote/register?host=   {clientId, label}
//   GET    /app/control/remote/poll?host=&clientId=
//   POST   /app/control/remote/asking?host=     {clientId, id}
//   POST   /app/control/remote/result?host=     {clientId, id, result?, error?}
//   DELETE /app/control/remote/client?host=&clientId=
//
// The script run on the device is fixed text. Parameters travel as one JSON
// line on stdin, never in the command line, and the device's agent token is
// read on the device and never leaves it: only the agent's answer crosses SSH.
// stdin stays open while the call waits; closing it (the app gave up and the
// ssh child was killed) aborts the call on the device, so a long-poll the app
// no longer listens to cannot pick up a command and lose it.
import { spawn as spawnProcess } from "node:child_process";
import { DeviceHubError, SSH_MUX_OPTIONS } from "./device-remote.js";
import { deviceNodeCommand } from "./device-agent.js";
import { readControlBody, validClientId } from "./app-control.js";
import { SSH_TOKEN } from "./shell.js";

// The device agent's port, as everywhere else this agent reaches another
// device's agent (device-agent.js).
const DEVICE_AGENT_PORT = 5190;
// The device agent answers a poll after at most 15 s (app-control.js pollMs);
// SSH may add a fresh sign-in (ConnectTimeout=5) on top of that.
const DEVICE_POLL_MS = 17_000;
const DEVICE_CALL_MS = 8_000;
const SSH_POLL_MS = 24_000;
const SSH_CALL_MS = 15_000;
const MAX_OUTPUT = 4 * 1024 * 1024;
// Statuses of the device agent the app may see as they are. Anything else
// (notably 401, which the app would take as its own agent's credential
// failing) becomes a 502.
const RELAYED = new Set([200, 400, 404, 409, 413, 422, 429, 503, 504]);
const AGENT_UNREACHABLE = 3;

// Runs on the other device under `node -e`; must stay self-contained.
async function appControlOnDevice() {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const stdin = process.stdin;
  stdin.setEncoding("utf8");
  const line = await new Promise((resolve, reject) => {
    let input = "";
    const done = (error, value) => {
      stdin.off("data", data);
      stdin.off("end", end);
      if (error) reject(error); else resolve(value);
    };
    const data = (chunk) => {
      input += chunk;
      const newline = input.indexOf("\n");
      if (newline >= 0) done(null, input.slice(0, newline));
      else if (input.length > 2 * 1024 * 1024) done(new Error("Request too large"));
    };
    const end = () => done(new Error("No request"));
    stdin.on("data", data);
    stdin.on("end", end);
  });
  const { op, port, clientId, payload } = JSON.parse(line);
  const query = `clientId=${encodeURIComponent(String(clientId))}`;
  const routes = {
    register: ["POST", "/app/control/register"],
    poll: ["GET", `/app/control/poll?${query}`],
    asking: ["POST", "/app/control/asking"],
    result: ["POST", "/app/control/result"],
    unregister: ["DELETE", `/app/control/client?${query}`],
  };
  if (!Object.prototype.hasOwnProperty.call(routes, op) || !Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid request");
  const [method, endpoint] = routes[op];
  const controller = new AbortController();
  setTimeout(() => controller.abort(), op === "poll" ? 17000 : 8000).unref();
  // The app side closes stdin when it stops waiting.
  stdin.on("end", () => controller.abort());
  stdin.on("close", () => controller.abort());
  stdin.resume();
  const file = path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), "pzzacode", "agent-token");
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  let token;
  try {
    const meta = fs.fstatSync(fd);
    if (!meta.isFile() || meta.size > 4096 || (meta.mode & 0o077) || (process.getuid && meta.uid !== process.getuid())) throw new Error("Unsafe token file");
    token = fs.readFileSync(fd, "utf8").trim();
  } finally { fs.closeSync(fd); }
  const response = await fetch(`http://127.0.0.1:${port}${endpoint}`, {
    method, redirect: "error", signal: controller.signal,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    ...(method === "POST" ? { body: JSON.stringify(payload) } : {}),
  });
  const body = await response.text();
  if (body.length > 2 * 1024 * 1024) throw new Error("Device response is too large");
  // Exit once written: the open stdin would otherwise keep this process alive.
  process.stdout.write(JSON.stringify({ status: response.status, body }), () => process.exit(0));
}

const DEVICE_SCRIPT = `(${appControlOnDevice.toString()})().catch(() => process.exit(${AGENT_UNREACHABLE}));`;

// "" is this device and has its own routes, so only another device's SSH
// target is accepted. SSH_TOKEN never starts with "-" and has no shell
// metacharacters; the host also goes after "--" below.
export function remoteControlHost(value) {
  if (typeof value !== "string" || !SSH_TOKEN.test(value)) throw new DeviceHubError(400, "Invalid device host");
  return value;
}

function exitFailure(code) {
  if (code === 255) return new DeviceHubError(503, "Could not connect to the device over SSH.");
  if (code === 127) return new DeviceHubError(503, "Node.js is required on the device for app window control.");
  if (code === AGENT_UNREACHABLE) return new DeviceHubError(503, "PzzaCode is not running on the device.");
  return new DeviceHubError(503, "The device could not complete the app control request.");
}

// The device agent's answer as {status, value}, value being its parsed JSON.
function deviceAnswer(stdout) {
  let envelope = null;
  try { envelope = JSON.parse(stdout); } catch { /* handled below */ }
  if (!envelope || !Number.isInteger(envelope.status) || typeof envelope.body !== "string") throw new DeviceHubError(502, "The device returned an invalid response.");
  let value = null;
  try { value = JSON.parse(envelope.body); } catch { throw new DeviceHubError(502, "The device returned an invalid response."); }
  if (!RELAYED.has(envelope.status)) return { status: 502, value: { error: "The device's PzzaCode agent refused the request." } };
  if (envelope.status !== 200) {
    const message = value && typeof value.error === "string" ? value.error.replace(/[\x00-\x1f\x7f]/g, " ").slice(0, 4096) : "App control failed on the device.";
    return { status: envelope.status, value: { error: message } };
  }
  return { status: 200, value };
}

/**
 * Relays app-control calls to other devices' agents over SSH. `spawn` is the
 * transport (child_process.spawn by default; tests inject their own) and
 * `agentPort` the device agent's port.
 */
export function createRemoteAppControl({ spawn = spawnProcess, agentPort = DEVICE_AGENT_PORT, maxActive = 64 } = {}) {
  let active = 0;
  function run(host, request, { signal } = {}) {
    if (active >= maxActive) return Promise.reject(new DeviceHubError(429, "Too many app control requests to other devices."));
    active++;
    const poll = request.op === "poll";
    return new Promise((resolve, reject) => {
      let child;
      try {
        child = spawn("ssh", ["-T", ...SSH_MUX_OPTIONS, "-o", "ForwardAgent=no", "-o", "PermitLocalCommand=no", "--", host, deviceNodeCommand(DEVICE_SCRIPT)],
          { stdio: ["pipe", "pipe", "ignore"] });
      } catch {
        active--;
        reject(new DeviceHubError(503, "ssh could not be started on this computer."));
        return;
      }
      let stdout = "";
      let size = 0;
      let settled = false;
      const finish = (error, value) => {
        if (settled) return;
        settled = true;
        active--;
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        // Killing ssh closes the channel, which ends stdin on the device and
        // aborts the call there.
        child.stdin.destroy();
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
        if (error) reject(error); else resolve(value);
      };
      const abort = () => finish(new DeviceHubError(499, "The app stopped waiting."));
      const timer = setTimeout(() => finish(new DeviceHubError(503, "The device did not answer in time.")), poll ? SSH_POLL_MS : SSH_CALL_MS);
      signal?.addEventListener("abort", abort, { once: true });
      child.on("error", () => finish(new DeviceHubError(503, "ssh could not be started on this computer.")));
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk) => {
        size += chunk.length;
        if (size > MAX_OUTPUT) finish(new DeviceHubError(503, "The device returned more output than expected."));
        else stdout += chunk;
      });
      child.on("close", (code) => {
        if (code !== 0) return finish(exitFailure(code));
        try { finish(null, deviceAnswer(stdout)); } catch (error) { finish(error); }
      });
      child.stdin.on("error", () => {});
      // One line, and stdin stays open: its end is the device side's abort.
      child.stdin.write(`${JSON.stringify({ ...request, port: agentPort })}\n`);
      if (signal?.aborted) abort();
    });
  }
  return {
    register: (host, clientId, label) => run(host, { op: "register", clientId, payload: { clientId, label, deviceHost: host } }),
    poll: (host, clientId, signal) => run(host, { op: "poll", clientId }, { signal }),
    asking: (host, clientId, id) => run(host, { op: "asking", clientId, payload: { clientId, id } }),
    result: (host, clientId, data) => run(host, { op: "result", clientId, payload: { ...data, clientId } }),
    unregister: (host, clientId) => run(host, { op: "unregister", clientId }),
  };
}

const fail = (message) => new DeviceHubError(400, message);

// Mounted only after the server's host and bearer-token checks, ahead of the
// local /app/control/ routes.
export function createRemoteAppControlRouter(remote = createRemoteAppControl(), respond = (res, status, value) => {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(value));
}) {
  return async function remoteAppControlRouter(req, res, url) {
    if (!url.pathname.startsWith("/app/control/remote/")) return false;
    try {
      const route = `${req.method} ${url.pathname}`;
      const host = remoteControlHost(url.searchParams.get("host"));
      let answer;
      if (route === "POST /app/control/remote/register") {
        const data = await readControlBody(req);
        if (!validClientId(data.clientId) || typeof data.label !== "string") throw fail("Invalid app client");
        answer = await remote.register(host, data.clientId, data.label);
      } else if (route === "GET /app/control/remote/poll") {
        const clientId = url.searchParams.get("clientId");
        if (!validClientId(clientId)) throw fail("An explicit valid clientId is required");
        const controller = new AbortController();
        const abort = () => controller.abort();
        res.once("close", abort);
        try { answer = await remote.poll(host, clientId, controller.signal); }
        finally { res.off("close", abort); }
      } else if (route === "POST /app/control/remote/asking" || route === "POST /app/control/remote/result") {
        const data = await readControlBody(req);
        if (!validClientId(data.clientId) || typeof data.id !== "string") throw fail("Invalid command result");
        answer = route.endsWith("/asking") ? await remote.asking(host, data.clientId, data.id) : await remote.result(host, data.clientId, { id: data.id, result: data.result, error: data.error });
      } else if (route === "DELETE /app/control/remote/client") {
        const clientId = url.searchParams.get("clientId");
        if (!validClientId(clientId)) throw fail("Invalid clientId");
        answer = await remote.unregister(host, clientId);
      } else throw new DeviceHubError(404, "Unknown app control route");
      if (!res.destroyed) respond(res, answer.status, answer.value);
    } catch (error) {
      if (res.destroyed) return true;
      respond(res, error instanceof DeviceHubError || Number.isInteger(error.status) ? error.status : 500,
        { error: Number.isInteger(error.status) ? error.message : "App control failed" });
    }
    return true;
  };
}
