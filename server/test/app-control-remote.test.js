import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter, once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { createAppControl, createAppControlRouter } from "../lib/app-control.js";
import { createRemoteAppControl, createRemoteAppControlRouter } from "../lib/app-control-remote.js";

const TOKEN = "device-token-for-tests-only";

async function listen(handler) {
  const server = http.createServer(handler);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return server;
}

// "Another device": its own agent with an app-control broker behind a bearer
// token, and an SSH transport that runs the remote command in a local shell
// whose config directory holds that agent's token file. Killing the "ssh"
// child closes its stdin, as a closed SSH channel does on the device.
async function device(t, { pollMs = 2000 } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "pzza-remote-control-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  fs.mkdirSync(path.join(home, "pzzacode"), { recursive: true });
  fs.writeFileSync(path.join(home, "pzzacode", "agent-token"), TOKEN, { mode: 0o600 });
  const broker = createAppControl({ pollMs, commandMs: 4000 });
  const router = createAppControlRouter(broker);
  const agent = await listen(async (req, res) => {
    if (req.headers.authorization !== `Bearer ${TOKEN}`) { res.writeHead(401); res.end("{}"); return; }
    const url = new URL(req.url, "http://127.0.0.1");
    if (!await router(req, res, url)) { res.writeHead(404); res.end("{}"); }
  });
  t.after(() => { agent.closeAllConnections(); agent.close(); });
  const calls = [];
  const children = new Set();
  const transport = (command, args, options) => {
    const child = spawn("sh", ["-c", args.at(-1)], { ...options, env: { ...process.env, XDG_CONFIG_HOME: home } });
    const call = { command, args, input: "", killed: false, exited: once(child, "exit") };
    calls.push(call);
    children.add(child);
    child.on("exit", () => children.delete(child));
    const write = child.stdin.write.bind(child.stdin);
    child.stdin.write = (chunk, ...rest) => { call.input += chunk; return write(chunk, ...rest); };
    child.kill = () => { call.killed = true; child.stdin.end(); return true; };
    return child;
  };
  t.after(() => { for (const child of children) process.kill(child.pid, "SIGKILL"); });
  const relay = createRemoteAppControlRouter(createRemoteAppControl({ spawn: transport, agentPort: agent.address().port }));
  const app = await listen(async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    if (!await relay(req, res, url)) { res.writeHead(404); res.end("{}"); }
  });
  t.after(() => { app.closeAllConnections(); app.close(); });
  const base = `http://127.0.0.1:${app.address().port}/app/control/remote`;
  const call = async (route, init = {}) => {
    const response = await fetch(`${base}/${route}`, init);
    return { status: response.status, body: await response.json() };
  };
  const post = (route, body) => call(route, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  return { broker, calls, call, post, base };
}

test("a window registers, receives a command and reports it through another device's agent", { timeout: 20000 }, async t => {
  const { broker, calls, call, post } = await device(t);
  assert.deepEqual(await post("register?host=dev%40devbox", { clientId: "window-1", label: "Desktop app on another device, over SSH" }), { status: 200, body: { ok: true } });
  assert.deepEqual(broker.list(), [{ clientId: "window-1", label: "Desktop app on another device, over SSH", deviceHost: "dev@devbox" }]);

  const polling = call("poll?host=dev%40devbox&clientId=window-1");
  const answered = broker.command("window-1", "get_state");
  const { status, body } = await polling;
  assert.equal(status, 200);
  assert.equal(body.command.action, "get_state");
  assert.deepEqual(await post("result?host=dev%40devbox", { clientId: "window-1", id: body.command.id, result: { tiles: [] } }), { status: 200, body: { ok: true } });
  assert.deepEqual(await answered, { tiles: [] });

  // The device agent's own refusals come back as they are.
  const replay = await post("result?host=dev%40devbox", { clientId: "window-1", id: body.command.id, result: {} });
  assert.equal(replay.status, 409);
  assert.match(replay.body.error, /unowned/);

  assert.deepEqual(await call("client?host=dev%40devbox&clientId=window-1", { method: "DELETE" }), { status: 200, body: { ok: true } });
  assert.deepEqual(broker.list(), []);

  // SSH gets fixed options, the host after "--", and no request data or token
  // on its command line; requests travel as one JSON line on stdin.
  for (const { command, args, input } of calls) {
    assert.equal(command, "ssh");
    for (const option of ["BatchMode=yes", "StrictHostKeyChecking=yes", "ControlMaster=auto", "ForwardAgent=no", "PermitLocalCommand=no"]) assert.ok(args.includes(option), option);
    assert.deepEqual(args.slice(-3, -1), ["--", "dev@devbox"]);
    const line = args.join(" ");
    assert.ok(!line.includes("window-1") && !line.includes(TOKEN));
    assert.ok(input.endsWith("\n") && !input.includes(TOKEN));
    assert.equal(JSON.parse(input).port > 0, true);
  }
  assert.deepEqual(calls.map(({ input }) => JSON.parse(input).op), ["register", "poll", "result", "result", "unregister"]);
});

test("an abandoned long-poll stops on the device and cannot swallow a command", { timeout: 20000 }, async t => {
  const { broker, calls, call, post, base } = await device(t, { pollMs: 10000 });
  await post("register?host=devbox", { clientId: "window-1", label: "Window" });
  const controller = new AbortController();
  const abandoned = fetch(`${base}/poll?host=devbox&clientId=window-1`, { signal: controller.signal }).catch(error => error);
  await new Promise(resolve => setTimeout(resolve, 600));
  const abortedAt = Date.now();
  controller.abort();
  await abandoned;
  const poll = calls.find(({ input }) => JSON.parse(input).op === "poll");
  await poll.exited;
  assert.equal(poll.killed, true, "the ssh child is killed when the app stops waiting");
  // It ends when its stdin closes, not when the device's 10 s poll runs out.
  assert.ok(Date.now() - abortedAt < 3000, "the device-side call stops with the closed channel");
  // The device agent released the poll: a new one is accepted, and a command
  // queued now goes to it rather than to the abandoned request.
  const polling = call("poll?host=devbox&clientId=window-1");
  await new Promise(resolve => setTimeout(resolve, 600));
  const answered = broker.command("window-1", "get_state");
  const { body } = await polling;
  assert.equal(body.command.action, "get_state");
  await post("result?host=devbox", { clientId: "window-1", id: body.command.id, result: { ok: 1 } });
  assert.deepEqual(await answered, { ok: 1 });
  await call("client?host=devbox&clientId=window-1", { method: "DELETE" });
});

test("only another device's SSH target is accepted, and nothing runs for anything else", async () => {
  let spawned = 0;
  const relay = createRemoteAppControlRouter(createRemoteAppControl({ spawn: () => { spawned++; throw new Error("unexpected"); } }));
  const app = await listen(async (req, res) => { await relay(req, res, new URL(req.url, "http://127.0.0.1")); });
  try {
    const base = `http://127.0.0.1:${app.address().port}/app/control/remote`;
    for (const host of ["", "-oProxyCommand=touch%20x", "dev%20box", "a;b", "a%27b", "x".repeat(200)]) {
      const response = await fetch(`${base}/poll?host=${host}&clientId=window-1`);
      assert.equal(response.status, 400, host);
      assert.deepEqual(await response.json(), { error: "Invalid device host" });
    }
    const missing = await fetch(`${base}/poll?clientId=window-1`);
    assert.equal(missing.status, 400);
    const badClient = await fetch(`${base}/poll?host=devbox&clientId=${encodeURIComponent("bad id")}`);
    assert.equal(badClient.status, 400);
    const unknown = await fetch(`${base}/command?host=devbox`, { method: "POST", body: "{}" });
    assert.equal(unknown.status, 404);
    assert.equal(spawned, 0);
  } finally { app.closeAllConnections(); app.close(); }
});

// A scripted "ssh" child: answers with `stdout` and exits with `code`.
function scripted({ stdout = "", code = 0 }) {
  return () => {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.exitCode = null;
    child.signalCode = null;
    child.kill = () => true;
    setImmediate(() => {
      child.stdout.end(stdout);
      child.exitCode = code;
      child.emit("close", code);
    });
    return child;
  };
}

test("transport failures and foreign statuses become the relay's own answers", async () => {
  const cases = [
    [{ code: 255 }, 503, /Could not connect to the device over SSH/],
    [{ code: 127 }, 503, /Node\.js is required/],
    [{ code: 3 }, 503, /PzzaCode is not running on the device/],
    [{ stdout: "not json" }, 502, /invalid response/],
    // A 401 from the device's agent must not look like this agent's credential failing.
    [{ stdout: JSON.stringify({ status: 401, body: '{"error":"unauthorized"}' }) }, 502, /refused the request/],
    [{ stdout: JSON.stringify({ status: 503, body: '{"error":"App client is offline"}' }) }, 503, /App client is offline/],
  ];
  for (const [answer, status, message] of cases) {
    const remote = createRemoteAppControl({ spawn: scripted(answer) });
    const outcome = await remote.register("devbox", "window-1", "Window").then(value => value, error => ({ status: error.status, value: { error: error.message } }));
    assert.equal(outcome.status, status, JSON.stringify(answer));
    assert.match(outcome.value.error, message);
  }
});
