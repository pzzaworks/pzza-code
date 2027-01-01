import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";

// The poll with the device's answers and the app's state set by the test.
const stubs = {
  "../devices": "export const noticeDeviceFor = () => undefined;",
  "./outputActivityCache": "export const OUTPUT_ACTIVITY_SHARE_MS = 0; export const readPaneOutputActivity = async () => globalThis.pane.rows;",
  "../state/notifications": "export const notify = (notice) => globalThis.pane.notices.push(notice); export const useNotifications = { getState: () => ({ items: [] }) };",
  "../state/store": "export const isSessionTile = () => true; export const useStore = { getState: () => globalThis.pane.state };",
  "./permissionForeground": "export const paneForeground = async () => { if (globalThis.pane.unreachable) throw new Error('unreachable'); return { agent: globalThis.pane.agent }; };",
  "./paneMode": "export const paneLines = async () => { globalThis.pane.reads++; return globalThis.pane.lines; };",
  "./tileHold": "export const holdTile = () => {};",
  "../state/permissionPrompts": "export const hasPendingPermission = () => false;",
};
const built = await build({
  entryPoints: ["src/terminal/backgroundActivity.ts"], bundle: true, write: false, format: "esm", platform: "node", logLevel: "silent",
  plugins: [{ name: "stubs", setup(api) {
    api.onResolve({ filter: /.*/ }, ({ path, importer }) => importer.endsWith("backgroundActivity.ts") && stubs[path] ? { path, namespace: "stub" } : undefined);
    api.onLoad({ filter: /.*/, namespace: "stub" }, ({ path }) => ({ contents: stubs[path] }));
  } }],
});
globalThis.document = { hidden: false };
const { pollBackgroundActivity } = await import(`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString("base64")}`);

let tiles = 0;
// Polls once per command, with new output every time.
async function run(commands, { agent, visible = [], lines = null, quietAfter = Infinity } = {}) {
  const id = `tile${++tiles}`;
  globalThis.pane = { rows: [], notices: [], reads: 0, lines, agent, state: { tiles: [{ id, name: id }], tileObserved: { [id]: false }, detachedTiles: [], connection: {}, devices: [], tileTitles: {} } };
  let now = 1_800_000_000_000;
  for (const [index, command] of commands.entries()) {
    globalThis.pane.unreachable = command === null;
    globalThis.pane.state.tileObserved[id] = visible.includes(index);
    globalThis.pane.rows = [{ session: id, window: 0, activity: 1000 + Math.min(index, quietAfter), command: command ?? commands[index + 1] }];
    await pollBackgroundActivity(now += 4000);
  }
  return globalThis.pane.notices.map((notice) => notice.title);
}

test("a hidden program that keeps printing says nothing until it ends", async () => {
  assert.deepEqual(await run(["node", "node", "node", "node"]), []);
  assert.deepEqual(await run(["node", "node", "zsh", "zsh"]), ["node finished"]);
  assert.deepEqual(await run(["-zsh", "zsh", "/usr/bin/make", "zsh"]), ["make finished"]);
  assert.deepEqual(await run(["zsh", "zsh", "zsh"]), []);
});

test("a script that ends is told apart from one that starts", async () => {
  assert.deepEqual(await run(["bash", "zsh"]), ["A script finished"]);
  assert.deepEqual(await run(["sh", "bash"]), ["A script finished"]);
  assert.deepEqual(await run(["zsh", "bash"]), []);
  assert.deepEqual(await run(["bash", "sh"]), []);
});

test("full-screen programs, agents and tiles on screen end without that notice", async () => {
  assert.deepEqual(await run(["vim", "zsh"]), []);
  assert.deepEqual(await run(["claude", "zsh"], { agent: "claude" }), []);
  assert.deepEqual(await run(["node", "zsh", "zsh"], { visible: [1] }), []);
});

test("a program is remembered once its device answers", async () => {
  assert.deepEqual(await run([null, "make", "zsh"]), ["make finished"]);
});

test("a program that stops at a question is told about once, with the question", async () => {
  const sudo = Array(12).fill("sudo");
  assert.deepEqual(await run(sudo, { quietAfter: 2, lines: ["$ sudo make install", "Password:", "", ""] }), ["sudo is waiting for an answer"]);
  assert.equal(globalThis.pane.notices[0].body, "Password:");
  assert.equal(globalThis.pane.reads, 1);
  assert.deepEqual(await run(sudo, { lines: ["Password:"] }), []);
  assert.equal(globalThis.pane.reads, 0);
  assert.deepEqual(await run(sudo, { quietAfter: 2, lines: ["GET / 200"] }), []);
});
