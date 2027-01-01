import assert from "node:assert/strict";
import test from "node:test";
import http from "node:http";
import { once } from "node:events";
import { createAppControl, createAppControlRouter, validateCommand } from "../lib/app-control.js";
import { APP_COMMANDS } from "../lib/app-control-schema.js";
import { TOOLS } from "../../mcp/lib/tools.js";

test("UI command is acknowledged by the selected live client only", async () => {
  const broker = createAppControl();
  broker.register("one", "First window");
  broker.register("two", "Second window");
  const waiting = broker.poll("one");
  const result = broker.command("one", "open_editor", { tileId: "tile-1", path: "/project/a.ts", layout: "stacked" });
  const { command } = await waiting;
  assert.equal(command.action, "open_editor");
  assert.throws(() => broker.result("two", command.id, {}), /unowned/);
  assert.deepEqual(broker.result("one", command.id, { opened: true }), { ok: true });
  assert.deepEqual(await result, { opened: true });
  assert.throws(() => broker.result("one", command.id, {}), /unowned/);
});

test("queued commands survive re-registration but cannot be acknowledged before delivery", async () => {
  const broker = createAppControl();
  broker.register("one", "Window");
  const result = broker.command("one", "get_state");
  broker.register("one", "Renamed window");
  assert.equal(broker.list()[0].label, "Renamed window");
  assert.throws(() => broker.result("one", "unknown", {}), /unowned/);
  const { command } = await broker.poll("one");
  broker.result("one", command.id, { tiles: [] });
  assert.deepEqual(await result, { tiles: [] });
});

test("timeout removes queued commands without replay or late acknowledgement", async () => {
  const broker = createAppControl({ commandMs: 5, pollMs: 5 });
  broker.register("one", "Window");
  await assert.rejects(broker.command("one", "get_state"), /not be replayed/);
  assert.deepEqual(await broker.poll("one"), { command: null });
  const pending = broker.command("one", "get_state");
  const rejected = assert.rejects(pending, /not be replayed/);
  const { command } = await broker.poll("one");
  await rejected;
  assert.throws(() => broker.result("one", command.id, {}), /expired/);
});

test("a question to the user gets their time to answer, and the window stays known meanwhile", async () => {
  const broker = createAppControl({ commandMs: 40, staleMs: 40, confirmMs: 2000 });
  broker.register("one", "Window");
  const result = broker.command("one", "terminate_tile", { tileId: "tile-1" });
  const { command } = await broker.poll("one");
  assert.ok(command.expiresIn > 0 && command.expiresIn <= 40);
  assert.equal("expiresAt" in command, false, "the clocks of two devices may differ");
  assert.deepEqual(broker.asking("one", command.id), { expiresIn: 2000 });
  await new Promise((resolve) => setTimeout(resolve, 90));
  assert.equal(broker.list().length, 1);
  assert.throws(() => broker.command("one", "get_state"), /asking the user/);
  assert.throws(() => broker.asking("one", command.id), /unowned/, "once per command");
  broker.result("one", command.id, { terminated: true });
  assert.deepEqual(await result, { terminated: true });
});

test("a question nobody answers ends with nothing done", async () => {
  const broker = createAppControl({ confirmMs: 10 });
  broker.register("one", "Window");
  const unanswered = assert.rejects(broker.command("one", "terminate_tile", { tileId: "tile-1" }), /did not answer.*Nothing was done/);
  const { command } = await broker.poll("one");
  assert.throws(() => broker.asking("one", "unknown"), /unowned/);
  broker.asking("one", command.id);
  await unanswered;
  assert.throws(() => broker.result("one", command.id, {}), /unowned/);
});

test("disconnect rejects pending calls and releases long polls", async () => {
  const broker = createAppControl();
  broker.register("one", "Window");
  const pending = assert.rejects(broker.command("one", "get_state"), /disconnected/);
  broker.remove("one");
  await pending;
  assert.throws(() => broker.command("one", "get_state"), /offline/);
  assert.throws(() => broker.command(undefined, "get_state"), /clientId/);
  broker.register("two", "Window");
  const poll = broker.poll("two");
  assert.throws(() => broker.poll("two"), /already active/);
  broker.remove("two");
  assert.deepEqual(await poll, { command: null });
});

test("UI failures propagate and command queues are bounded", async () => {
  const broker = createAppControl();
  broker.register("one", "Window");
  const failed = assert.rejects(broker.command("one", "focus_tile", { tileId: "missing" }), /Tile not found/);
  const { command } = await broker.poll("one");
  broker.result("one", command.id, undefined, "Tile not found");
  await failed;
  const pending = Array.from({ length: 32 }, () => assert.rejects(broker.command("one", "get_state"), /disconnected/));
  assert.throws(() => broker.command("one", "get_state"), /queue is full/);
  broker.remove("one");
  await Promise.all(pending);
});

test("client limits, stale cleanup and aborted polls are bounded", async () => {
  const broker = createAppControl({ staleMs: 5 });
  for (let i = 0; i < 16; i++) broker.register(`client-${i}`, "Window");
  assert.throws(() => broker.register("overflow", "Window"), /Too many/);
  const controller = new AbortController();
  const poll = broker.poll("client-0", controller.signal);
  controller.abort();
  assert.deepEqual(await poll, { command: null });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(broker.list(), []);
});

test("strict UI action and argument validation rejects unsafe or unsupported requests", () => {
  for (const [action, args] of [
    ["click", {}], ["get_state", { token: "not-allowed" }], ["focus_tile", { tileId: "bad\nId" }],
    ["open_editor", { tileId: "tile", path: "bad\u0000path" }],
    ["set_layout", { tileId: "tile", panel: "editor", layout: "full" }], ["set_layout", { tileId: "tile", layout: "floating" }],
    ["set_columns", { columns: 9 }], ["set_columns", { columns: 1.5 }],
    ["set_tile_span", { tileId: "tile", columns: 1.25, rows: 1 }], ["set_tile_span", { tileId: "tile", columns: 0, rows: 1 }],
    ["set_tile_span", { tileId: "tile", columns: 1, rows: 8.5 }], ["set_tile_span", { tileId: "tile", columns: "1", rows: 1 }],
  ]) assert.throws(() => validateCommand(action, args));
  // Tile spans snap to half columns and rows.
  assert.deepEqual(validateCommand("set_tile_span", { tileId: "tile", columns: 1.5, rows: 0.5 }), { tileId: "tile", columns: 1.5, rows: 0.5 });
  assert.deepEqual(validateCommand("open_editor", { tileId: "tile", root: "/project", layout: "side-by-side" }), { tileId: "tile", root: "/project", layout: "side-by-side" });
  for (const tileId of ["devbox::my session", "session::w::2", "devbox::café"]) assert.equal(validateCommand("focus_tile", { tileId }).tileId, tileId);
});

test("MCP UI tools take an optional window and expose no page-content automation", () => {
  const tools = TOOLS.filter((tool) => tool.name.startsWith("app_"));
  assert.equal(tools.length, Object.keys(APP_COMMANDS).length + 1);
  assert.deepEqual(new Set(tools.filter(tool => tool.name !== "app_list_clients").map(tool => tool.name.slice(4))), new Set(Object.keys(APP_COMMANDS)));
  for (const tool of tools.filter((tool) => tool.name !== "app_list_clients")) assert.ok(tool.inputSchema.properties.clientId && !tool.inputSchema.required.includes("clientId"));
  assert.ok(!tools.some((tool) => /click|evaluate|inspect/.test(tool.name)));
});

test("isolated HTTP broker routes registration, commands and actual UI results", async (t) => {
  const router = createAppControlRouter(createAppControl({ pollMs: 10 }));
  const server = http.createServer((req, res) => router(req, res, new URL(req.url, "http://localhost")));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${server.address().port}/app/control`;
  const post = (path, data) => fetch(`${base}/${path}`, { method: "POST", body: JSON.stringify(data) });
  assert.equal((await post("register", { clientId: "window", label: "Window" })).status, 200);
  const pending = post("command", { clientId: "window", action: "set_columns", args: { columns: 3 } });
  const { command } = await (await fetch(`${base}/poll?clientId=window`)).json();
  assert.equal(command.args.columns, 3);
  assert.equal((await post("result", { clientId: "window", id: command.id, result: { columns: 3 } })).status, 200);
  assert.deepEqual(await (await pending).json(), { columns: 3 });
  assert.equal((await post("register", { clientId: "bad", label: "x".repeat(1024 * 1024) })).status, 413);
});

test("array uniqueness ignores object key order and rejects duplicate nested preferences", () => {
  assert.throws(() => validateCommand("configure_notifications", { categories: [{ category: "sync", enabled: true }, { enabled: true, category: "sync" }] }), /unique/);
  assert.throws(() => validateCommand("configure_notifications", { categories: [{ category: "sync", enabled: true, unknown: true }] }), /Unknown/);
});

test("app tool annotations distinguish explicit reads, mutations and destructive operations", () => {
  for (const action of ["get_state", "editor_read_buffer", "terminal_read_output", "get_integrations"]) {
    const tool = TOOLS.find(item => item.name === `app_${action}`);
    assert.equal(tool.annotations.readOnlyHint, true, action);
    assert.equal(tool.annotations.destructiveHint, false, action);
  }
  for (const action of ["terminate_tile", "editor_discard", "editor_delete_file", "terminal_submit", "close_app"]) {
    const tool = TOOLS.find(item => item.name === `app_${action}`);
    assert.equal(tool.annotations.readOnlyHint, false, action);
    assert.equal(tool.annotations.destructiveHint, true, action);
  }
});

test("workflow and appearance commands validate their arguments", () => {
  assert.deepEqual(validateCommand("send_saved_prompt", { tileId: "api", promptId: "default-tests" }), { tileId: "api", promptId: "default-tests" });
  assert.deepEqual(validateCommand("search_terminals", { query: "error", regex: false }), { query: "error", regex: false });
  assert.deepEqual(validateCommand("configure_appearance", { spacing: 0 }), { spacing: 0 });
  assert.deepEqual(validateCommand("rename_workspace_snapshot", { snapshotId: "s1", name: "Evening" }), { snapshotId: "s1", name: "Evening" });
  assert.deepEqual(validateCommand("add_saved_prompt", { name: "Lint", text: "Run the linter.\nFix what it reports." }).name, "Lint");
  for (const [action, args] of [["delete_workspace_snapshot", {}], ["add_saved_prompt", { name: "x".repeat(61), text: "t" }], ["add_saved_prompt", { name: "n\nn", text: "t" }], ["add_saved_prompt", { name: "n", text: "a\x1b[201~b" }], ["delete_saved_prompt", {}]]) assert.throws(() => validateCommand(action, args), undefined, action);
  for (const action of ["send_review_comments", "open_worktree_pr", "merge_worktree"]) assert.deepEqual(validateCommand(action, { tileId: "api" }), { tileId: "api" });
  for (const target of ["tour", "requirements"]) assert.equal(validateCommand("navigate", { target }).target, target);
  for (const action of ["get_usage", "get_saved_prompts"]) assert.deepEqual(validateCommand(action, {}), {});
  for (const [action, args] of [
    ["send_saved_prompt", { tileId: "api" }], ["send_saved_prompt", { tileId: "api", promptId: "x".repeat(65) }],
    ["search_terminals", {}], ["search_terminals", { query: "bad\nquery" }], ["search_terminals", { query: "x".repeat(201) }],
    ["get_session_cost", {}], ["send_failing_checks", {}], ["move_to_worktree", { tileId: "api", branch: "x" }],
    ["configure_appearance", { spacing: 25 }], ["configure_appearance", { spacing: 1.5 }], ["navigate", { target: "wizard" }],
  ]) assert.throws(() => validateCommand(action, args), undefined, `${action} ${JSON.stringify(args)}`);
  const annotation = (action) => TOOLS.find(item => item.name === `app_${action}`).annotations;
  for (const action of ["get_usage", "get_session_cost", "search_terminals", "get_saved_prompts"]) assert.equal(annotation(action).readOnlyHint, true, action);
  // Both type into a terminal and press Enter, like terminal_submit.
  for (const action of ["send_saved_prompt", "send_failing_checks", "delete_workspace_snapshot", "delete_saved_prompt"]) assert.equal(annotation(action).destructiveHint, true, action);
});

test("theme commands take a theme ID and a name filter, and only read", () => {
  assert.deepEqual(validateCommand("list_themes", {}), {});
  assert.equal(validateCommand("list_themes", { query: "solarized light", appearance: "light" }).query, "solarized light");
  assert.equal(validateCommand("configure_appearance", { theme: "catppuccin-mocha" }).theme, "catppuccin-mocha");
  for (const [action, args] of [
    ["list_themes", { appearance: "sepia" }], ["list_themes", { query: "" }], ["list_themes", { query: "x".repeat(61) }], ["list_themes", { source: "custom" }],
  ]) assert.throws(() => validateCommand(action, args), undefined, `${action} ${JSON.stringify(args)}`);
  for (const id of ["Dark", "../x", "-x", "x".repeat(65)]) assert.throws(() => validateCommand("configure_appearance", { theme: id }), undefined, id);
  // Themes are colors that ship with the app: nothing creates, imports or deletes one.
  for (const action of ["save_theme", "import_theme", "export_theme", "delete_theme"]) assert.equal(TOOLS.some(item => item.name === `app_${action}`), false, action);
  const annotation = TOOLS.find(item => item.name === "app_list_themes").annotations;
  assert.equal(annotation.readOnlyHint, true);
});

test("agent session commands bound their arguments and annotate their effects", () => {
  const id = "0b5a7c1e-2f4d-4c8e-9a61-3d2b7f0e5c94";
  assert.deepEqual(validateCommand("open_agent_sessions", {}), {});
  assert.equal(validateCommand("open_agent_sessions", { tileId: "api" }).tileId, "api");
  assert.deepEqual(validateCommand("list_agent_sessions", { agent: "claude", cwd: "/Users/dev/project", under: true, query: "login bug", sinceDays: 7, limit: 100 }).limit, 100);
  assert.deepEqual(validateCommand("list_agent_sessions", {}), {});
  const resume = { deviceId: "this-mac", agent: "codex", sessionId: id, cwd: "/Users/dev/project" };
  assert.equal(validateCommand("resume_agent_session", resume).sessionId, id);
  assert.equal(validateCommand("resume_agent_session", { ...resume, tileId: "api", mode: "default" }).tileId, "api");
  for (const [action, args] of [
    ["list_agent_sessions", { limit: 101 }], ["list_agent_sessions", { limit: 0 }], ["list_agent_sessions", { agent: "notepad" }],
    ["list_agent_sessions", { cwd: "relative/path" }], ["list_agent_sessions", { query: "two\nlines" }], ["list_agent_sessions", { sinceDays: 1.5 }],
    ["list_agent_sessions", { transcript: true }], ["open_agent_sessions", { tileId: "" }],
    ["resume_agent_session", { ...resume, sessionId: "-rf" }], ["resume_agent_session", { ...resume, sessionId: "a b" }],
    ["resume_agent_session", { ...resume, sessionId: "id;rm -rf ~" }], ["resume_agent_session", { ...resume, sessionId: "$(id)" }],
    ["resume_agent_session", { ...resume, cwd: "project" }], ["resume_agent_session", { ...resume, mode: "anything" }],
    ["resume_agent_session", { deviceId: "this-mac", agent: "codex", sessionId: id }], ["resume_agent_session", { ...resume, command: "ls" }],
  ]) assert.throws(() => validateCommand(action, args), undefined, `${action} ${JSON.stringify(args)}`);
  const annotation = (action) => TOOLS.find(item => item.name === `app_${action}`).annotations;
  assert.equal(annotation("list_agent_sessions").readOnlyHint, true);
  assert.equal(annotation("list_agent_sessions").destructiveHint, false);
  // With a tileId it types a command into that terminal and runs it.
  assert.equal(annotation("resume_agent_session").destructiveHint, true);
  assert.equal(annotation("open_agent_sessions").readOnlyHint, false);
  assert.equal(annotation("open_agent_sessions").destructiveHint, false);
});

test("a window on another device is listed with its name for this device, which must be an SSH target", () => {
  const broker = createAppControl();
  broker.register("local", "Desktop app");
  broker.register("remote", "Desktop app on another device, over SSH", "dev@devbox");
  assert.deepEqual(broker.list(), [{ clientId: "local", label: "Desktop app" }, { clientId: "remote", label: "Desktop app on another device, over SSH", deviceHost: "dev@devbox" }]);
  for (const deviceHost of ["", "-oProxyCommand=x", "dev box", 7]) assert.throws(() => broker.register("other", "Window", deviceHost), /Invalid app client device/);
  broker.register("remote", "Desktop app on another device, over SSH");
  assert.deepEqual(broker.list()[1], { clientId: "remote", label: "Desktop app on another device, over SSH" });
});
