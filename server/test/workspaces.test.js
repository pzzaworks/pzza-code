import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { build } from "esbuild";

// The store, app commands and workspace transfer as the app runs them, on an
// in-memory localStorage.
async function loadApp(t, seed) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "pzza-workspaces-test-"));
  const globals = new Map(["navigator", "localStorage", "window", "self"].map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  t.after(async () => {
    for (const [key, descriptor] of globals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
    await rm(dir, { recursive: true, force: true });
  });
  const storage = new Map(Object.entries(seed).map(([key, value]) => [key, JSON.stringify(value)]));
  const page = new EventTarget();
  for (const key of ["window", "self"]) Object.defineProperty(globalThis, key, { configurable: true, value: page });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { platform: "MacIntel", userAgent: "" } });
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    getItem: (key) => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value), removeItem: (key) => storage.delete(key),
  } });
  const outfile = path.join(dir, "app.mjs");
  await build({
    stdin: {
      contents: `export { useStore } from "./src/state/store.ts"; export * from "./src/workspaces.ts"; export * from "./src/tilePlace.ts"; export { executeAppControl } from "./src/appControlCommands.ts";
        export * from "./src/workspaceTransfer.ts"; export * from "./src/state/workspaceTransfer.ts"; export { useWorkspaceSnapshots, snapshotPreview, scanSnapshotSessions, relaunchWorkspaceSnapshot, saveWorkspaceSnapshot } from "./src/state/workspaceSnapshots.ts"; export { noteDetectedAgents } from "./src/state/sessionAgents.ts"; export { rowAgent } from "./src/ui/LiveSessionIcon.tsx"; export { useRemoteFolders } from "./src/state/sessionFolders.ts"; export { registerEditorFile } from "./src/editorChanges.ts";`,
      resolveDir: process.cwd(), loader: "ts",
    },
    outfile, bundle: true, format: "esm", platform: "node", logLevel: "silent", loader: { ".css": "empty", ".svg": "empty", ".png": "empty" },
  });
  const app = await import(pathToFileURL(outfile).href);
  return { ...app, state: () => app.useStore.getState(), saved: (key) => JSON.parse(storage.get(key) ?? "null") };
}

const seed = {
  "pzza.workspaces": [{ id: "devbox", name: "Main" }, { id: "ws-a", name: "Work" }, { id: "ws-b", name: "People" }],
  "pzza.tiles": [{ id: "loose", name: "loose" }, { id: "main", name: "main" }, { id: "a1", name: "a1" }, { id: "a2", name: "a2" }, { id: "b1", name: "b1" }],
  "pzza.sessionWs": { main: "devbox", a1: "ws-a", a2: "ws-a", b1: "ws-b" },
};
const workspaceOf = (app, id) => app.tileWorkspaceId(app.state(), app.state().tiles.find((tile) => tile.id === id));

test("Main can be deleted like any other workspace, until one is left", async (t) => {
  const app = await loadApp(t, seed);
  assert.equal(app.state().defaultWorkspaceId, "devbox");
  app.state().removeWorkspace("devbox");
  assert.deepEqual(app.state().workspaces.map((workspace) => workspace.id), ["ws-a", "ws-b"]);
  // Its sessions, assigned or not, go to the new default one, which opens.
  assert.equal(app.state().defaultWorkspaceId, "ws-a");
  assert.equal(app.state().activeWorkspaceId, "ws-a");
  assert.equal(workspaceOf(app, "loose"), "ws-a");
  assert.equal(workspaceOf(app, "main"), "ws-a");
  assert.equal(app.saved("pzza.defaultWorkspace"), "ws-a");
  // Reordering never moves the sessions without a workspace of their own.
  app.state().reorderWorkspace("ws-b", "ws-a", "before");
  assert.equal(workspaceOf(app, "loose"), "ws-a");

  app.state().removeWorkspace("ws-a");
  assert.equal(workspaceOf(app, "a1"), "ws-b");
  app.state().removeWorkspace("ws-b");
  assert.deepEqual(app.state().workspaces.map((workspace) => workspace.id), ["ws-b"], "the last one stays");
});

test("a deleted Main stays deleted on the next start, and a stale default is replaced", async (t) => {
  const app = await loadApp(t, { "pzza.workspaces": [{ id: "ws-a", name: "Work", hidden: true }, { id: "ws-b", name: "People" }], "pzza.defaultWorkspace": "gone" });
  assert.deepEqual(app.state().workspaces.map((workspace) => workspace.id), ["ws-a", "ws-b"]);
  assert.equal(app.state().defaultWorkspaceId, "ws-b", "never a hidden one");
  assert.equal(app.state().activeWorkspaceId, "ws-b");
});

test("a list with nothing visible or nothing at all is made usable", async (t) => {
  const app = await loadApp(t, { "pzza.workspaces": [{ id: "ws-a", name: "Work", hidden: true }] });
  assert.equal(app.state().workspaces[0].hidden, undefined);
  assert.deepEqual(app.normalizeWorkspaces([], undefined), { workspaces: [{ id: "devbox", name: "Main", short: "M" }], defaultWorkspaceId: "devbox" });
});

test("a hidden workspace leaves All and keeps its sessions; the last visible one stays", async (t) => {
  const app = await loadApp(t, seed);
  app.state().setWorkspaceHidden("devbox", true);
  assert.equal(app.state().defaultWorkspaceId, "ws-a", "the default is never hidden");
  assert.equal(app.state().activeWorkspaceId, "ws-a");
  // The sessions it held without an assignment stay with it.
  assert.equal(workspaceOf(app, "loose"), "devbox");
  const inAll = () => app.state().tiles.filter((tile) => app.tileInWorkspace(app.state(), app.ALL_WORKSPACE_ID, tile)).map((tile) => tile.id);
  assert.deepEqual(inAll(), ["a1", "a2", "b1"]);
  // It still opens, for instance from a notification.
  app.state().revealTile("main");
  assert.equal(app.state().activeWorkspaceId, "devbox");

  app.state().setWorkspaceHidden("ws-a", true);
  app.state().setWorkspaceHidden("ws-b", true);
  assert.deepEqual(app.visibleWorkspaces(app.state().workspaces).map((workspace) => workspace.id), ["ws-b"]);
  app.state().setWorkspaceHidden("devbox", false);
  assert.deepEqual(inAll(), ["loose", "main", "b1"]);
  assert.equal(app.saved("pzza.workspaces").find((workspace) => workspace.id === "ws-a").hidden, true);

  // Deleting the only visible one shows another.
  app.state().setWorkspaceHidden("devbox", true);
  app.state().removeWorkspace("ws-b");
  assert.equal(app.visibleWorkspaces(app.state().workspaces).length, 1);
});

test("All can be turned off, and is left when it is", async (t) => {
  const app = await loadApp(t, seed);
  app.state().setWorkspace(app.ALL_WORKSPACE_ID);
  app.state().setShowAllWorkspace(false);
  assert.equal(app.state().activeWorkspaceId, "devbox");
  app.state().setWorkspace(app.ALL_WORKSPACE_ID);
  assert.equal(app.state().activeWorkspaceId, "devbox");
  assert.equal(app.saved("pzza.showAllWorkspace"), false);
  app.state().setShowAllWorkspace(true);
  app.state().setWorkspace(app.ALL_WORKSPACE_ID);
  assert.equal(app.state().activeWorkspaceId, app.ALL_WORKSPACE_ID);
});

test("a workspace comes back with the tile it was left maximized on", async (t) => {
  const app = await loadApp(t, seed);
  app.state().setWorkspace("ws-a");
  app.state().setActive("a2");
  app.state().setFullTile("ws-a", "a2");
  app.state().setWorkspace("ws-b");
  assert.equal(app.state().activeId, "b1");
  assert.equal(app.state().fullTiles["ws-b"], undefined, "the other workspace shows its grid");
  app.state().setWorkspace("ws-a");
  // Active again, so the canvas does not take the switch for a focus on another tile.
  assert.equal(app.state().activeId, "a2");
  assert.deepEqual(app.state().fullTiles, { "ws-a": "a2" });

  // It follows a rename, and ends when the tile is hidden, moved away or closed.
  app.state().renameSessionTiles("", "a2", "a3");
  assert.deepEqual(app.state().fullTiles, { "ws-a": "a3" });
  app.state().hideTile("a3");
  assert.deepEqual(app.state().fullTiles, {});
  app.state().unhideTile("a3");
  app.state().setFullTile("ws-a", "a3");
  app.state().setFullTile(app.ALL_WORKSPACE_ID, "a3");
  app.state().assignSession("a3", "ws-b");
  assert.deepEqual(app.state().fullTiles, { [app.ALL_WORKSPACE_ID]: "a3" });
  app.state().closeTile("a3");
  assert.deepEqual(app.state().fullTiles, {});
});

test("app commands hide, show and delete workspaces under the same rules", async (t) => {
  const app = await loadApp(t, seed);
  const context = { getState: app.useStore.getState, hasUnsavedEditor: () => false, allWorkspaceId: app.ALL_WORKSPACE_ID };
  const run = (action, args) => app.executeAppControl(action, args, context);
  assert.equal(run("delete_workspace", { workspaceId: "devbox" }).defaultWorkspaceId, "ws-a");
  run("configure_workspace", { workspaceId: "ws-b", hidden: true });
  assert.throws(() => run("configure_workspace", { workspaceId: "ws-a", hidden: true }), /last visible/);
  assert.equal(run("configure_workspace", { workspaceId: "__all__", hidden: true }).allWorkspaceShown, false);
  assert.throws(() => run("set_workspace", { workspaceId: "__all__" }), /turned off/);
  assert.throws(() => run("configure_workspace", { workspaceId: "__all__", name: "Every" }), /only be hidden/);
  run("delete_workspace", { workspaceId: "ws-b" });
  assert.throws(() => run("delete_workspace", { workspaceId: "ws-a" }), /last workspace/);
});

test("exported workspaces import next to the existing ones with their sessions as snapshots", async (t) => {
  const app = await loadApp(t, {
    ...seed,
    "pzza.workspaces": [{ id: "devbox", name: "Main" }, { id: "ws-a", name: "Work", icon: "Briefcase", color: "#2ac3de", hidden: true }],
    "pzza.wsColumns": { "ws-a": 3 },
    "pzza.sessionWs": { a1: "ws-a", a2: "ws-a" },
    "pzza.workspaceSnapshots.v1": [
      { id: "s1", workspaceId: "ws-a", name: "Evening", createdAt: 5, sessions: [{ deviceId: "this-mac", host: "", session: "a1", cwd: "/tmp" }] },
      { id: "s2", workspaceId: "ws-a", name: "Auto-saved", createdAt: 6, auto: true, sessions: [{ deviceId: "this-mac", host: "", session: "a1" }] },
    ],
  });
  const text = app.exportAllWorkspaces();
  assert.ok(!text.includes("ws-a"), "no local ids");
  const result = app.importAllWorkspaces(text);
  assert.deepEqual(result, { workspaces: ["Main 2", "Work 2"], snapshots: 3, leftOut: 0 });
  const [, , main, work] = app.state().workspaces;
  assert.deepEqual({ ...work, id: "" }, { id: "", name: "Work 2", short: "W2", icon: "Briefcase", color: "#2ac3de", hidden: true });
  assert.notEqual(main.id, work.id);
  assert.equal(app.state().workspaceColumns[work.id], 3);
  assert.equal(app.state().activeWorkspaceId, "devbox", "nothing opens");
  const added = app.useWorkspaceSnapshots.getState().snapshots.filter((snapshot) => snapshot.workspaceId === work.id);
  assert.deepEqual(added.map((snapshot) => [snapshot.name, snapshot.sessions.map((entry) => entry.session)]), [["Exported sessions", ["a1", "a2"]], ["Evening", ["a1"]]]);
});

test("restoring a snapshot brings sessions running in another workspace into its own", async (t) => {
  const session = (name, host = "") => ({ deviceId: host ? "dev-1" : "this-mac", host, session: name, cwd: "/tmp" });
  const app = await loadApp(t, {
    ...seed,
    "pzza.tiles": [...seed["pzza.tiles"], { id: "dev@box::r1", name: "r1", session: "r1", host: "dev@box" }],
    "pzza.sessionWs": { ...seed["pzza.sessionWs"], "dev@box::r1": "ws-a" },
    "pzza.workspaceSnapshots.v1": [
      { id: "s1", workspaceId: "ws-b", name: "Pasted", createdAt: 5, columns: 2, sessions: [session("a1"), session("r1", "dev@box"), session("b1"), session("a2")] },
    ],
  });
  const statuses = () => Object.fromEntries(app.snapshotPreview("s1", false).map((entry) => [entry.session, entry.status]));
  assert.deepEqual(statuses(), { a1: "move", r1: "move", b1: "running", a2: "move" });

  const tiles = app.state().tiles.length;
  const result = await app.relaunchWorkspaceSnapshot("s1", { only: ["::a1", "dev@box::r1"] });
  assert.deepEqual({ started: result.started, moved: result.moved, running: result.running, failed: result.failed }, { started: [], moved: ["a1", "r1"], running: [], failed: [] });
  assert.equal(workspaceOf(app, "a1"), "ws-b");
  assert.equal(workspaceOf(app, "dev@box::r1"), "ws-b");
  assert.equal(workspaceOf(app, "a2"), "ws-a", "one left out stays where it is");
  assert.equal(app.state().tiles.length, tiles, "no tile is opened twice");
  assert.deepEqual(statuses(), { a1: "running", r1: "running", b1: "running", a2: "move" });
});

test("a restore brings back the page a tile showed, and never leaves one over its editor", async (t) => {
  const page = "http://localhost:5173/notes";
  const session = (name, code) => ({ deviceId: "this-mac", host: "", session: name, cwd: "/tmp", code });
  const app = await loadApp(t, {
    ...seed,
    "pzza.tileCode": { a2: { open: true, layout: "stacked", page } },
    "pzza.workspaceSnapshots.v1": [
      { id: "s1", workspaceId: "ws-b", name: "Pages", createdAt: 5, columns: 2, sessions: [session("a1", { open: true, layout: "stacked", page }), session("a2", { open: true, layout: "stacked", root: "/tmp" })] },
    ],
  });
  await app.relaunchWorkspaceSnapshot("s1");
  assert.equal(app.state().tileCode.a1.page, page);
  assert.equal(app.state().tileCode.a1.open, true);
  assert.equal(app.state().tileCode.a2.page, undefined);
  assert.equal(app.state().tileCode.a2.root, "/tmp");
});

test("a session moved by a restore shows, and keeps an editor with unsaved changes open", async (t) => {
  const code = { open: true, layout: "stacked", root: "/tmp", path: "/tmp/a.txt" };
  const app = await loadApp(t, {
    ...seed,
    "pzza.hidden": ["a1"],
    "pzza.tileCode": { a1: code, a2: code },
    "pzza.workspaceSnapshots.v1": [
      { id: "s1", workspaceId: "ws-b", name: "Pasted", createdAt: 5, columns: 2, sessions: ["a1", "a2"].map((session) => ({ deviceId: "this-mac", host: "", session, cwd: "/tmp" })) },
    ],
  });
  assert.deepEqual(app.state().hiddenTiles, ["a1"]);
  t.after(app.registerEditorFile("a1", () => ({ dirty: true, saving: false })));
  const result = await app.relaunchWorkspaceSnapshot("s1");
  assert.deepEqual(result.moved, ["a1", "a2"]);
  assert.deepEqual(app.state().hiddenTiles, []);
  assert.equal(app.state().tileCode.a1.open, true);
  assert.equal(app.state().tileCode.a1.path, "/tmp/a.txt");
  assert.equal(app.state().tileCode.a2.open, false, "a saved editor follows the snapshot");
});

// Devices answering the session lists the app asks for; every other request fails.
function stubSessions(t, { local = [], remote = {} }) {
  const real = globalThis.fetch;
  t.after(() => { globalThis.fetch = real; });
  globalThis.fetch = async (input) => {
    const url = new URL(String(input), "http://localhost");
    if (url.pathname.endsWith("/sessions")) return Response.json(local);
    if (url.pathname.endsWith("/scan") && remote[url.searchParams.get("host")]) return Response.json(remote[url.searchParams.get("host")]);
    return Response.json({ error: "unavailable" }, { status: 503 });
  };
}
const withDevbox = {
  ...seed,
  "pzza.devices": [{ id: "this-mac", name: "This Device", host: "localhost" }, { id: "dev-1", name: "Box", host: "box", user: "dev" }],
};

test("restoring opens a tile for sessions that still run without one, in the folder they are in", async (t) => {
  const entry = (session, host = "") => ({ deviceId: host ? "dev-1" : "this-mac", host, session, cwd: "/old", agent: { id: "claude", mode: "default" } });
  const app = await loadApp(t, {
    ...withDevbox,
    "pzza.workspaceSnapshots.v1": [{ id: "s1", workspaceId: "ws-b", name: "Evening", createdAt: 5, sessions: [entry("far", "dev@box"), entry("near"), entry("ended", "dev@box")] }],
  });
  stubSessions(t, { local: [{ name: "near", path: "/near" }], remote: { "dev@box": [{ name: "far", path: "/far" }] } });
  // A list from before a session ended must not count.
  app.useStore.setState({ allSessions: [{ name: "ended", path: "/x" }] });
  const scan = await app.scanSnapshotSessions("s1");
  assert.deepEqual(app.snapshotPreview("s1", true, scan).map((item) => [item.session, item.status]), [["far", "open"], ["near", "open"], ["ended", "start"]]);

  const result = await app.relaunchWorkspaceSnapshot("s1", { continueChats: true, only: ["dev@box::far", "::near"] });
  assert.deepEqual({ opened: result.opened, started: result.started, resumed: result.resumed, failed: result.failed }, { opened: ["far", "near"], started: [], resumed: [], failed: [] });
  assert.equal(workspaceOf(app, "dev@box::far"), "ws-b");
  assert.equal(workspaceOf(app, "near"), "ws-b");
  assert.equal(app.state().tiles.find((tile) => tile.id === "dev@box::far").cwd, "/far");
  assert.equal(app.state().activeWorkspaceId, "ws-b", "the active tile is on screen");
});

test("a session that ended is restored although its tile is still there, unless its device does not answer", async (t) => {
  const entry = (session, host = "") => ({ deviceId: host === "dev@box" ? "dev-1" : host ? "dev-2" : "this-mac", host, session, cwd: "/old" });
  const tile = (session, host) => ({ id: `${host}::${session}`, name: session, session, host });
  const app = await loadApp(t, {
    ...withDevbox,
    "pzza.devices": [...withDevbox["pzza.devices"], { id: "dev-2", name: "Off", host: "off", user: "dev" }],
    "pzza.tiles": [...seed["pzza.tiles"], tile("gone", "dev@box"), tile("runs", "dev@box"), tile("unknown", "dev@off")],
    "pzza.sessionWs": { ...seed["pzza.sessionWs"], "dev@box::gone": "ws-b", "dev@box::runs": "ws-b", "dev@off::unknown": "ws-b" },
    "pzza.workspaceSnapshots.v1": [{ id: "s1", workspaceId: "ws-b", name: "Evening", createdAt: 5, sessions: [entry("gone", "dev@box"), entry("runs", "dev@box"), entry("b1"), entry("unknown", "dev@off")] }],
  });
  stubSessions(t, { local: [], remote: { "dev@box": [{ name: "runs", path: "/runs" }] } });
  const scan = await app.scanSnapshotSessions("s1");
  assert.deepEqual(app.snapshotPreview("s1", false, scan).map((item) => [item.session, item.status]), [["gone", "start"], ["runs", "running"], ["b1", "start"], ["unknown", "running"]]);
});

test("a snapshot records the agent and folder of a session on another device", async (t) => {
  const app = await loadApp(t, {
    ...withDevbox,
    "pzza.tiles": [...seed["pzza.tiles"], { id: "dev@box::r1", name: "r1", session: "r1", host: "dev@box" }],
    "pzza.sessionWs": { ...seed["pzza.sessionWs"], "dev@box::r1": "ws-b" },
  });
  stubSessions(t, {});
  const row = (session, command) => ({ session, window: 0, active: true, command, effectiveModel: null, effectiveProvider: null, effectiveModelEvidence: null });
  app.noteDetectedAgents("dev@box", [{ ...row("r1", "claude"), launch: { mode: "plan", account: null } }], app.rowAgent);
  app.noteDetectedAgents("", [row("b1", "codex")], app.rowAgent);
  app.useRemoteFolders.setState({ folders: { "dev@box::r1": "/srv/app" } });
  const sessions = () => Object.fromEntries(app.saveWorkspaceSnapshot("ws-b", "Now").sessions.map((item) => [item.session, [item.cwd, item.agent?.id, item.agent?.mode]]));
  assert.deepEqual(sessions().r1, ["/srv/app", "claude", "plan"]);
  assert.equal(sessions().b1[1], "codex", "one device's agents never replace another's");
  app.noteDetectedAgents("dev@box", [row("r1", "zsh")], app.rowAgent);
  assert.equal(sessions().r1[1], undefined);
  assert.equal(sessions().b1[1], "codex");
});

test("the workspace menu knows where a session that is not on the grid is", async (t) => {
  const app = await loadApp(t, {
    ...seed,
    "pzza.tiles": [...seed["pzza.tiles"], { id: "dev@box::r1", name: "r1", session: "r1", host: "dev@box" }],
    "pzza.sessionWs": { ...seed["pzza.sessionWs"], "dev@box::r1": "ws-a" },
    "pzza.devices": [{ id: "this-mac", name: "This Device", host: "localhost" }, { id: "box", name: "Box", host: "box", user: "dev" }],
  });
  const tile = (id) => app.state().tiles.find((entry) => entry.id === id);
  const out = (id) => app.outOfGrid(app.state(), tile(id));
  const cover = (id) => app.coveredBy(app.state(), "ws-a", tile(id))?.id;
  const shown = () => app.state().tiles.filter((entry) => app.inGrid(app.state(), "ws-a", entry)).map((entry) => entry.id);
  assert.deepEqual(shown(), ["a1", "a2", "dev@box::r1"]);

  // Maximized, one covers the others of its workspace, seen from any other one.
  app.state().setFullTile("ws-a", "a1");
  assert.deepEqual([cover("a1"), cover("a2"), cover("dev@box::r1")], [undefined, "a1", "a1"]);
  assert.equal(out("a2"), null);
  // All has a maximized tile of its own.
  app.state().setWorkspace(app.ALL_WORKSPACE_ID);
  assert.equal(cover("a2"), undefined);
  app.state().setFullTile(app.ALL_WORKSPACE_ID, "b1");
  assert.equal(cover("a2"), "b1");
  app.state().setWorkspace("ws-a");

  app.state().hideTile("a2");
  assert.equal(out("a2"), "hidden");
  assert.equal(cover("a2"), undefined, "hidden, not behind another");
  app.state().unhideTile("a2");

  // A session on a disabled device leaves the grid, and covers nothing there.
  app.state().setFullTile("ws-a", "dev@box::r1");
  app.state().setDeviceDisabled("box", true);
  assert.equal(out("dev@box::r1"), "device-off");
  assert.deepEqual(shown(), ["a1", "a2"]);
  assert.equal(cover("a1"), undefined);
  app.state().setWorkspace("ws-b");
  app.state().setWorkspace("ws-a");
  assert.notEqual(app.state().activeId, "dev@box::r1", "never active where it does not show");

  app.state().detachTile("a1");
  assert.equal(out("a1"), "own-window");
  assert.deepEqual(shown(), ["a2"]);
});

test("an import is validated: other files are refused and bad entries dropped", async (t) => {
  const app = await loadApp(t, seed);
  const parse = (value) => app.parseWorkspaces(typeof value === "string" ? value : JSON.stringify(value), () => "id", 1);
  for (const value of ["not json", "null", {}, { format: "pzzacode.workspaces", version: 2, workspaces: [] }]) assert.throws(() => parse(value), /not workspaces exported/);
  assert.throws(() => parse({ format: "pzzacode.workspace-snapshot", version: 1 }), /single snapshot/);
  assert.throws(() => parse({ format: "pzzacode.workspaces", version: 1, workspaces: [{ name: " " }, 3] }), /no workspaces/);
  assert.deepEqual(parse({ format: "pzzacode.workspaces", version: 1, workspaces: [{ name: "A\nB", icon: "<x>", color: "url(x)", hidden: "yes", columns: 99, snapshots: [{ name: "x" }] }] }),
    [{ name: "A B", snapshots: [] }]);
});

test("a session closed while hidden shows when it is opened again", async (t) => {
  const app = await loadApp(t, { "pzza.workspaces": [{ id: "a", name: "A" }], "pzza.tiles": [{ id: "box::api", name: "api", session: "api", host: "box" }] });
  app.state().hideTile("box::api");
  app.state().closeTile("box::api");
  app.state().openSession("api", undefined, "box");
  assert.deepEqual(app.state().hiddenTiles, []);
  assert.deepEqual(app.saved("pzza.hidden"), []);
});

test("closing the active tile activates only a tile on screen", async (t) => {
  const app = await loadApp(t, {
    "pzza.workspaces": [{ id: "a", name: "A" }, { id: "b", name: "B" }], "pzza.sessionWs": { one: "a", two: "a", tucked: "a", far: "b" },
    "pzza.tiles": ["one", "two", "tucked", "far"].map((id) => ({ id, name: id })), "pzza.hidden": ["tucked"],
  });
  app.state().setWorkspace("a");
  app.state().setActive("one");
  app.state().closeTile("one");
  assert.equal(app.state().activeId, "two");
  app.state().closeTile("two");
  assert.equal(app.state().activeId, null);
});

test("sessions open by themselves on a first run, not after every tile was closed", async (t) => {
  const real = globalThis.fetch;
  t.after(() => { globalThis.fetch = real; });
  globalThis.fetch = async (url) => Response.json(String(url).includes("/sessions") ? [{ name: "work" }] : []);
  const cleared = await loadApp(t, { "pzza.tiles": [] });
  await cleared.state().loadSessions();
  assert.deepEqual(cleared.state().tiles, []);
  const fresh = await loadApp(t, {});
  await fresh.state().loadSessions();
  assert.deepEqual(fresh.state().tiles.map((tile) => tile.id), ["work"]);
});
