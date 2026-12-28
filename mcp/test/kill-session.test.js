import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { TOOLS } from "../lib/tools.js";
import { validateAppCommand } from "../../server/lib/app-control-schema.js";
import { createAppControl, createAppControlRouter } from "../../server/lib/app-control.js";

// kill_session ends a session only after the user confirms it in an app
// window: it never calls the device agent's /kill directly.
async function harness(t) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "pzza-kill-session-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const broker = createAppControl({ pollMs: 200, commandMs: 2000 });
  const router = createAppControlRouter(broker);
  const direct = [];
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    if (await router(req, res, url)) return;
    direct.push(url.pathname);
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const client = new Client({ name: "pzza-kill-session-test", version: "1.0.0" });
  t.after(() => client.close());
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL("../server.js", import.meta.url))],
    cwd: directory,
    env: { HOME: directory, XDG_CONFIG_HOME: directory, PZZA_SERVER_URL: `http://127.0.0.1:${server.address().port}` },
    stderr: "pipe",
  }), { timeout: 5000 });
  return { broker, client, direct };
}

const errorOf = outcome => JSON.parse(outcome.content[0].text).error.message;

test("kill_session is advertised as destructive and asks for the app's confirmation", () => {
  const tool = TOOLS.find(item => item.name === "kill_session");
  assert.equal(tool.annotations.destructiveHint, true);
  assert.equal(tool.annotations.readOnlyHint, false);
  assert.match(tool.description, /must confirm it in the PzzaCode app/);
  assert.deepEqual(validateAppCommand("terminate_session", { session: "api", window: 1, host: "devbox" }), { session: "api", window: 1, host: "devbox" });
  for (const args of [{}, { session: "" }, { session: "bad\nname" }, { session: "api", window: -1 }, { session: "api", host: "-oProxyCommand=x" }, { session: "api", extra: true }]) {
    assert.throws(() => validateAppCommand("terminate_session", args), undefined, JSON.stringify(args));
  }
});

test("without an app window to confirm in, kill_session kills nothing", { timeout: 15000 }, async t => {
  const { client, direct } = await harness(t);
  const outcome = await client.callTool({ name: "kill_session", arguments: { name: "api" } });
  assert.equal(outcome.isError, true);
  assert.match(errorOf(outcome), /needs the user's confirmation in the PzzaCode app/);
  assert.deepEqual(direct, [], "the device agent was never asked to kill");
});

test("kill_session goes to the app as terminate_session and reports the user's answer", { timeout: 15000 }, async t => {
  const { broker, client, direct } = await harness(t);
  broker.register("only-window", "Disposable window");
  t.after(() => broker.remove("only-window"));

  // Confirmed in the app: the app ends the session and reports it.
  let waiting = broker.poll("only-window");
  let pending = client.callTool({ name: "kill_session", arguments: { name: "api", window: 2, host: "devbox" } });
  let { command } = await waiting;
  assert.equal(command.action, "terminate_session");
  assert.deepEqual(command.args, { session: "api", window: 2, host: "devbox" });
  broker.result("only-window", command.id, { terminated: true, closedTiles: [] });
  let outcome = await pending;
  assert.ok(!outcome.isError);
  assert.deepEqual(JSON.parse(outcome.content[0].text), { terminated: true, closedTiles: [] });

  // Declined in the app: the call fails and nothing is killed.
  waiting = broker.poll("only-window");
  pending = client.callTool({ name: "kill_session", arguments: { name: "api" } });
  ({ command } = await waiting);
  assert.deepEqual(command.args, { session: "api" });
  broker.result("only-window", command.id, undefined, "The action was cancelled in the app.");
  outcome = await pending;
  assert.equal(outcome.isError, true);
  assert.match(errorOf(outcome), /cancelled in the app/);
  assert.deepEqual(direct, [], "the device agent was never asked to kill directly");
});

test("with several app windows open, kill_session needs the window to ask in", { timeout: 15000 }, async t => {
  const { broker, client, direct } = await harness(t);
  broker.register("first-window", "Disposable first window");
  broker.register("second-window", "Disposable second window");
  t.after(() => { broker.remove("first-window"); broker.remove("second-window"); });
  const ambiguous = await client.callTool({ name: "kill_session", arguments: { name: "api" } });
  assert.equal(ambiguous.isError, true);
  assert.match(errorOf(ambiguous), /Pass clientId from app_list_clients/);
  const waiting = broker.poll("second-window");
  const pending = client.callTool({ name: "kill_session", arguments: { name: "api", clientId: "second-window" } });
  const { command } = await waiting;
  assert.equal(command.action, "terminate_session");
  broker.result("second-window", command.id, { terminated: true, closedTiles: ["api"] });
  assert.ok(!(await pending).isError);
  assert.deepEqual(direct, []);
});

test("an app command goes to the only window open, and asks which one when there are several", { timeout: 15000 }, async t => {
  const { broker, client } = await harness(t);
  const none = await client.callTool({ name: "app_focus_tile", arguments: { tileId: "api" } });
  assert.match(errorOf(none), /Allow app window control/);
  broker.register("only-window", "Disposable window");
  t.after(() => { broker.remove("only-window"); broker.remove("other-window"); });
  const waiting = broker.poll("only-window");
  const pending = client.callTool({ name: "app_focus_tile", arguments: { tileId: "api" } });
  const { command } = await waiting;
  assert.equal(command.action, "focus_tile");
  assert.deepEqual(command.args, { tileId: "api" });
  broker.result("only-window", command.id, { focused: true });
  assert.ok(!(await pending).isError);
  broker.register("other-window", "Another disposable window");
  const several = await client.callTool({ name: "app_focus_tile", arguments: { tileId: "api" } });
  assert.match(errorOf(several), /Pass clientId from app_list_clients/);
});

test("an agent is told what PzzaCode is for before it looks at any tool", { timeout: 15000 }, async t => {
  const { client } = await harness(t);
  const instructions = client.getInstructions();
  // Codex is sure to read the first 512 characters; Claude Code cuts the text at 4,096.
  const opening = instructions.slice(0, 512);
  for (const word of ["session", "terminal", "tile", "workspace", "tmux", "git_protect"]) assert.ok(opening.includes(word), word);
  assert.ok(instructions.length <= 4096);
  const { tools } = await client.listTools();
  const names = new Set(tools.map(tool => tool.name));
  for (const [name] of instructions.matchAll(/\b(?:app|git|list|create|current)_[a-z_]+[a-z]\b/g)) assert.ok(names.has(name), name);
  assert.deepEqual(tools.filter(tool => tool._meta?.["anthropic/alwaysLoad"]).map(tool => tool.name).sort(), ["app_create_session", "app_get_state"]);
});

test("a client that loads every schema gets a short list, and reaches the rest through it", { timeout: 15000 }, async t => {
  const { client, direct } = await harness(t);
  const { tools } = await client.listTools();
  const names = tools.map(tool => tool.name);
  assert.ok(names.length <= 30 && names.length < TOOLS.length);
  assert.ok(JSON.stringify(tools).length < 30_000);
  assert.ok(!names.includes("device_ports"));

  const found = JSON.parse((await client.callTool({ name: "find_tools", arguments: { query: "listening ports of a device" } })).content[0].text);
  const ports = found.tools.find(tool => tool.name === "device_ports");
  assert.deepEqual(ports.inputSchema, TOOLS.find(tool => tool.name === "device_ports").inputSchema);
  assert.ok(!(await client.callTool({ name: "run_tool", arguments: { name: "device_ports" } })).isError);
  assert.deepEqual(direct, ["/ports/details"]);
  await assert.rejects(client.callTool({ name: "run_tool", arguments: { name: "run_tool" } }), /unknown tool/);
  assert.equal(tools.find(tool => tool.name === "run_tool").annotations.destructiveHint, true);

  // Ending a session through run_tool still needs the app to ask the user.
  const killed = await client.callTool({ name: "run_tool", arguments: { name: "kill_session", arguments: { name: "api" } } });
  assert.match(errorOf(killed), /confirmation in the PzzaCode app/);
  assert.deepEqual(direct, ["/ports/details"]);
});

test("a window on another device is asked about this device under its own name for it", { timeout: 15000 }, async t => {
  const { broker, client, direct } = await harness(t);
  broker.register("remote-window", "Desktop app on another device, over SSH", "dev@devbox");
  t.after(() => broker.remove("remote-window"));
  const listed = await client.callTool({ name: "app_list_clients", arguments: {} });
  assert.deepEqual(JSON.parse(listed.content[0].text), [{ clientId: "remote-window", label: "Desktop app on another device, over SSH", deviceHost: "dev@devbox" }]);

  // "This device" (no host) becomes the app's name for this device.
  const waiting = broker.poll("remote-window");
  const pending = client.callTool({ name: "kill_session", arguments: { name: "api", window: 1 } });
  const { command } = await waiting;
  assert.deepEqual(command.args, { session: "api", window: 1, host: "dev@devbox" });
  broker.result("remote-window", command.id, { terminated: true, closedTiles: [] });
  assert.ok(!(await pending).isError);

  // A host seen from this device means nothing to that window: refused, nothing sent.
  const refused = await client.callTool({ name: "kill_session", arguments: { name: "api", host: "other" } });
  assert.equal(refused.isError, true);
  assert.match(errorOf(refused), /knows this device as dev@devbox/);
  assert.deepEqual(direct, []);
});
