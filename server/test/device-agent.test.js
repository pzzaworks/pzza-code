import test from "node:test";
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { syncBuiltinESMExports } from "node:module";
import { createRemoteSpend, createRemoteUsage, deviceAgentRequest } from "../lib/device-agent.js";

test("remote usage shares requests and immediately serves warm samples", async () => {
  let clock = 1;
  let calls = 0;
  let release;
  const usage = createRemoteUsage({ now: () => clock, request: async () => {
    calls++;
    if (calls === 2) await new Promise(resolve => { release = resolve; });
    return [{ provider: "claude", usage: { five_hour: { utilization: calls } } }];
  } });
  await Promise.all([usage("host"), usage("host")]);
  assert.equal(calls, 1);
  clock += 300001;
  assert.equal((await usage("host"))[0].usage.five_hour.utilization, 1);
  assert.equal(calls, 2);
  release();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal((await usage("host"))[0].usage.five_hour.utilization, 2);
});

test("unavailable devices are cooled down and host or endpoint injection is rejected", async () => {
  let calls = 0;
  const usage = createRemoteUsage({ request: async () => { calls++; throw new Error("offline"); } });
  await assert.rejects(usage("host"), /offline/);
  await assert.rejects(usage("host"), /offline/);
  assert.equal(calls, 1);
  await assert.rejects(deviceAgentRequest("-x", "/usage"), /Invalid/);
  await assert.rejects(deviceAgentRequest("host", "/file/read?path=private"), /Invalid/);
  await assert.rejects(deviceAgentRequest("host", "/spend?host=other"), /Invalid/);
});

test("many requests to one device take turns, and one that fails gives its place on", async t => {
  const open = [];
  const transport = t.mock.method(childProcess, "execFile", (_command, args, _options, callback) => {
    open.push({ host: args.at(-2), callback });
    return { stdin: { on() {}, end() {} } };
  });
  syncBuiltinESMExports();
  const settle = () => new Promise(resolve => setImmediate(resolve));
  try {
    const asked = Array.from({ length: 10 }, () => deviceAgentRequest("busy-device", "/usage").then(() => "ok", () => "failed"));
    const other = deviceAgentRequest("other-device", "/usage");
    await settle();
    assert.deepEqual(open.map(item => item.host), [...Array(4).fill("busy-device"), "other-device"]);
    open.pop().callback(null, "[]");
    assert.deepEqual(await other, []);
    let done = 0;
    while (open.length) {
      assert.ok(open.length <= 4);
      open.shift().callback(done++ === 0 ? new Error("refused") : null, "[]");
      await settle();
    }
    assert.deepEqual(await Promise.all(asked), ["failed", ...Array(9).fill("ok")]);
  } finally {
    transport.mock.restore();
    syncBuiltinESMExports();
  }
});

test("a long order reaches the other device's agent letter for letter", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pzza-device-agent-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, "pzzacode"));
  fs.writeFileSync(path.join(root, "pzzacode", "agent-token"), "local-test", { mode: 0o600 });
  // Stands in for the agent there and says what it was sent.
  const agent = path.join(root, "agent.mjs");
  fs.writeFileSync(agent, "globalThis.fetch = async (_url, { body }) => ({ ok: true, text: async () => body });");
  const { spawn } = childProcess;
  const transport = t.mock.method(childProcess, "execFile", (_command, args, _options, callback) => {
    const child = spawn("sh", ["-c", args.at(-1)], { env: { ...process.env, XDG_CONFIG_HOME: root, NODE_OPTIONS: `--import=${agent}` } });
    const out = [];
    child.stdout.on("data", chunk => out.push(chunk));
    child.on("close", code => callback(code ? new Error("failed") : null, Buffer.concat(out).toString("utf8")));
    const end = async (input) => {
      const bytes = Buffer.from(input), at = bytes.indexOf(Buffer.from("🍕")) + 2;
      child.stdin.write(bytes.subarray(0, at));
      await new Promise(resolve => setTimeout(resolve, 300));
      child.stdin.end(bytes.subarray(at));
    };
    return { stdin: { on() {}, end: input => void end(input) } };
  });
  syncBuiltinESMExports();
  try { assert.deepEqual(await deviceAgentRequest("far-device", "/bots/ask", { method: "POST", body: { prompt: "Günaydın 🍕" } }), { prompt: "Günaydın 🍕" }); }
  finally { transport.mock.restore(); syncBuiltinESMExports(); }
});

test("account summaries use trusted SSH and cannot dispatch device actions", async t => {
  const requests = [];
  const transport = t.mock.method(childProcess, "execFile", (command, args, _options, callback) => {
    assert.equal(command, "ssh");
    for (const option of ["BatchMode=yes", "StrictHostKeyChecking=yes", "ForwardAgent=no", "PermitLocalCommand=no"]) assert.ok(args.includes(option));
    assert.equal(args.at(-2), "trusted-device");
    return { stdin: { on() {}, end(input) { requests.push(JSON.parse(input)); callback(null, "[]"); } } };
  });
  syncBuiltinESMExports();
  try {
    for (const endpoint of ["/usage", "/usage?fresh=1", "/spend", "/spend?fresh=1"]) {
      assert.deepEqual(await deviceAgentRequest("trusted-device", endpoint), []);
      assert.deepEqual(requests.at(-1), { endpoint, limit: 2 * 1024 * 1024 });
    }
    for (const endpoint of ["/bridge/state", "/bridge/pair-grant", "/bridge/approval-status", "/bridge/approval-cancel", "/bridge/local-decision", "/bridge/dispatch", "/usage?host=other", "/spend/../file/read"]) {
      await assert.rejects(deviceAgentRequest("trusted-device", endpoint), /Invalid device agent request/);
    }
    assert.equal(requests.length, 4);
  } finally {
    transport.mock.restore();
    syncBuiltinESMExports();
  }
});

test("remote spend caches each device, deduplicates requests, and forwards explicit refresh", async () => {
  const calls = [];
  const spend = createRemoteSpend({ request: async (host, endpoint) => {
    calls.push([host, endpoint]);
    return [{ provider: "claude", label: "Default", today: { tokens: calls.length } }];
  } });
  const [first, shared] = await Promise.all([spend("first"), spend("first")]);
  assert.deepEqual(first, shared);
  assert.equal((await spend("second"))[0].today.tokens, 2);
  assert.equal((await spend("first"))[0].today.tokens, 1);
  assert.equal((await spend("first", true))[0].today.tokens, 3);
  assert.deepEqual(calls, [["first", "/spend"], ["second", "/spend"], ["first", "/spend?fresh=1"]]);
});

test("remote spend preserves warm totals during refresh failures and cools down unavailable devices", async () => {
  let clock = 1;
  let calls = 0;
  const spend = createRemoteSpend({ now: () => clock, request: async () => {
    calls++;
    if (calls > 1) throw new Error("Offline");
    return [{ provider: "claude", label: "Default", today: { tokens: 200 } }];
  } });
  const first = await spend("warm");
  assert.deepEqual(await spend("warm", true), first);
  assert.deepEqual(await spend("warm"), first);
  assert.equal(calls, 2);
  await assert.rejects(spend("offline"), /Offline/);
  await assert.rejects(spend("offline"), /Offline/);
  assert.equal(calls, 3);
  clock += 30001;
  await assert.rejects(spend("offline"), /Offline/);
  assert.equal(calls, 4);
});

test("remote spend rejects invalid hosts and non-account responses", async () => {
  let calls = 0;
  const spend = createRemoteSpend({ request: async () => { calls++; return {}; } });
  await assert.rejects(spend("-x"), /Invalid device host/);
  assert.equal(calls, 0);
  await assert.rejects(spend("host"), /Invalid device account response/);
});

test("shared remote caching still marks quota samples stale after a failed refresh", async () => {
  let calls = 0;
  const usage = createRemoteUsage({ request: async () => {
    if (calls++) throw new Error("Offline");
    return [{ provider: "claude", usage: { five_hour: { utilization: 25 } } }];
  } });
  await usage("host");
  const [account] = await usage("host", true);
  assert.equal(account.usage.stale, true);
  assert.equal(account.usage.five_hour.utilization, 25);
});

test("agent session lists are asked only in their canonical form and never forward a host", async t => {
  const requests = [];
  const transport = t.mock.method(childProcess, "execFile", (command, args, _options, callback) => {
    assert.equal(command, "ssh");
    assert.equal(args.at(-2), "trusted-device");
    return { stdin: { on() {}, end(input) { requests.push(JSON.parse(input)); callback(null, JSON.stringify({ sessions: [], total: 0, agents: {}, partial: false })); } } };
  });
  syncBuiltinESMExports();
  try {
    for (const endpoint of ["/agent-sessions", "/agent-sessions?agent=claude&cwd=%2Fsrv%2Fapp&under=1&since=5&q=fix+it&limit=20&offset=40&fresh=1"]) {
      assert.deepEqual(await deviceAgentRequest("trusted-device", endpoint), { sessions: [], total: 0, agents: {}, partial: false });
      assert.deepEqual(requests.at(-1), { endpoint, limit: 2 * 1024 * 1024 });
    }
    for (const endpoint of ["/agent-sessions?host=other", "/agent-sessions?agent=claude&host=other", "/agent-sessions?limit=20&agent=claude", "/agent-sessions?agent=vim",
      "/agent-sessions?cwd=relative", "/agent-sessions?q=a%0Ab", "/agent-sessions/../file/read", "/agent-sessions?token=x", "/agent-sessions?limit=999"]) {
      await assert.rejects(deviceAgentRequest("trusted-device", endpoint), /Invalid device agent request/, endpoint);
    }
    await assert.rejects(deviceAgentRequest("-oProxyCommand=x", "/agent-sessions"), /Invalid device agent request/);
    assert.equal(requests.length, 2);
  } finally {
    transport.mock.restore();
    syncBuiltinESMExports();
  }
});

test("a session's agents are read in their canonical form and only compact may be posted, over the shared connection", async t => {
  const requests = [];
  const transport = t.mock.method(childProcess, "execFile", (command, args, _options, callback) => {
    assert.equal(command, "ssh");
    assert.equal(args.at(-2), "trusted-device");
    for (const option of ["ControlMaster=auto", "ControlPersist=120", "ForwardAgent=no", "StrictHostKeyChecking=yes"]) assert.ok(args.includes(option), option);
    // The hardened options come first, so ssh keeps them over the shared defaults.
    assert.ok(args.indexOf("ConnectTimeout=3") < args.indexOf("ConnectTimeout=5"));
    return { stdin: { on() {}, end(input) { requests.push(JSON.parse(input)); callback(null, JSON.stringify({ ok: true })); } } };
  });
  syncBuiltinESMExports();
  try {
    for (const endpoint of ["/session/agents/cost?session=work", "/session/agents/cost?session=work&window=2", "/session/agents/cost?session=work&window=2&fresh=1"]) {
      assert.deepEqual(await deviceAgentRequest("trusted-device", endpoint), { ok: true });
      assert.deepEqual(requests.at(-1), { endpoint, limit: 2 * 1024 * 1024 });
    }
    const body = { session: "work", window: 1, pane: "%7" };
    await deviceAgentRequest("trusted-device", "/session/agents/compact", { method: "POST", body });
    assert.deepEqual(requests.at(-1), { endpoint: "/session/agents/compact", method: "POST", body, limit: 2 * 1024 * 1024 });
    for (const endpoint of ["/session/agents/cost", "/session/agents/cost?session=work&host=other", "/session/agents/cost?window=2&session=work",
      "/session/agents/cost?session=work&fresh=0", "/session/agents/cost?session=a%0Ab", "/session/agents/cost?session=work&token=x", "/session/agents/compact"]) {
      await assert.rejects(deviceAgentRequest("trusted-device", endpoint), /Invalid device agent request/, endpoint);
    }
    for (const [endpoint, value] of [
      ["/session/agents/compact", { ...body, host: "other" }], ["/session/agents/compact", { session: "work", pane: "%7; kill-server" }],
      ["/session/agents/compact", { pane: "%7", session: "work" }], ["/session/agents/compact", { ...body, text: "rm -rf /" }],
      ["/usage", undefined], ["/session/agents/cost?session=work", body],
    ]) {
      await assert.rejects(deviceAgentRequest("trusted-device", endpoint, { method: "POST", body: value }), /Invalid device agent request/, JSON.stringify(value));
    }
    await assert.rejects(deviceAgentRequest("trusted-device", "/session/agents/cost?session=work", { body }), /Invalid device agent request/);
    assert.equal(requests.length, 4);
  } finally {
    transport.mock.restore();
    syncBuiltinESMExports();
  }
});

test("a device's refusal reaches the caller with its status and reason", async t => {
  const transport = t.mock.method(childProcess, "execFile", (_command, _args, _options, callback) => ({
    stdin: { on() {}, end() { callback(null, JSON.stringify({ deviceAgentError: 409, detail: "Claude Code is working. Compact once it is idle." })); } },
  }));
  syncBuiltinESMExports();
  try {
    await assert.rejects(deviceAgentRequest("trusted-device", "/session/agents/compact", { method: "POST", body: { session: "work", pane: "%7" } }),
      (error) => error.status === 409 && error.detail === "Claude Code is working. Compact once it is idle.");
  } finally {
    transport.mock.restore();
    syncBuiltinESMExports();
  }
});

test("a queued or cancelled compact reaches the device only in its canonical form", async t => {
  const requests = [];
  const transport = t.mock.method(childProcess, "execFile", (_command, _args, _options, callback) => ({
    stdin: { on() {}, end(input) { requests.push(JSON.parse(input)); callback(null, JSON.stringify({ sent: false, queued: true })); } },
  }));
  syncBuiltinESMExports();
  try {
    for (const body of [{ session: "work", pane: "%7", queue: true }, { session: "work", window: 2, pane: "%7", cancel: true }]) {
      await deviceAgentRequest("trusted-device", "/session/agents/compact", { method: "POST", body });
      assert.deepEqual(requests.at(-1).body, body);
    }
    for (const body of [{ session: "work", pane: "%7", queue: false }, { session: "work", pane: "%7", queue: true, cancel: true }, { session: "work", pane: "%7", cancel: true, queue: undefined, extra: 1 }]) {
      await assert.rejects(deviceAgentRequest("trusted-device", "/session/agents/compact", { method: "POST", body }), /Invalid device agent request/, JSON.stringify(body));
    }
    assert.equal(requests.length, 2);
  } finally {
    transport.mock.restore();
    syncBuiltinESMExports();
  }
});
