// The Devices hub routes on the real agent process, on this device. It runs
// with a private HOME and a tmux socket no server listens on, like
// agent-routes.test.js; the only process it signals is one it started.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const entry = fileURLToPath(new URL("../index.js", import.meta.url));
const supported = ["linux", "darwin"].includes(os.platform());

async function freePort() {
  const listener = net.createServer();
  listener.listen(0, "127.0.0.1");
  await once(listener, "listening");
  const { port } = listener.address();
  await new Promise((resolve) => listener.close(resolve));
  return port;
}

async function startAgent(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "pzza-hub-routes-"));
  const port = await freePort();
  const token = randomBytes(24).toString("hex");
  const agent = spawn(process.execPath, [entry], {
    env: { ...process.env, PORT: String(port), HOME: root, XDG_CONFIG_HOME: root, PZZA_SERVER_HOST: "",
      PZZA_TMUX_SOCKET: path.join(root, "no-server"), PZZA_AGENT_TOKEN: token, PZZA_MANAGED_AGENT: "0" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(async () => {
    if (agent.exitCode === null && agent.signalCode === null) {
      agent.kill("SIGTERM");
      await once(agent, "exit");
    }
    await rm(root, { recursive: true, force: true });
  });
  await once(agent.stdout, "data");
  const request = async (pathname, body) => {
    const response = await fetch(`http://127.0.0.1:${port}${pathname}`, body === undefined
      ? { headers: { Authorization: `Bearer ${token}` } }
      : { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  };
  return { agent, port, request };
}

test("stats give real CPU percentages from the first answer on", { skip: !supported, timeout: 30_000 }, async (t) => {
  const { request } = await startAgent(t);
  const first = await request("/device/stats?host=");
  assert.equal(first.status, 200, JSON.stringify(first.body));
  // The cold poll measures against its own baseline sample.
  assert.ok(first.body.interval > 0.2 && first.body.interval < 10);
  assert.equal(typeof first.body.cpu.total, "number");
  assert.ok(first.body.cpu.cores.every((core) => typeof core === "number"));
  assert.equal(first.body.hostname, os.hostname());
  assert.equal(first.body.cpu.cores.length, os.cpus().length);
  assert.ok(first.body.memory.total > 0 && first.body.memory.used > 0);
  assert.ok(first.body.disks.some((disk) => disk.mount === "/"));
  await new Promise((resolve) => setTimeout(resolve, 300));
  const second = await request("/device/stats");
  assert.equal(second.status, 200);
  assert.equal(typeof second.body.cpu.total, "number");
  assert.ok(second.body.cpu.total >= 0 && second.body.cpu.total <= 100);
  assert.ok(second.body.interval > 0.2 && second.body.interval < 10);
  assert.ok(second.body.cpu.cores.every((core) => typeof core === "number"));
});

test("processes include this test and protect the agent; signals check names", { skip: !supported, timeout: 30_000 }, async (t) => {
  const { agent, request } = await startAgent(t);
  // Keep this process busy for a moment so it ranks by CPU on any OS.
  const until = Date.now() + 300;
  while (Date.now() < until) { /* spin */ }
  const list = await request("/device/processes?host=&limit=5000");
  assert.equal(list.status, 200, JSON.stringify(list.body));
  assert.ok(list.body.total >= list.body.processes.length);
  const self = list.body.processes.find((row) => row.pid === process.pid);
  assert.ok(self, "this test's own process is listed");
  // This test started the agent, so like the app in production it is one of
  // the agent's ancestors and protected, as is the agent itself.
  assert.equal(self.protected, true);
  const agentRow = list.body.processes.find((row) => row.pid === agent.pid);
  if (agentRow) assert.equal(agentRow.protected, true);
  for (const row of list.body.processes) assert.ok(!("args" in row) && !("command" in row));
  const parent = await request("/device/process/signal", { host: "", pid: process.pid, name: self.name, signal: "TERM" });
  assert.equal(parent.status, 403);
  const own = await request("/device/process/signal", { host: "", pid: agent.pid, name: "node", signal: "TERM" });
  assert.equal(own.status, 403);
  assert.equal(agent.exitCode, null);

  // A process this test started: a name that no longer matches is refused
  // without signalling anything, the right name signals it for real.
  const child = spawn("sleep", ["30"], { stdio: "ignore" });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); });
  const exited = once(child, "exit");
  const changed = await request("/device/process/signal", { host: "", pid: child.pid, name: "sleepy", signal: "TERM" });
  assert.deepEqual(changed, { status: 409, body: { error: "The process changed; refresh and try again." } });
  assert.equal(child.exitCode, null);
  const done =await request("/device/process/signal", { host: "", pid: child.pid, name: "sleep", signal: "TERM" });
  assert.deepEqual(done, { status: 200, body: { pid: child.pid, signal: "TERM" } });
  const [, signal] = await exited;
  assert.equal(signal, "SIGTERM");
  const gone = await request("/device/process/signal", { host: "", pid: child.pid, name: "sleep", signal: "TERM" });
  assert.equal(gone.status, 409);
});

test("invalid hosts and parameters are refused with 400 on every hub route", { timeout: 30_000 }, async (t) => {
  const { request } = await startAgent(t);
  const bad = "-oProxyCommand=x";
  for (const route of ["/device/stats", "/device/processes", "/device/docker", `/device/docker/logs?id=${"a".repeat(12)}&x=`]) {
    const separator = route.includes("?") ? "&" : "?";
    const response = await request(`${route}${separator}host=${encodeURIComponent(bad)}`);
    assert.equal(response.status, 400, `${route}: ${JSON.stringify(response.body)}`);
  }
  for (const query of ["limit=0", "limit=5001", "limit=abc"]) assert.equal((await request(`/device/processes?${query}`)).status, 400, query);
  for (const query of ["id=web", `id=${"a".repeat(12)}&lines=0`, `id=${"a".repeat(12)}&lines=2001`]) assert.equal((await request(`/device/docker/logs?${query}`)).status, 400, query);
  const posts = [
    ["/device/process/signal", { host: bad, pid: 4242, name: "x", signal: "TERM" }],
    ["/device/process/signal", { host: "", pid: 1, name: "x", signal: "TERM" }],
    ["/device/process/signal", { host: "", pid: 4242, name: "x", signal: "SEGV" }],
    ["/device/process/signal", null],
    ["/device/docker/container", { host: bad, id: "a".repeat(12), action: "stop" }],
    ["/device/docker/container", { host: "", id: "a".repeat(12), action: "exec" }],
    ["/device/docker/container", { host: "", id: "a; reboot", action: "stop" }],
    ["/device/docker/container", []],
    // Reconnect only ever targets another device's shared connection.
    ["/device/reconnect", { host: "" }],
    ["/device/reconnect", {}],
    ["/device/reconnect", { host: bad }],
    ["/device/reconnect", { host: "a b" }],
    ["/device/reconnect", null],
  ];
  for (const [route, body] of posts) assert.equal((await request(route, body)).status, 400, `${route} ${JSON.stringify(body)}`);
});

test("the Docker overview always answers with an availability state", { skip: !supported, timeout: 30_000 }, async (t) => {
  const { request } = await startAgent(t);
  const response = await request("/device/docker?host=");
  assert.equal(response.status, 200, JSON.stringify(response.body));
  assert.ok(["ready", "missing", "permission", "stopped"].includes(response.body.availability.state));
  for (const key of ["containers", "images", "volumes", "networks"]) assert.ok(Array.isArray(response.body[key]));
});
