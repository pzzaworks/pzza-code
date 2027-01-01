// Processes for the Devices hub: GET /device/processes and
// POST /device/process/signal, on this device or over SSH.
//
// Both read the process table with `ps` and only ever ask it for the
// executable name (comm), never arguments or environment. The helpers are
// serialized into the remote probe, so each must stay self-contained.
//
// CPU is current usage on both OSes, scaled like top (100 = one full core).
// macOS `ps %cpu` already is a recent average; Linux `ps` only knows the
// average over a process's whole life, so on Linux the probe reads each
// process's cumulative CPU ticks from /proc/<pid>/stat and this agent turns
// two readings into a percentage (null until it has two).
import { DeviceHubError, hubFailure, hubHost, runDeviceProbe, sharedRequest } from "./device-remote.js";
import { isJsonObject, readBody } from "./http.js";

export const PROCESS_SIGNALS = Object.freeze(["TERM", "INT", "HUP", "KILL", "STOP", "CONT"]);
// The port a device's own agent listens on (config.js default); the process
// holding it on another device is never offered for signalling.
const DEVICE_AGENT_PORT = 5190;

// `ps -o` columns per OS; comm goes last because it may contain spaces.
export function psColumns(platform) {
  return platform === "linux" ? "pid=,ppid=,user:32=,pmem=,rss=,etime=,nlwp=,comm=" : "pid=,ppid=,user=,%cpu=,%mem=,rss=,etime=,comm=";
}

// Rows of `ps -A -o <psColumns>`. macOS reports comm as the program's path,
// so its file name is used; Linux comm is already the short name (and may
// contain "/", as in kworker/0:1). etime is "[[dd-]hh:]mm:ss". Linux rows
// carry no CPU figure here (see the note at the top).
export function parsePs(text, platform) {
  const linux = platform === "linux";
  const pattern = linux
    ? /^\s*(\d+)\s+(\d+)\s+(\S+)\s+()([\d.,]+)\s+(\d+)\s+(\S+)\s+(\d+)\s+(.+)$/
    : /^\s*(\d+)\s+(\d+)\s+(\S+)\s+([\d.,]+)\s+([\d.,]+)\s+(\d+)\s+(\S+)\s+()(.+)$/;
  const rows = [];
  for (const line of String(text).split("\n")) {
    const match = line.match(pattern);
    if (!match) continue;
    const comm = match[9].trim();
    const age = match[7].match(/^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/);
    rows.push({
      pid: Number(match[1]), ppid: Number(match[2]), user: match[3],
      name: !linux && comm.startsWith("/") ? comm.slice(comm.lastIndexOf("/") + 1) : comm,
      cpu: linux ? null : Number(match[4].replace(",", ".")), memory: Number(match[5].replace(",", ".")), rss: Number(match[6]) * 1024,
      elapsed: age ? Number(age[1] || 0) * 86400 + Number(age[2] || 0) * 3600 + Number(age[3]) * 60 + Number(age[4]) : 0,
      threads: linux ? Number(match[8]) : null,
    });
  }
  return rows;
}

// /proc/<pid>/stat: cumulative user+system CPU ticks and the start time
// (ticks after boot, which tells a reused PID apart). The name field may
// hold spaces and parentheses, so fields are counted after its last ")".
export function parseProcPidStat(text) {
  const close = String(text).lastIndexOf(")");
  if (close < 0) return null;
  const fields = String(text).slice(close + 2).trim().split(/\s+/);
  // fields[0] is field 3 (state): utime is 14, stime 15, starttime 22.
  const ticks = Number(fields[11]) + Number(fields[12]);
  const start = Number(fields[19]);
  return Number.isFinite(ticks) && Number.isFinite(start) && fields.length >= 20 ? { ticks, start } : null;
}

// Process ids in `ss -ltnp` (pid=123) or `lsof -t` (one id per line) output.
export function parseListenerPids(text) {
  const pids = new Set();
  for (const match of String(text).matchAll(/pid=(\d+)/g)) pids.add(Number(match[1]));
  for (const line of String(text).split("\n")) if (/^\d+$/.test(line.trim())) pids.add(Number(line.trim()));
  return [...pids];
}

// Processes never offered for signalling: PID 1 and below, the probe's own
// process and every ancestor of it (this agent and the app locally; the SSH
// session that carries the probe remotely), plus `extra` (a device's agent).
export function protectedPids(rows, self, extra = []) {
  const parents = new Map(rows.map((row) => [row.pid, row.ppid]));
  const chain = new Set();
  for (let pid = self; pid > 0 && chain.size < 64 && !chain.has(pid); pid = parents.get(pid) ?? 0) chain.add(pid);
  return new Set([...chain, ...extra.filter((pid) => Number.isInteger(pid))]);
}

export const PROCESS_HELPERS = Object.freeze({ psColumns, parsePs, parseProcPidStat, parseListenerPids, protectedPids });

// The device-side probe for both routes. With `options.signal` it signals
// one process, otherwise it lists all of them (this agent sorts and caps).
// In tests `helpers` may also carry a fake `run`, `read`, `kill`, `platform`
// and `self`.
export async function processProbe(options, helpers) {
  const os = await import("node:os");
  const fs = await import("node:fs/promises");
  const { execFile } = await import("node:child_process");
  const platform = helpers.platform || os.platform();
  if (platform !== "linux" && platform !== "darwin") throw new Error("Processes are not available on this operating system.");
  const run = helpers.run || ((command, args) => new Promise((resolve) => {
    execFile(command, args, { timeout: 5000, maxBuffer: 16 * 1024 * 1024, env: { ...process.env, LC_ALL: "C" } },
      (error, stdout) => resolve(error ? null : String(stdout)));
  }));
  const read = helpers.read || ((file) => fs.readFile(file, "utf8").catch(() => ""));
  const self = helpers.self ?? process.pid;
  const port = Number.isInteger(options.agentPort) && options.agentPort > 0 && options.agentPort < 65536 ? options.agentPort : null;
  const [table, listeners] = await Promise.all([
    run("ps", ["-A", "-o", helpers.psColumns(platform)]),
    port === null ? "" : platform === "linux" ? run("ss", ["-ltnpH", "sport", "=", `:${port}`]) : run("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-t"]),
  ]);
  if (table === null) throw new Error("The process table could not be read.");
  const rows = helpers.parsePs(table, platform);
  const guarded = helpers.protectedPids(rows, self, helpers.parseListenerPids(listeners || ""));

  if (options.signal !== undefined) {
    const { pid, name, signal } = options;
    if (!Number.isInteger(pid) || pid <= 1 || typeof name !== "string" || !["TERM", "INT", "HUP", "KILL", "STOP", "CONT"].includes(signal)) {
      return { status: 400, error: "Invalid process or signal." };
    }
    if (guarded.has(pid)) return { status: 403, error: "This process is protected and cannot be signalled." };
    // The name is re-read right before signalling, so a PID the system has
    // since given to another program is never hit.
    const current = rows.find((row) => row.pid === pid);
    if (!current) return { status: 409, error: "The process already exited." };
    if (current.name !== name) return { status: 409, error: "The process changed; refresh and try again." };
    try {
      (helpers.kill || process.kill)(pid, `SIG${signal}`);
    } catch (error) {
      if (error?.code === "EPERM") return { status: 403, error: "Not permitted to signal this process (owned by another user)." };
      if (error?.code === "ESRCH") return { status: 409, error: "The process already exited." };
      return { status: 503, error: "Could not signal the process." };
    }
    return { status: 200, result: { pid, signal } };
  }

  // On another device the probe itself and the shell SSH started it from
  // exist only for this call; listing them would only add noise.
  if (options.hideProbe === true) {
    const probeShell = rows.find((row) => row.pid === self)?.ppid;
    for (let index = rows.length - 1; index >= 0; index--) if (rows[index].pid === self || rows[index].pid === probeShell) rows.splice(index, 1);
  }
  const listed = rows.slice(0, 10_000);
  let clock = null;
  if (platform === "linux") {
    const [uptime, hz] = await Promise.all([read("/proc/uptime"), run("getconf", ["CLK_TCK"])]);
    // Bounded parallel reads; a process that exited since `ps` simply has no reading.
    for (let offset = 0; offset < listed.length; offset += 128) {
      await Promise.all(listed.slice(offset, offset + 128).map(async (row) => {
        const times = helpers.parseProcPidStat(await read(`/proc/${row.pid}/stat`));
        row.ticks = times ? times.ticks : null;
        row.start = times ? times.start : null;
      }));
    }
    // Seconds since boot: a monotonic clock for the time between two readings.
    const seconds = Number(String(uptime).trim().split(/\s+/)[0]);
    if (Number.isFinite(seconds) && seconds > 0) clock = { uptime: seconds, hz: Number(hz) > 0 ? Number(hz) : 100 };
  }
  return {
    at: Date.now(),
    os: platform === "linux" ? "linux" : "macos",
    clock,
    total: rows.length,
    processes: listed.map((row) => ({ ...row, protected: row.pid <= 1 || guarded.has(row.pid) })),
  };
}

// ---- Agent side ------------------------------------------------------------

const text = (value, max = 256) => typeof value === "string" ? value.replace(/[\x00-\x1f\x7f]/g, "").slice(0, max) : "";
const amount = (value) => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
const counter = (value) => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
const pidOf = (value) => Number.isInteger(value) && value >= 0 ? value : null;

// A probe's process table with every string control-free and every number
// finite; null when it is not a process table at all.
export function normalizeProcessTable(raw) {
  if (!raw || typeof raw !== "object" || !Array.isArray(raw.processes) || typeof raw.at !== "number" || !Number.isFinite(raw.at)) return null;
  const linux = raw.os === "linux";
  const clock = raw.clock && typeof raw.clock === "object" && counter(raw.clock.uptime) && counter(raw.clock.hz)
    ? { uptime: raw.clock.uptime, hz: raw.clock.hz } : null;
  const rows = raw.processes.slice(0, 10_000).flatMap((row) => {
    if (!row || typeof row !== "object" || pidOf(row.pid) === null) return [];
    return [{
      pid: row.pid, ppid: pidOf(row.ppid) ?? 0, user: text(row.user, 64), name: text(row.name),
      cpu: linux ? null : amount(row.cpu), memory: amount(row.memory), rss: amount(row.rss), elapsed: amount(row.elapsed),
      threads: typeof row.threads === "number" && Number.isInteger(row.threads) && row.threads > 0 ? row.threads : null,
      protected: row.protected === true || row.pid <= 1,
      ticks: linux ? counter(row.ticks) : null, start: linux ? counter(row.start) : null,
    }];
  });
  return { at: raw.at, linux, clock, total: Math.max(rows.length, Math.round(amount(raw.total))), rows };
}

// Readings closer together than this are too coarse for 10 ms ticks.
const MIN_CPU_INTERVAL = 0.5;
// A baseline older than this is too stale to average over.
const MAX_CPU_INTERVAL = 60;

// Sets each Linux row's current CPU from the previous reading of the same
// process (same PID and start time) and returns the baseline for the next
// call. 100 means one full core, like top and macOS ps. Without a usable
// previous reading a row's CPU is null. A poll that follows the last one too
// closely repeats that one's figures and keeps its baseline.
export function measureLinuxCpu(rows, clock, previous) {
  if (!clock) {
    for (const row of rows) row.cpu = null;
    return previous;
  }
  const elapsed = previous && previous.hz === clock.hz ? clock.uptime - previous.uptime : -1;
  if (elapsed >= 0 && elapsed < MIN_CPU_INTERVAL) {
    for (const row of rows) {
      const before = previous.samples.get(row.pid);
      row.cpu = before && before.start === row.start ? before.cpu : null;
    }
    return previous;
  }
  const usable = elapsed >= MIN_CPU_INTERVAL && elapsed <= MAX_CPU_INTERVAL;
  const samples = new Map();
  for (const row of rows) {
    let cpu = null;
    if (row.ticks !== null && row.start !== null) {
      const before = usable ? previous.samples.get(row.pid) : undefined;
      if (before && before.start === row.start && row.ticks >= before.ticks) {
        cpu = Math.round(((row.ticks - before.ticks) / (elapsed * clock.hz)) * 1000) / 10;
      }
      samples.set(row.pid, { start: row.start, ticks: row.ticks, cpu });
    }
    row.cpu = cpu;
  }
  return { uptime: clock.uptime, hz: clock.hz, samples };
}

// Busiest first; processes without a CPU figure yet go after every measured one.
export function compareProcesses(a, b) {
  return (b.cpu ?? -1) - (a.cpu ?? -1) || b.memory - a.memory || b.rss - a.rss || a.pid - b.pid;
}

// Probe options shared by both routes: another device's own agent is found
// by the port it listens on; locally this process is that agent already.
const probeOptions = (host, extra) => ({ ...extra, ...(host ? { agentPort: DEVICE_AGENT_PORT } : {}) });

export function createDeviceProcesses({ probe = runDeviceProbe } = {}) {
  const pending = new Map();
  // Linux CPU baselines per device; each holds only the processes of its last reading.
  const baselines = new Map();
  // One probe per device at a time; callers with different limits share it.
  const table = (host) => sharedRequest(pending, `list\n${host}`, async () => {
    const result = normalizeProcessTable(await probe(host, processProbe, probeOptions(host, { hideProbe: Boolean(host) }), PROCESS_HELPERS,
      { timeout: 10_000, maxBuffer: 16 * 1024 * 1024 }));
    if (!result) throw new DeviceHubError(503, "The device returned an invalid process list.");
    if (result.linux) {
      const baseline = measureLinuxCpu(result.rows, result.clock, baselines.get(host));
      baselines.delete(host);
      if (baseline) {
        if (baselines.size >= 64) baselines.delete(baselines.keys().next().value);
        baselines.set(host, baseline);
      }
    }
    result.rows.sort(compareProcesses);
    return result;
  });
  const list = async (host, limit) => {
    const { at, total, rows } = await table(host);
    // The tick readings stay in this agent; the route answers DeviceProcess rows.
    const processes = rows.slice(0, limit).map(({ pid, ppid, user, name, cpu, memory, rss, elapsed, threads, protected: guarded }) =>
      ({ pid, ppid, user, name, cpu, memory, rss, elapsed, threads, protected: guarded }));
    return { at, total, processes };
  };
  const signal = async ({ host, pid, name, signal: kind }) => {
    if (!Number.isInteger(pid) || pid <= 1) throw new DeviceHubError(400, "Enter a valid process ID.");
    if (typeof name !== "string" || !name || name.length > 256 || /[\x00-\x1f\x7f]/.test(name)) throw new DeviceHubError(400, "Invalid process name.");
    if (!PROCESS_SIGNALS.includes(kind)) throw new DeviceHubError(400, "Invalid signal.");
    if (!host && pid === process.pid) throw new DeviceHubError(403, "This process is protected and cannot be signalled.");
    const outcome = await probe(host, processProbe, probeOptions(host, { pid, name, signal: kind }), PROCESS_HELPERS, { timeout: 10_000, maxBuffer: 4 * 1024 * 1024 });
    if (!outcome || typeof outcome !== "object" || ![200, 400, 403, 409, 503].includes(outcome.status)) throw new DeviceHubError(503, "Could not signal the process.");
    if (outcome.status !== 200) throw new DeviceHubError(outcome.status, text(outcome.error) || "Could not signal the process.");
    return { pid, signal: kind };
  };
  return { list, signal };
}

const deviceProcesses = createDeviceProcesses();

// limit: 1..PROCESS_LIMIT_MAX, 200 when absent.
const PROCESS_LIMIT_MAX = 5000;
export function parseLimit(value) {
  if (value === null || value === "") return 200;
  if (!/^\d{1,4}$/.test(value) || Number(value) < 1 || Number(value) > PROCESS_LIMIT_MAX) throw new DeviceHubError(400, `limit must be between 1 and ${PROCESS_LIMIT_MAX}.`);
  return Number(value);
}

export async function deviceProcessesRouter(req, res, url, json) {
  if (url.pathname === "/device/processes" && req.method === "GET") {
    try {
      const host = hubHost(url.searchParams.get("host") ?? "");
      json(res, 200, await deviceProcesses.list(host, parseLimit(url.searchParams.get("limit"))));
    } catch (error) {
      hubFailure(json, res, error, "Processes are unavailable from this device.");
    }
    return true;
  }
  if (url.pathname === "/device/process/signal" && req.method === "POST") {
    const body = await readBody(req);
    try {
      if (!isJsonObject(body)) throw new DeviceHubError(400, "invalid request");
      json(res, 200, await deviceProcesses.signal({ host: hubHost(body.host), pid: body.pid, name: body.name, signal: body.signal }));
    } catch (error) {
      hubFailure(json, res, error, "Could not signal the process.");
    }
    return true;
  }
  return false;
}
