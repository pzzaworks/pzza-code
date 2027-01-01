// Devices hub processes: ps and /proc parsing, current Linux CPU from tick
// deltas, protection of the agent and its ancestors, and the signal safety
// contract (name re-check, EPERM/ESRCH).
import assert from "node:assert/strict";
import test from "node:test";
import {
  PROCESS_HELPERS, compareProcesses, createDeviceProcesses, measureLinuxCpu, normalizeProcessTable, parseLimit, parseProcPidStat, parsePs, processProbe,
} from "../lib/device-processes.js";
import { DeviceHubError } from "../lib/device-remote.js";

const LINUX_PS = `      1       0 root                               0.0 18136    16:48:49    1 systemd
    500       1 dev                                0.2  4096  1-02:03:04    7 node
    600     500 dev                                0.0  1024       00:05    1 bash
    700       1 dev                                1.0  8192       10:00    3 Web Content
    800       2 root                               0.0     0    16:48:49    1 kworker/0:1-events
    900       1 dev                                0,1  2048       01:00    2 agent
garbage line
`;
const MAC_PS = `    1     0 root               0.4  0.1  26416 01-13:45:27 /sbin/launchd
  432     1 _windowserver      7.6  0.8 427680 01-13:44:00 /System/Library/PrivateFrameworks/SkyLight.framework/Resources/WindowServer
 4242     1 dev                0.0  0.0   1024    00:10 /Applications/Foo Bar.app/Contents/MacOS/Foo Helper (Renderer)
 5000     1 dev                3.0  0.1   2048    02:00 2.1.339
`;
// A /proc/<pid>/stat line: utime is field 14, stime 15, starttime 22.
const stat = (pid, name, utime, stime, start) => `${pid} (${name}) S 1 ${pid} ${pid} 0 -1 4194560 100 0 0 0 ${utime} ${stime} 0 0 20 0 1 0 ${start} 1000000 100 18446744073709551615\n`;

test("ps rows parse on Linux and macOS without ever reading arguments", () => {
  const linux = parsePs(LINUX_PS, "linux");
  assert.equal(linux.length, 6);
  // Linux ps only knows lifetime averages, so its rows carry no CPU figure.
  assert.deepEqual(linux[1], { pid: 500, ppid: 1, user: "dev", name: "node", cpu: null, memory: 0.2, rss: 4096 * 1024, elapsed: 93784, threads: 7 });
  assert.equal(linux[3].name, "Web Content");
  assert.equal(linux[4].name, "kworker/0:1-events");
  assert.equal(linux[5].memory, 0.1);
  const mac = parsePs(MAC_PS, "darwin");
  assert.deepEqual(mac.map(({ name }) => name), ["launchd", "WindowServer", "Foo Helper (Renderer)", "2.1.339"]);
  assert.deepEqual(mac.map(({ cpu }) => cpu), [0.4, 7.6, 0, 3]);
  assert.equal(mac[0].elapsed, 135927);
  assert.equal(mac[0].threads, null);
  assert.ok(PROCESS_HELPERS.psColumns("linux").includes("nlwp") && !PROCESS_HELPERS.psColumns("linux").includes("cpu"));
  assert.ok(!/args|command|environ/.test(PROCESS_HELPERS.psColumns("linux") + PROCESS_HELPERS.psColumns("darwin")));
});

test("/proc/<pid>/stat gives cumulative ticks and the start time even for odd names", () => {
  assert.deepEqual(parseProcPidStat(stat(42, "evil) 9 9 (x", 150, 50, 777)), { ticks: 200, start: 777 });
  assert.deepEqual(parseProcPidStat(stat(43, "Web Content", 0, 0, 1)), { ticks: 0, start: 1 });
  assert.equal(parseProcPidStat(""), null);
  assert.equal(parseProcPidStat("42 (short) S 1 2"), null);
});

const linuxHelpers = (extra = {}) => ({
  ...PROCESS_HELPERS, platform: "linux", self: 600,
  run: async (command) => command === "ps" ? LINUX_PS : command === "ss" ? 'LISTEN 0 511 127.0.0.1:5190 0.0.0.0:* users:(("node",pid=900,fd=21))'
    : command === "getconf" ? "100\n" : "",
  read: async (file) => {
    if (file === "/proc/uptime") return "1000.50 7000.00\n";
    const pid = Number(file.match(/^\/proc\/(\d+)\/stat$/)?.[1]);
    // PID 800 exited between ps and the read.
    return pid && pid !== 800 ? stat(pid, "x", pid, 10, pid * 2) : "";
  },
  ...extra,
});

test("the Linux probe lists every process with tick readings and protects PID 1, the probe chain and the device agent", async () => {
  const list = await processProbe({ agentPort: 5190 }, linuxHelpers());
  assert.equal(list.os, "linux");
  assert.equal(list.total, 6);
  assert.deepEqual(list.clock, { uptime: 1000.5, hz: 100 });
  assert.deepEqual(list.processes.map(({ pid, protected: guarded }) => [pid, guarded]),
    [[1, true], [500, true], [600, true], [700, false], [800, false], [900, true]]);
  assert.deepEqual(list.processes.find(({ pid }) => pid === 700), { ...parsePs(LINUX_PS, "linux")[3], ticks: 710, start: 1400, protected: false });
  assert.equal(list.processes.find(({ pid }) => pid === 800).ticks, null);
  // Without an agent port only PID 1 and the probe's own chain are protected.
  const local = await processProbe({}, linuxHelpers());
  assert.equal(local.processes.find(({ pid }) => pid === 900).protected, false);
  // Remotely the probe and its shell are hidden: they exist only for this call.
  const remote = await processProbe({ agentPort: 5190, hideProbe: true }, linuxHelpers());
  assert.deepEqual(remote.processes.map(({ pid }) => pid), [1, 700, 800, 900]);
  assert.equal(remote.total, 4);
  const mac = await processProbe({}, { ...PROCESS_HELPERS, platform: "darwin", self: 5000, run: async (command) => command === "ps" ? MAC_PS : "" });
  assert.equal(mac.clock, null);
  assert.equal(mac.processes[1].cpu, 7.6);
});

const row = (pid, ticks, start, extra = {}) => ({ pid, ticks, start, cpu: null, memory: 0, rss: 0, ...extra });

test("Linux CPU is the tick delta over elapsed time, per core like top, and never guessed", () => {
  const first = [row(1, 1000, 5), row(2, 0, 9), row(3, null, null)];
  const baseline = measureLinuxCpu(first, { uptime: 100, hz: 100 }, undefined);
  assert.deepEqual(first.map(({ cpu }) => cpu), [null, null, null]);
  // Two seconds later: 100 ticks = half a core, 300 ticks = one and a half cores.
  const second = [row(1, 1100, 5), row(2, 300, 9), row(3, null, null), row(4, 50, 11)];
  const next = measureLinuxCpu(second, { uptime: 102, hz: 100 }, baseline);
  assert.deepEqual(second.map(({ cpu }) => cpu), [50, 150, null, null]);
  // A reused PID (another start time) starts over instead of borrowing the old process's ticks.
  const reused = [row(1, 1200, 77)];
  measureLinuxCpu(reused, { uptime: 104, hz: 100 }, next);
  assert.equal(reused[0].cpu, null);
  // A poll right after the last one repeats its figures and keeps its baseline.
  const soon = [row(1, 1101, 5), row(2, 301, 9)];
  assert.equal(measureLinuxCpu(soon, { uptime: 102.2, hz: 100 }, next), next);
  assert.deepEqual(soon.map(({ cpu }) => cpu), [50, 150]);
  // A stale baseline, a changed tick rate or no clock give null, not a guess.
  const stale = [row(1, 9000, 5)];
  measureLinuxCpu(stale, { uptime: 200, hz: 100 }, next);
  assert.equal(stale[0].cpu, null);
  const rate = [row(1, 1200, 5)];
  measureLinuxCpu(rate, { uptime: 104, hz: 250 }, next);
  assert.equal(rate[0].cpu, null);
  const unknown = [row(1, 1200, 5, { cpu: 3 })];
  assert.equal(measureLinuxCpu(unknown, null, next), next);
  assert.equal(unknown[0].cpu, null);
  // The baseline only keeps the processes of its own reading.
  assert.deepEqual([...next.samples.keys()], [1, 2, 4]);
});

test("lists sort measured processes first, cap per caller and share one probe per device", async () => {
  const tables = [
    { at: 1, os: "linux", clock: { uptime: 10, hz: 100 }, total: 3, processes: [
      { pid: 7, name: "busy", memory: 0.1, ticks: 100, start: 1 }, { pid: 8, name: "big", memory: 9, ticks: 0, start: 1 }, { pid: 9, name: "idle", memory: 1, ticks: 5, start: 1 }] },
    { at: 2, os: "linux", clock: { uptime: 11, hz: 100 }, total: 4, processes: [
      { pid: 7, name: "busy", memory: 0.1, ticks: 180, start: 1 }, { pid: 8, name: "big", memory: 9, ticks: 0, start: 1 },
      { pid: 9, name: "idle", memory: 1, ticks: 6, start: 1 }, { pid: 10, name: "new", memory: 50, ticks: 3, start: 1 }] },
  ];
  let probes = 0;
  const processes = createDeviceProcesses({ probe: async () => { probes++; return tables.shift(); } });
  // First reading: no CPU yet anywhere, so memory decides the order.
  const [first, capped] = await Promise.all([processes.list("dev@fixture", 200), processes.list("dev@fixture", 1)]);
  assert.equal(probes, 1);
  assert.deepEqual(first.processes.map(({ pid, cpu }) => [pid, cpu]), [[8, null], [9, null], [7, null]]);
  assert.deepEqual(capped.processes.map(({ pid }) => pid), [8]);
  const second = await processes.list("dev@fixture", 200);
  assert.deepEqual(second.processes.map(({ pid, cpu }) => [pid, cpu]), [[7, 80], [9, 1], [8, 0], [10, null]]);
  assert.equal(second.total, 4);
  assert.ok(second.processes.every((entry) => !("ticks" in entry) && !("start" in entry)));
  assert.deepEqual(Object.keys(second.processes[0]).sort(), ["cpu", "elapsed", "memory", "name", "pid", "ppid", "protected", "rss", "threads", "user"]);
  assert.equal(compareProcesses({ cpu: null, memory: 99, rss: 0, pid: 1 }, { cpu: 0, memory: 0, rss: 0, pid: 2 }) > 0, true);
});

test("signals re-check the name right before killing and map kernel errors", async () => {
  const kills = [];
  const helpers = linuxHelpers({ kill: (pid, signal) => kills.push([pid, signal]) });
  assert.deepEqual(await processProbe({ pid: 700, name: "Web Content", signal: "TERM" }, helpers), { status: 200, result: { pid: 700, signal: "TERM" } });
  assert.deepEqual(kills, [[700, "SIGTERM"]]);
  // A PID now held by another program is never signalled.
  assert.deepEqual(await processProbe({ pid: 700, name: "firefox", signal: "KILL" }, helpers), { status: 409, error: "The process changed; refresh and try again." });
  assert.deepEqual(await processProbe({ pid: 4321, name: "gone", signal: "TERM" }, helpers), { status: 409, error: "The process already exited." });
  // PID 1, the probe's own chain and the device's agent are refused.
  assert.equal((await processProbe({ pid: 1, name: "systemd", signal: "TERM" }, helpers)).status, 400);
  assert.equal((await processProbe({ pid: 500, name: "node", signal: "TERM" }, helpers)).status, 403);
  assert.equal((await processProbe({ pid: 900, name: "agent", signal: "TERM", agentPort: 5190 }, helpers)).status, 403);
  assert.equal((await processProbe({ pid: 700, name: "Web Content", signal: "QUIT" }, helpers)).status, 400);
  assert.equal(kills.length, 1);
  const failing = (code) => linuxHelpers({ kill: () => { throw Object.assign(new Error(code), { code }); } });
  assert.deepEqual(await processProbe({ pid: 700, name: "Web Content", signal: "STOP" }, failing("EPERM")),
    { status: 403, error: "Not permitted to signal this process (owned by another user)." });
  assert.deepEqual(await processProbe({ pid: 700, name: "Web Content", signal: "CONT" }, failing("ESRCH")), { status: 409, error: "The process already exited." });
});

test("the agent validates signal requests and turns probe outcomes into HTTP errors", async () => {
  const calls = [];
  const outcomes = [{ status: 409, error: "The process changed; refresh and try again." }, { status: 200, result: { pid: 7, signal: "HUP" } }, { status: 999 }];
  const processes = createDeviceProcesses({ probe: async (host, probe, options) => { calls.push([host, options]); return outcomes.shift(); } });
  const rejectsWith = (request, status) => assert.rejects(processes.signal(request), (error) => error instanceof DeviceHubError && error.status === status);
  await rejectsWith({ host: "", pid: 1, name: "x", signal: "TERM" }, 400);
  await rejectsWith({ host: "", pid: 1.5, name: "x", signal: "TERM" }, 400);
  await rejectsWith({ host: "", pid: 7, name: "", signal: "TERM" }, 400);
  await rejectsWith({ host: "", pid: 7, name: "a\nb", signal: "TERM" }, 400);
  await rejectsWith({ host: "", pid: 7, name: "x", signal: "SIGTERM" }, 400);
  await rejectsWith({ host: "", pid: process.pid, name: "node", signal: "TERM" }, 403);
  assert.equal(calls.length, 0);
  await rejectsWith({ host: "dev@fixture", pid: 7, name: "x", signal: "TERM" }, 409);
  assert.deepEqual(calls[0], ["dev@fixture", { pid: 7, name: "x", signal: "TERM", agentPort: 5190 }]);
  assert.deepEqual(await processes.signal({ host: "", pid: 7, name: "x", signal: "HUP" }), { pid: 7, signal: "HUP" });
  assert.deepEqual(calls[1][1], { pid: 7, name: "x", signal: "HUP" });
  await rejectsWith({ host: "", pid: 7, name: "x", signal: "HUP" }, 503);
});

test("list limits are validated and probe output is sanitized", () => {
  assert.equal(parseLimit(null), 200);
  assert.equal(parseLimit("5000"), 5000);
  for (const value of ["0", "5001", "-1", "1e2", "abc", "12.5"]) assert.throws(() => parseLimit(value), { status: 400 });
  const table = normalizeProcessTable({ at: 5, os: "macos", total: 1, clock: { uptime: -1 }, processes: [{ pid: 3, ppid: -1, user: "a\x1bb", name: "x\ny", cpu: NaN, threads: 2.5, ticks: 4 }, { pid: "4" }, null] });
  assert.deepEqual(table, { at: 5, linux: false, clock: null, total: 1, rows: [
    { pid: 3, ppid: 0, user: "ab", name: "xy", cpu: 0, memory: 0, rss: 0, elapsed: 0, threads: null, protected: false, ticks: null, start: null }] });
  // Linux rows never keep a CPU figure from the device; only tick deltas set one.
  assert.equal(normalizeProcessTable({ at: 1, os: "linux", processes: [{ pid: 3, cpu: 99, ticks: Infinity, start: 2 }] }).rows[0].cpu, null);
  assert.equal(normalizeProcessTable({ processes: [] }), null);
});

test("the serialized process probe is self-contained", async () => {
  const probe = (0, eval)(`(${processProbe.toString()})`);
  const helpers = Object.fromEntries(Object.entries(PROCESS_HELPERS).map(([name, helper]) => [name, (0, eval)(`(${helper.toString()})`)]));
  const result = await probe({}, { ...linuxHelpers(), ...helpers });
  assert.equal(result.processes.find(({ pid }) => pid === 700).ticks, 710);
});
