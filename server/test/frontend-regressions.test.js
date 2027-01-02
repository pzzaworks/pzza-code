import assert from "node:assert/strict";
import test from "node:test";
import { build } from "esbuild";

// Regressions of the app's own modules, bundled and run as they are. Only
// what needs a page or a device is replaced: the modules a test names in
// `stubs`, and with `hooks` React, by a stub that runs effects at once and
// hands back their cleanups.
const REACT = `
  const page = globalThis.__page;
  export const useRef = (value) => ({ current: value });
  export const useState = (value) => [typeof value === "function" ? value() : value, () => {}];
  export const useEffect = (run) => { const stop = run(); if (stop) page.cleanups.push(stop); };
  export const useLayoutEffect = useEffect;
  export const useCallback = (run) => run;
  export const useMemo = (run) => run();
  export const useSyncExternalStore = (subscribe, read) => { page.subscribe = subscribe; return read(); };
  export const useDebugValue = () => {};
  export const useId = () => "id";
  export const createPortal = (node) => node;
  export const Fragment = "fragment";
  export const memo = (component) => component;
  export const forwardRef = memo;
  export const createElement = (type, props) => ({ type, props });
  export const createContext = (value) => ({ value });
  export const useContext = (context) => context.value;
  export const jsx = (type, props) => ({ type, props });
  export const jsxs = jsx;
  export default { memo, forwardRef, createElement, createContext, useContext, useRef, useState, useEffect, useLayoutEffect, useCallback, useMemo, useSyncExternalStore, useDebugValue };
`;

async function load(t, contents, { hooks = false, stubs = {}, storage = {} } = {}) {
  const page = Object.assign(new EventTarget(), { cleanups: [], classes: new Set() });
  const saved = new Map(Object.entries(storage).map(([key, value]) => [key, JSON.stringify(value)]));
  const values = {
    __page: page, window: page, self: page,
    navigator: { platform: "MacIntel", userAgent: "" },
    document: Object.assign(new EventTarget(), {
      visibilityState: "visible", hidden: false, body: {},
      documentElement: { classList: { add: (name) => page.classes.add(name), remove: (...names) => names.forEach((name) => page.classes.delete(name)) } },
    }),
    localStorage: { getItem: (key) => saved.get(key) ?? null, setItem: (key, value) => saved.set(key, value), removeItem: (key) => saved.delete(key) },
  };
  const before = new Map(Object.keys(values).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  t.after(() => {
    for (const [key, descriptor] of before) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  });
  for (const [key, value] of Object.entries(values)) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  const stub = {
    name: "stub",
    setup(bundle) {
      if (hooks) bundle.onResolve({ filter: /^react(-dom|\/jsx-runtime)?$/ }, () => ({ path: "react", namespace: "stub" }));
      bundle.onResolve({ filter: /^\.{1,2}\// }, ({ path }) => {
        const name = Object.keys(stubs).find((item) => path.endsWith(`/${item}`));
        return name ? { path: name, namespace: "stub" } : undefined;
      });
      bundle.onResolve({ filter: /^[@a-z]/ }, ({ path }) => (Object.hasOwn(stubs, path) ? { path, namespace: "stub" } : undefined));
      bundle.onLoad({ filter: /.*/, namespace: "stub" }, ({ path }) => ({ contents: path === "react" ? REACT : stubs[path], loader: "js", resolveDir: process.cwd() }));
    },
  };
  const built = await build({
    stdin: { contents, resolveDir: process.cwd(), loader: "ts" }, plugins: [stub], jsx: "automatic",
    bundle: true, write: false, format: "esm", platform: "node", logLevel: "silent", loader: { ".css": "empty", ".svg": "empty", ".png": "empty" },
  });
  // A fresh copy per test: the same text would share one module and its state.
  const code = `${built.outputFiles[0].text}\n// ${t.name}`;
  const app = await import(`data:text/javascript;base64,${Buffer.from(code).toString("base64")}`);
  return { ...app, page, saved: (key) => JSON.parse(saved.get(key) ?? "null") };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

test("a snapshot of a workspace with automatic columns puts its layout back", async (t) => {
  const app = await load(t, `
    export { useStore } from "./src/state/store.ts";
    export { saveWorkspaceSnapshot, relaunchWorkspaceSnapshot, useWorkspaceSnapshots } from "./src/state/workspaceSnapshots.ts";
    export { parseSnapshots } from "./src/workspaceSnapshots.ts";
  `, { storage: {
    "pzza.workspaces": [{ id: "ws-a", name: "Work" }],
    "pzza.tiles": [{ id: "a1", name: "a1", cwd: "/tmp" }, { id: "a2", name: "a2", cwd: "/tmp" }],
    "pzza.sessionWs": { a1: "ws-a", a2: "ws-a" },
    "pzza.tileTitles": { a1: "Server" },
  } });
  const state = () => app.useStore.getState();
  assert.equal(state().workspaceColumns["ws-a"] ?? state().defaultColumns, 0, "automatic is the default");
  const snapshot = app.saveWorkspaceSnapshot("ws-a", "Before");
  assert.deepEqual(app.parseSnapshots(JSON.parse(JSON.stringify([snapshot]))).map((item) => item.columns), [0], "kept across a restart");

  state().reorderTile("a2", "a1");
  state().hideTile("a1");
  app.useStore.setState({ tileTitles: {}, workspaceColumns: { "ws-a": 3 } });
  await app.relaunchWorkspaceSnapshot(snapshot.id);
  assert.deepEqual(state().tiles.map((tile) => tile.id), ["a1", "a2"]);
  assert.deepEqual(state().hiddenTiles, []);
  assert.equal(state().tileTitles.a1, "Server");
  assert.equal(state().workspaceColumns["ws-a"], 0);
});

test("live device stats show no error when a view asks again while a reading runs", async (t) => {
  const requests = [];
  globalThis.__stats = (signal) => new Promise((resolve, reject) => {
    requests.push({ signal, resolve });
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
  t.after(() => { delete globalThis.__stats; });
  const app = await load(t, `export { useDeviceStats, prefetchDeviceStats, deviceStatsSnapshot } from "./src/state/deviceStats.ts";`, {
    hooks: true, stubs: { serverApi: "export const fetchDeviceStats = (host, signal) => globalThis.__stats(signal);" },
  });
  t.after(() => app.page.cleanups.splice(0).forEach((stop) => stop()));
  app.useDeviceStats("box", "box", true, 60_000);
  assert.equal(requests.length, 1);
  // Another interval: the view leaves and comes back in one go.
  app.page.cleanups.splice(0).forEach((stop) => stop());
  app.useDeviceStats("box", "box", true, 30_000);
  await settle();
  assert.equal(requests.length, 2);
  assert.equal(app.deviceStatsSnapshot("box").error, null);
  assert.equal(app.deviceStatsSnapshot("box").loading, true);

  // A menu that opened on a warm-up request and closed again.
  app.prefetchDeviceStats("other");
  app.useDeviceStats("other", "other", true, 30_000);
  app.page.cleanups.pop()();
  await settle();
  assert.equal(app.deviceStatsSnapshot("other").error, null);
});

test("a resize handle that goes away mid-drag gives the pointer back", async (t) => {
  const app = await load(t, `
    export { TileResizeHandles } from "./src/grid/TileResizeHandles.tsx";
    export { SplitHandle } from "./src/ui/SplitHandle.tsx";
  `, { hooks: true });
  const before = Object.getOwnPropertyDescriptor(globalThis, "HTMLElement");
  t.after(() => { if (before) Object.defineProperty(globalThis, "HTMLElement", before); else delete globalThis.HTMLElement; });
  globalThis.HTMLElement = class { getBoundingClientRect() { return { left: 0, top: 0, right: 10, bottom: 10 }; } };
  const press = {
    button: 0, pointerId: 1, clientX: 5, clientY: 5, preventDefault() {}, stopPropagation() {},
    currentTarget: { closest: () => new HTMLElement(), setPointerCapture() {} },
  };
  const grips = app.TileResizeHandles({ span: { c: 1, r: 1 }, columns: 2, resizer: () => () => null, onCommit() {}, onReset() {} });
  grips.props.children[0].props.onPointerDown(press);
  assert.deepEqual([...app.page.classes], ["is-resizing-x"]);
  app.page.cleanups.splice(0).forEach((stop) => stop());
  assert.deepEqual([...app.page.classes], []);

  const divider = app.SplitHandle({ axis: "y", className: "", label: "", step: 1, read: () => 1, fromPointer: () => 1, clamp: (size) => size, preview() {}, commit() {} });
  divider.props.onPointerDown(press);
  assert.deepEqual([...app.page.classes], ["is-resizing-y"]);
  app.page.cleanups.splice(0).forEach((stop) => stop());
  assert.deepEqual([...app.page.classes], []);
});

test("auto compact stays on for a renamed session", async (t) => {
  const app = await load(t, `export { useStore } from "./src/state/store.ts"; export { autoCompactKey } from "./src/grid/TileAgentUsage.tsx";`, { storage: {
    "pzza.workspaces": [{ id: "ws-a", name: "Work" }],
    "pzza.tiles": [{ id: "api", name: "api" }, { id: "box::api", name: "api", host: "box" }],
  } });
  const state = () => app.useStore.getState();
  state().setTileUsageAutoCompact(app.autoCompactKey("", "api", "%1", "claude"), 70);
  state().setTileUsageAutoCompact(app.autoCompactKey("box", "api", "%1", "claude"), 60);
  state().renameSessionTiles("", "api", "backend");
  const expected = { [app.autoCompactKey("", "backend", "%1", "claude")]: 70, [app.autoCompactKey("box", "api", "%1", "claude")]: 60 };
  assert.deepEqual(state().tileUsageAutoCompact, expected);
  assert.deepEqual(app.saved("pzza.tileUsage.autoCompact"), expected);
});

test("typing in one device's session does not hide work in another's of the same name", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_000_000 });
  let activity = 1;
  globalThis.__activity = () => [{ session: "main", window: 0, activity: activity++, command: "agent" }];
  t.after(() => { delete globalThis.__activity; });
  const app = await load(t, `export { noteSessionInput, useOutputMoving } from "./src/tasks/outputActivity.ts";`, {
    hooks: true, stubs: { outputActivityCache: "export const OUTPUT_ACTIVITY_SHARE_MS = 0; export const readPaneOutputActivity = async () => globalThis.__activity();" },
  });
  const moving = (host) => app.useOutputMoving(host, "main", undefined, true);
  const stops = ["", "box"].map((host) => { moving(host); return app.page.subscribe(() => {}); });
  t.after(() => stops.forEach((stop) => stop()));
  await settle();
  for (let round = 0; round < 3; round++) {
    app.noteSessionInput("", "main", "a");
    t.mock.timers.tick(4000);
    await settle();
  }
  assert.equal(moving(""), false, "the echo of typing is no work");
  assert.equal(moving("box"), true);
});

test("a chain stopped while its next step starts stays stopped", async (t) => {
  let started;
  globalThis.__launch = () => new Promise((resolve) => { started = resolve; });
  t.after(() => { delete globalThis.__launch; });
  const agent = { id: "claude", mode: "default" };
  const step = (id, role, status) => ({ id, role, agent, status });
  const app = await load(t, `export { useTasks } from "./src/tasks/taskStore.ts"; export { continueChain, stopChain } from "./src/tasks/taskChain.ts";`, {
    stubs: { sessionActions: "export const creationIdle = async () => {}; export const enqueueLaunch = (run) => run(); export const createSessionInApp = () => globalThis.__launch();" },
    storage: { "pzza.tasks.v1": { tasks: [{
      id: "t1", title: "Task", prompt: "Do it", slug: "task", deviceId: "this-mac", host: "", repo: "/tmp/repo", base: "main", workspaceId: "ws-a", createdAt: 1, mode: "chain",
      candidates: [{ id: "c1", agent, launch: "started", session: "task", tileId: "task", worktree: "/tmp/repo-task", branch: "pzza/task", promptDelivery: "command", startedAt: 1, copied: [] }],
      chain: { preset: "custom", state: "running", steps: [step("s1", "plan", "running"), step("s2", "build", "waiting"), step("s3", "fix", "waiting")] },
    }] } },
  });
  const chain = () => app.useTasks.getState().tasks[0].chain;
  const going = app.continueChain("t1", 0, "done");
  await settle();
  assert.equal(chain().handoff?.kind, "launch");
  app.stopChain("t1");
  started("task-s2-claude");
  await going;
  assert.equal(chain().state, "stopped");
  assert.deepEqual(chain().steps.map((item) => item.status), ["done", "done", "skipped"]);
  // Its session is known, so discarding the task closes it too.
  assert.equal(chain().steps[1].session, "task-s2-claude");
  assert.equal(chain().handoff, undefined);
});

test("a task that can start is still there after a restart", async (t) => {
  const app = await load(t, `export { newTaskProblem } from "./src/tasks/taskActions.ts"; export { readTask } from "./src/tasks/taskStore.ts";`);
  const agent = { id: "claude", mode: "default" };
  const problem = (prompt) => app.newTaskProblem({ title: "", prompt, deviceId: "this-mac", repo: "/tmp/repo", base: "main", agents: [agent] });
  const kept = (prompt) => app.readTask({
    id: "t1", title: "Task", prompt, slug: "task", deviceId: "this-mac", host: "", repo: "/tmp/repo", base: "main", workspaceId: "ws-a", createdAt: 1,
    candidates: [{ id: "c1", agent, launch: "started", session: "task", tileId: "task", worktree: "/tmp/w", branch: "pzza/task", promptDelivery: "command", startedAt: 1, copied: [] }],
  }) !== null;
  // Written for a parallel batch, which has no limit of its own, then started as one task.
  const long = Array.from({ length: 400 }, () => "Check it").join("\n\n\n");
  assert.ok(long.length > 4000 && long.replace(/\n+/g, " ").length <= 4000);
  assert.equal(kept(long), false);
  assert.match(problem(long), /at most 4000 characters/);
  const fits = Array.from({ length: 100 }, () => "Check it").join("\n\n\n");
  assert.equal(problem(fits), null);
  assert.equal(kept(fits), true);
});

test("a tile that appears while a slow device reads Git leaves the first tile's folder due", async (t) => {
  const requests = [];
  globalThis.__git = (paths, signal) => new Promise((resolve, reject) => {
    requests.push({ paths, resolve });
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
  t.after(() => { delete globalThis.__git; });
  const app = await load(t, `export { useGitStatus } from "./src/grid/gitStatus.ts";`, {
    hooks: true, stubs: { serverApi: "export const fetchGitStatus = (host, paths, signal) => globalThis.__git(paths, signal);" },
  });
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const show = (path) => {
    app.useGitStatus("box", path, "visible");
    return app.page.subscribe(() => {});
  };
  const stops = [show("/a")];
  t.mock.timers.tick(100);
  assert.deepEqual(requests.map((request) => request.paths), [["/a"]]);
  stops.push(show("/b"));
  t.mock.timers.tick(100);
  assert.deepEqual(requests[1].paths.toSorted(), ["/a", "/b"], "the read of /a was cut short, so it is asked again");
  stops.forEach((stop) => stop());
});

test("reading a checkout's pull request again keeps each folder inside it on its own", async (t) => {
  const asked = [];
  globalThis.__remote = async (path) => { asked.push(path); return { page: path }; };
  t.after(() => { delete globalThis.__remote; });
  const app = await load(t, `export { useGitRemote, refreshGitRemote } from "./src/grid/gitRemote.ts";`, {
    hooks: true, stubs: {
      serverApi: "export const fetchGitRemote = (host, path) => globalThis.__remote(path); export const fetchGitCiFailures = () => {};",
      broadcast: "export const broadcastLine = () => {};",
    },
  });
  const worktree = "/repo/.worktrees/fix";
  const read = () => app.useGitRemote("", worktree, "fix", true);
  read();
  const stop = app.page.subscribe(() => {});
  t.after(() => stop());
  await settle();
  app.refreshGitRemote("", "/repo");
  await settle();
  assert.deepEqual(asked, [worktree, worktree]);
  assert.deepEqual(read(), { page: worktree }, "never the main checkout's branch");
});

test("a new session is named after its folder, its agent or the terminal, never after a running one", async (t) => {
  const { suggestedSessionName: name } = await load(t, `export { suggestedSessionName } from "./src/sessionNames.ts";`);
  assert.equal(name({ folder: "/Users/dev/web-shop", agent: "Codex", taken: [] }), "web-shop");
  assert.equal(name({ folder: "/Users/dev/web-shop/", agent: "Codex", taken: ["web-shop", "web-shop 2"] }), "web-shop 3");
  assert.equal(name({ folder: "/srv/çalışma.app", taken: [] }), "cal-sma-app");
  assert.equal(name({ folder: "/srv/日本", agent: "Claude Code", taken: [] }), "Claude Code");
  assert.equal(name({ taken: ["terminal"] }), "terminal 2");
  assert.equal(name({ folder: "/srv/pzza-v-1", taken: [] }), "v-1");
  assert.equal(name({ folder: `/srv/${"a".repeat(255)}`, taken: [] }).length, 124);
});

// A terminal tile opened on a page that has only what the tile touches.
// `focused` is what has the keyboard when it opens.
async function openTerminal(t, { active = true, focused = null, copyOnSelect = false } = {}) {
  const terminal = { focused: 0, selection: "", selected: [], typed: [], pasted: [], csi: new Map(), options: null, sightings: [] };
  globalThis.__terminal = terminal;
  const added = { requestAnimationFrame: () => 0, cancelAnimationFrame() {}, ResizeObserver: class { observe() {} disconnect() {} }, IntersectionObserver: class { constructor(report) { terminal.sightings.push(report); } observe() {} disconnect() {} } };
  const before = new Map(Object.keys(added).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  Object.assign(globalThis, added);
  let app;
  // Before `load` takes its page away.
  t.after(() => {
    app?.page.cleanups.splice(0).forEach((stop) => stop());
    for (const [key, descriptor] of before) if (descriptor) Object.defineProperty(globalThis, key, descriptor); else delete globalThis[key];
    delete globalThis.__terminal;
  });
  app = await load(t, `export { Terminal } from "./src/terminal/Terminal.tsx"; export { useStore } from "./src/state/store.ts"; export { broadcastLine } from "./src/terminal/broadcast.ts"; export { initTerminalAppControlHandlers } from "./src/appControlTerminal.ts"; export { executeAppControlRuntime } from "./src/appControlRuntime.ts";`, { hooks: true, stubs: {
    permissionForeground: "export const paneForeground = async () => { const { foreground, asked } = globalThis.__terminal; asked?.(); if (!foreground) throw new Error('unreachable'); return foreground; };",
    "@xterm/xterm": `
      const page = globalThis.__terminal;
      const own = { cols: 80, rows: 24, options: {}, unicode: {}, modes: { bracketedPasteMode: true }, element: null, textarea: null,
        buffer: { active: { baseY: 0, cursorY: 0, length: 0, getLine() {} }, onBufferChange: () => ({ dispose() {} }) },
        parser: { registerOscHandler: () => ({ dispose() {} }), registerCsiHandler: (id, run) => { page.csi.set((id.prefix ?? "") + (id.intermediates ?? "") + id.final, run); return { dispose() {} }; } },
        focus() { page.focused++; }, input(data) { page.typed.push(data); }, paste(text) { page.pasted.push(text); }, write(data, done) { done?.(); }, getSelection: () => page.selection, getSelectionPosition() {}, hasSelection: () => !!page.selection,
        onSelectionChange(run) { page.selected.push(run); return { dispose() {} }; } };
      export class Terminal { constructor(options) { page.options = options; return new Proxy(own, { get: (target, key) => (key in target ? target[key] : () => ({ dispose() {} })) }); } }`,
    "@xterm/addon-fit": "export class FitAddon { proposeDimensions() {} fit() {} }",
    "@xterm/addon-search": "export class SearchAddon { onDidChangeResults() { return { dispose() {} }; } }",
    "@xterm/addon-webgl": "export class WebglAddon { onContextLoss() {} dispose() {} }",
    "@xterm/addon-unicode11": "export class Unicode11Addon {}",
    wsPty: "export const openWsPty = (...args) => { globalThis.__terminal.drop = () => args[6](1006); return { ready: () => true, write() {}, resize() {}, close() {} }; };",
  } });
  const copied = [];
  Object.assign(document, { activeElement: focused, hasFocus: () => true });
  navigator.clipboard = { writeText: async (text) => { copied.push(text); } };
  app.useStore.setState({ copyOnSelect });
  const surface = Object.assign(new EventTarget(), { contains: () => false, closest: () => null, querySelector: () => null, getClientRects: () => [] });
  app.Terminal({ tileId: "main", name: "main", cmd: "sh", args: [], active }).props.ref.current = surface;
  await settle();
  return { terminal, surface, copied, page: app.page, useStore: app.useStore, broadcastLine: app.broadcastLine, tools: { init: app.initTerminalAppControlHandlers, run: app.executeAppControlRuntime } };
}

test("several lines are not submitted to a shell, even one that takes a bracketed paste", async (t) => {
  const { terminal, broadcastLine } = await openTerminal(t);
  const send = async (text) => (await broadcastLine(["main"], text, { multiline: true }))[0].error;
  terminal.foreground = { agent: undefined, panes: 1, shell: true };
  assert.match(await send("one\ntwo"), /a shell would run each line/);
  terminal.foreground = null;
  assert.match(await send("one\ntwo"), /could not check what runs/);
  // A program that reads pasted lines one by one would answer each of them.
  terminal.foreground = { agent: "aider", shell: false, paste: false };
  assert.match(await send("one\ntwo"), /one line at a time/);
  // One line, or an agent in front, gets past that check.
  for (const [foreground, text] of [[{ shell: true }, "one"], [{ agent: "claude", shell: false }, "one\ntwo"]]) {
    terminal.foreground = foreground;
    assert.doesNotMatch(await send(text) ?? "", /each line|could not check/);
  }
});

test("what an agent pastes goes in as lines only where the program takes them as one message", async (t) => {
  const { terminal, tools } = await openTerminal(t);
  const stop = tools.init();
  const DataTransferBefore = globalThis.DataTransfer;
  globalThis.DataTransfer = class { items = []; text = ""; setData(_type, text) { this.text = text; } getData(type) { return type === "text" ? this.text : ""; } };
  try {
    // The stand-in terminal echoes nothing, so every paste ends in "did not accept"; what reached it counts.
    const paste = (action, text) => {
      terminal.pasted.length = 0;
      navigator.clipboard = { readText: async () => text };
      return Promise.resolve(tools.run(action, { tileId: "main", ...(action === "terminal_paste" ? { text } : {}) })).then(() => "", (error) => error.message);
    };
    for (const action of ["terminal_paste", "terminal_paste_clipboard"]) {
      terminal.foreground = { shell: false, paste: false };
      assert.match(await paste(action, "one\ntwo"), /one line at a time/);
      assert.deepEqual(terminal.pasted, [], action);
      await paste(action, "one");
      assert.deepEqual(terminal.pasted, ["one"], action);
      terminal.foreground = { shell: false, paste: true };
      await paste(action, "one\ntwo");
      assert.deepEqual(terminal.pasted, ["one\ntwo"], action);
    }
    // The connection went while the check ran: the text is not for the next one.
    terminal.asked = () => terminal.drop();
    assert.match(await paste("terminal_paste", "one\ntwo"), /not connected to the same attachment/);
    assert.deepEqual(terminal.pasted, []);
  } finally {
    stop();
    if (DataTransferBefore) globalThis.DataTransfer = DataTransferBefore; else delete globalThis.DataTransfer;
  }
});

test("a paste is read at once, and text that comes with a picture of itself stays text", async (t) => {
  const { terminal, surface } = await openTerminal(t);
  const before = globalThis.DOMParser;
  globalThis.DOMParser = class { parseFromString(html) { return { body: { querySelectorAll: () => [], textContent: html.replace(/<[^>]*>/g, "") } }; } };
  t.after(() => { if (before) globalThis.DOMParser = before; else delete globalThis.DOMParser; });
  const picture = { type: "image/png", getAsFile: () => null };
  const paste = (data, items = []) => {
    let over = false;
    surface.dispatchEvent(Object.assign(new Event("paste"), { clipboardData: { items: [{ type: "text/plain" }, ...items], getData: (type) => (over ? "" : data[type === "text" ? "text/plain" : type] ?? "") } }));
    over = true;
  };
  paste({ "text/plain": "first" });
  paste({ "text/plain": "a b", "text/html": "<td>a</td><td>b</td>" }, [picture]);
  await settle();
  assert.deepEqual(terminal.pasted, ["first", "a b"]);
});

test("a new tile that opens as the active one takes the keyboard, but not from a field in use", async (t) => {
  const focus = (...selectors) => ({ closest: (wanted) => (selectors.some((selector) => wanted.includes(selector)) ? {} : null) });
  await t.test("nothing else has it", async (t) => assert.equal((await openTerminal(t)).terminal.focused, 1));
  await t.test("another terminal has it", async (t) => assert.equal((await openTerminal(t, { focused: focus("textarea", ".xterm") })).terminal.focused, 1));
  await t.test("a text field has it", async (t) => assert.equal((await openTerminal(t, { focused: focus("input") })).terminal.focused, 0));
  await t.test("another tile is active", async (t) => assert.equal((await openTerminal(t, { active: false })).terminal.focused, 0));
});

test("a tile seen going out of view and back at once counts as on screen", async (t) => {
  const { terminal, useStore } = await openTerminal(t);
  const [report] = terminal.sightings;
  report([{ isIntersecting: false }, { isIntersecting: true }]);
  assert.equal(useStore.getState().tileObserved.main, true);
  report([{ isIntersecting: true }, { isIntersecting: false }]);
  assert.equal(useStore.getState().tileObserved.main, false);
});

// Without these two answers tmux holds every Escape for half a second
// (pane-mode.test.js has the other half, with a real tmux).
test("a tile tells tmux its name and its size in pixels", async (t) => {
  const { terminal } = await openTerminal(t);
  assert.equal(terminal.options.windowOptions.getWinSizePixels, true);
  assert.equal(terminal.csi.get(">q")([0]), true);
  assert.deepEqual(terminal.typed, ["\x1bP>|PzzaCode\x1b\\"]);
  assert.equal(terminal.csi.get(">q")([1]), false, "only the name query is answered");
});

test("a selection the window lost sight of is not copied by a later click elsewhere", async (t) => {
  const { terminal, surface, copied, page } = await openTerminal(t, { copyOnSelect: true });
  const press = () => surface.dispatchEvent(Object.assign(new Event("mousedown"), { button: 0 }));
  const select = (text) => { terminal.selection = text; terminal.selected.forEach((run) => run()); };
  press();
  select("kept");
  page.dispatchEvent(new Event("mouseup"));
  assert.deepEqual(copied, ["kept"]);
  // The button is let go in another app: this window never hears of it.
  press();
  select("half");
  page.dispatchEvent(new Event("blur"));
  page.dispatchEvent(new Event("mouseup"));
  await settle();
  assert.deepEqual(copied, ["kept"]);
});

test("a session made in the New session form has the keyboard once the form is closed", async (t) => {
  const steps = [];
  const store = {};
  globalThis.__form = { steps, create: async () => { store.useStore.setState({ activeId: "session-1" }); return "session-1"; } };
  const frame = Object.getOwnPropertyDescriptor(globalThis, "requestAnimationFrame");
  globalThis.requestAnimationFrame = (run) => setImmediate(run);
  t.after(() => { delete globalThis.__form; if (frame) Object.defineProperty(globalThis, "requestAnimationFrame", frame); else delete globalThis.requestAnimationFrame; });
  Object.assign(store, await load(t, `export { SessionMenu } from "./src/panels/SessionMenu.tsx"; export { useStore } from "./src/state/store.ts";`, { hooks: true, stubs: {
    sessionActions: "export const createSessionInApp = () => globalThis.__form.create(); export const sessionNamesInUse = async () => new Set(); export const useSessionCreation = () => null;",
    broadcast: "export const focusTileTerminal = (id) => globalThis.__form.steps.push(id);",
    AccountSelect: "export const AccountSelect = () => null;", PathField: "export const PathField = () => null;", Select: "export const Select = () => null;",
    folderDrop: "export const usePathDrag = () => false;",
  } }));
  const find = (node, test) => (Array.isArray(node) ? node.map((item) => find(item, test)).find(Boolean) : !node?.props ? undefined : test(node.props) ? node : find(node.props.children, test));
  const form = store.SessionMenu({ close: () => steps.push("closed") });
  // The form gives the keyboard back to what had it before, often another terminal.
  find(form, (props) => props.className?.includes("ns-create")).props.onClick();
  for (let round = 0; round < 5; round++) await settle();
  assert.deepEqual(steps, ["closed", "session-1"]);
});

test("an older session list never replaces a newer one", async (t) => {
  const answers = [];
  globalThis.__sessions = () => new Promise((resolve) => answers.push((...names) => resolve(names.map((name) => ({ name })))));
  t.after(() => { delete globalThis.__sessions; });
  const app = await load(t, `export { useStore } from "./src/state/store.ts";`, {
    stubs: { serverApi: "export * from './src/serverApi.ts'; export const fetchSessions = () => globalThis.__sessions(); export const fetchWindows = async () => [];" },
    storage: { "pzza.tiles": [] },
  });
  const state = () => app.useStore.getState();
  const names = () => state().allSessions.map((session) => session.name);
  const older = state().loadSessions();
  const newer = state().loadSessions();
  answers[1]("main", "new");
  await newer;
  assert.deepEqual(names(), ["main", "new"]);
  assert.equal(state().refreshing, false);
  answers[0]("main");
  await older;
  assert.deepEqual(names(), ["main", "new"]);

  // In order, both count, and the refresh lasts until the last one is in.
  const first = state().loadSessions();
  const second = state().loadSessions();
  answers[2]("one");
  await first;
  assert.deepEqual([names(), state().refreshing], [["one"], true]);
  answers[3]("two");
  await second;
  assert.deepEqual([names(), state().refreshing], [["two"], false]);
});

test("a device that does not answer holds back no other device's session guard", async (t) => {
  const asked = [];
  globalThis.__layout = (host) => { asked.push(host); return host === "hung" ? new Promise(() => {}) : Promise.resolve({ boot: "b1", sessions: [] }); };
  t.after(() => { delete globalThis.__layout; });
  const app = await load(t, `export { startRemoteSessionGuard } from "./src/state/remoteSessions.ts";`, {
    stubs: { serverApi: "export * from './src/serverApi.ts'; export const fetchSessionLayout = (host) => globalThis.__layout(host); export const fetchSessionActivity = async () => []; export const restoreDeviceSessions = async () => ({});" },
    storage: { "pzza.devices": [{ id: "a", name: "Hung", host: "hung" }, { id: "b", name: "Box", host: "box" }] },
  });
  t.mock.timers.enable({ apis: ["setInterval"] });
  const stop = app.startRemoteSessionGuard(1000);
  await settle();
  assert.deepEqual(asked, ["hung", "box"]);
  // Later rounds too: only the device still being read is left out.
  t.mock.timers.tick(1000);
  await settle();
  assert.deepEqual(asked, ["hung", "box", "box"]);
  assert.deepEqual(Object.keys(app.saved("pzza.remote.sessions.v1")), ["box"]);
  stop();
});

test("a tile on another device works in that device's folder, not in a same-named session's here", async (t) => {
  let path = "/srv/app";
  globalThis.__layout = async () => ({ boot: "b1", sessions: [{ name: "api", windows: [{ index: 0, path }] }] });
  t.after(() => { delete globalThis.__layout; });
  const app = await load(t, `export { startRemoteSessionGuard } from "./src/state/remoteSessions.ts"; export { useRemoteFolders } from "./src/state/sessionFolders.ts"; export { tileGitTarget } from "./src/tileGit.ts"; export { useStore } from "./src/state/store.ts";`, {
    stubs: { serverApi: "export * from './src/serverApi.ts'; export const fetchSessionLayout = () => globalThis.__layout(); export const fetchSessionActivity = async () => [{ session: 'api', window: 0, active: true, command: 'zsh' }]; export const restoreDeviceSessions = async () => ({});" },
    storage: { "pzza.devices": [{ id: "b", name: "Box", host: "box" }], "pzza.tiles": [{ id: "api", name: "api" }, { id: "box::api", name: "api", session: "api", host: "box" }] },
  });
  app.useStore.setState({ allSessions: [{ name: "api", path: "/Users/dev/api" }] });
  assert.equal(app.tileGitTarget("box::api"), null, "not known until the device has answered");
  t.mock.timers.enable({ apis: ["setInterval"] });
  const stop = app.startRemoteSessionGuard(1000);
  await settle();
  assert.deepEqual(app.tileGitTarget("box::api"), { tileId: "box::api", host: "box", folder: "/srv/app" });
  assert.equal(app.tileGitTarget("api").folder, "/Users/dev/api");
  // The same answer again changes nothing; a cd over there is followed.
  const before = app.useRemoteFolders.getState().folders;
  t.mock.timers.tick(1000);
  await settle();
  assert.equal(app.useRemoteFolders.getState().folders, before);
  path = "/srv/app/web";
  t.mock.timers.tick(1000);
  await settle();
  assert.equal(app.tileGitTarget("box::api").folder, "/srv/app/web");
  stop();
});

test("a conversation resumed in a tile starts in its own folder, also right after a cd", async (t) => {
  const calls = globalThis.__calls = { path: "/repo", typed: [] };
  t.after(() => { delete globalThis.__calls; });
  const app = await load(t, `export { resumeInTile } from "./src/state/agentSessions.ts"; export { useStore } from "./src/state/store.ts";`, {
    stubs: {
      serverApi: "export * from './src/serverApi.ts'; export const fetchSessionPath = async () => globalThis.__calls.path;",
      LiveSessionIcon: "export const runningAgent = () => undefined; export const sessionAtShell = () => true; export const rowAgent = () => undefined; export const LiveSessionIcon = () => null;",
      appControl: "export const runLocalAppCommand = async (action, args) => { if (action === 'terminal_input') globalThis.__calls.typed.push(args.text); };",
    },
    storage: { "pzza.tiles": [{ id: "main", name: "main" }] },
  });
  app.useStore.setState({ allSessions: [{ name: "main", path: "/repo" }] });
  const resume = (row) => app.resumeInTile({ tileId: "main", host: "", confirm: false, row: { id: "0b6f2f0e-1111-4222-8333-444455556666", agent: "claude", cwd: "/repo", title: "Fix", lastAt: 1, resume: "id", ...row } });
  await resume({});
  calls.path = "/tmp";
  await resume({});
  // Unknown right now: what the app last listed.
  calls.path = "";
  await resume({});
  assert.deepEqual(calls.typed.map((text) => /^cd \S*repo\S* &&/.test(text)), [false, true, false], calls.typed.join("\n"));
});

test("a terminal search for an agent masks a secret before shortening its line", async (t) => {
  const app = await load(t, `export { initWorkflowAppControlHandlers } from "./src/appControlWorkflow.ts"; export { executeAppControlRuntime } from "./src/appControlRuntime.ts"; export { registerSearchTarget } from "./src/terminal/terminalSearch.ts";`, {
    storage: { "pzza.tiles": [{ id: "main", name: "main" }] },
  });
  t.after(app.initWorkflowAppControlHandlers());
  const secret = "hunter2-is-not-it";
  const text = `push ${"word ".repeat(32)}https://dev:${secret}${"x".repeat(30)}@example.com/repo.git`;
  t.after(app.registerSearchTarget("main", { lines: async () => [{ text, row: 0, starts: [0] }], reveal: () => true }));
  const { tiles } = await app.executeAppControlRuntime("search_terminals", { query: "push" });
  assert.equal(tiles[0].lines.length, 1);
  assert.ok(tiles[0].lines[0].length <= 200);
  assert.ok(!tiles[0].lines[0].includes("hunter2"), tiles[0].lines[0]);
  // A match far into a long line is in the part that comes back.
  const end = await app.executeAppControlRuntime("search_terminals", { query: "repo.git" });
  assert.match(end.tiles[0].lines[0], /^….*@example\.com\/repo\.git$/);
  assert.ok(end.tiles[0].lines[0].length <= 200);
});

test("sessions renamed one after another elsewhere keep every tile", async (t) => {
  globalThis.__previous = async () => [{ name: "c", previous: [], taken: ["b"] }, { name: "b", previous: ["a"] }];
  t.after(() => { delete globalThis.__previous; });
  const app = await load(t, `export { useStore } from "./src/state/store.ts"; export { followRenamedSessions } from "./src/sessionActions.ts";`, {
    stubs: { serverApi: "export * from './src/serverApi.ts'; export const fetchPreviousNames = () => globalThis.__previous();" },
    storage: {
      "pzza.workspaces": [{ id: "ws-a", name: "Work" }],
      "pzza.tiles": [{ id: "box::a", name: "a", session: "a", host: "box", cwd: "/from-a" }, { id: "box::b", name: "b", session: "b", host: "box", cwd: "/from-b" }],
    },
  });
  await app.followRenamedSessions("box");
  assert.deepEqual(app.useStore.getState().tiles.map((tile) => [tile.id, tile.cwd]), [["box::b", "/from-a"], ["box::c", "/from-b"]]);
});

test("discarding a chain while its next step starts leaves no session behind in the removed worktree", async (t) => {
  const steps = [];
  let started;
  globalThis.__calls = { launch: () => new Promise((resolve) => { started = resolve; }), note: (step) => { steps.push(step); } };
  t.after(() => { delete globalThis.__calls; });
  const agent = { id: "claude", mode: "default" };
  const step = (id, role, status) => ({ id, role, agent, status });
  const app = await load(t, `
    export { useTasks } from "./src/tasks/taskStore.ts"; export { continueChain, stopChain } from "./src/tasks/taskChain.ts"; export { discardCandidate } from "./src/tasks/taskActions.ts";
  `, {
    stubs: {
      sessionActions: "export const WORKTREE_COLLISION = /x/; export const creationIdle = async () => {}; export const enqueueLaunch = (run) => run(); export const createSessionInApp = () => globalThis.__calls.launch();",
      serverApi: "export * from './src/serverApi.ts'; export const killSession = async (name) => globalThis.__calls.note(`close ${name}`); export const fetchSessions = async () => []; export const fetchWindows = async () => globalThis.__calls.windows ?? [];",
      taskApi: "export * from './src/tasks/taskApi.ts'; export const discardTaskWorktree = async () => globalThis.__calls.note('remove worktree');",
    },
    storage: { "pzza.tasks.v1": { tasks: ["t1", "t2"].map((id) => ({
      id, title: "Task", prompt: "Do it", slug: id, deviceId: "this-mac", host: "", repo: "/tmp/repo", base: "main", workspaceId: "ws-a", createdAt: 1, mode: "chain",
      candidates: [{ id: "c1", agent, launch: "started", session: id, tileId: id, worktree: "/tmp/repo-task", branch: "pzza/task", promptDelivery: "command", startedAt: 1, copied: [] }],
      chain: { preset: "custom", state: "running", steps: [{ ...step("s1", "plan", "running"), session: id, tileId: id }, step("s2", "build", "waiting")] },
    })) } },
  });
  for (const [id, stopFirst] of [["t1", false], ["t2", true]]) {
    steps.length = 0;
    const task = app.useTasks.getState().tasks.find((item) => item.id === id);
    const going = app.continueChain(id, 0, "done");
    await settle();
    if (stopFirst) app.stopChain(id);
    const discarding = app.discardCandidate(task, task.candidates[0], { fingerprint: "f" });
    await settle();
    assert.deepEqual(steps, [], "the session is still being created");
    started(`${id}-s2-claude`);
    assert.equal(await discarding, "removed");
    await going;
    assert.deepEqual(steps, [`close ${id}-s2-claude`, `close ${id}`, "remove worktree"]);
  }
  // A session the user started in the attempt's worktree keeps it; one beside it, or the attempt's own, does not.
  steps.length = 0;
  const task = app.useTasks.getState().tasks.find((item) => item.id === "t2");
  const windowIn = (session, path) => ({ session, window: 0, windowName: "", active: true, command: "zsh", path });
  globalThis.__calls.windows = [windowIn("t2", "/tmp/repo-task"), windowIn("beside", "/tmp/repo-task-2"), windowIn("server", "/tmp/repo-task/web")];
  await assert.rejects(app.discardCandidate(task, task.candidates[0], { fingerprint: "f" }), /The session server is working in this attempt's worktree/);
  assert.deepEqual(steps, [], "nothing was closed or removed");
  globalThis.__calls.windows.pop();
  assert.equal(await app.discardCandidate(task, task.candidates[0], { fingerprint: "f" }), "removed");
});

test("why a task failed is still there after a restart, however it was worded", async (t) => {
  globalThis.__fail = () => { throw new Error(`\u001b[31mfatal:\u001b[0m could not start\r\n${"long ".repeat(200)}`); };
  t.after(() => { delete globalThis.__fail; });
  const app = await load(t, `
    export { useTasks, readTask } from "./src/tasks/taskStore.ts"; export { retryWithAgent, runCandidateCheck } from "./src/tasks/taskActions.ts";
  `, {
    stubs: {
      sessionActions: "export const WORKTREE_COLLISION = /x/; export const creationIdle = async () => {}; export const enqueueLaunch = async (run) => run(); export const createSessionInApp = async () => globalThis.__fail();",
      taskApi: "export * from './src/tasks/taskApi.ts'; export const runTaskCheck = async () => globalThis.__fail();",
    },
    storage: { "pzza.tasks.v1": { tasks: [{
      id: "t1", title: "Task", prompt: "Do it", slug: "task", deviceId: "this-mac", host: "", repo: "/tmp/repo", base: "main", workspaceId: "ws-a", createdAt: 1,
      candidates: [{ id: "c1", agent: { id: "claude", mode: "default" }, launch: "started", session: "task", tileId: "task", worktree: "/tmp/w", branch: "pzza/task", promptDelivery: "command", startedAt: 1, copied: [] }],
    }] } },
  });
  const task = () => app.useTasks.getState().tasks[0];
  await assert.rejects(app.retryWithAgent("t1", { id: "codex", mode: "default" }));
  await assert.rejects(app.runCandidateCheck(task(), task().candidates[0], { run: true }));
  const [checked, failed] = app.readTask(app.saved("pzza.tasks.v1").tasks[0]).candidates;
  for (const reason of [failed.error, checked.check.error]) assert.match(reason, /^fatal: could not start\nlong long /);
  assert.equal(failed.launch, "failed");
});

test("a task follows its session when that is renamed, on its own device only", async (t) => {
  const agent = { id: "claude", mode: "default" };
  const candidate = (session, tileId) => ({ id: "c1", agent, launch: "started", session, tileId, worktree: "/tmp/w", branch: "pzza/work", promptDelivery: "command", startedAt: 1, copied: [] });
  const task = (id, host, tileId) => ({
    id, title: id, prompt: "Do it", slug: "work", deviceId: "d", host, repo: "/tmp/repo", base: "main", workspaceId: "ws-a", createdAt: 1, mode: "chain", candidates: [candidate("work", tileId)],
    chain: { preset: "custom", state: "paused", steps: [{ id: "s1", role: "plan", agent, status: "done", session: "work", tileId }, { id: "s2", role: "build", agent, status: "waiting" }] },
  });
  const app = await load(t, `export { useTasks } from "./src/tasks/taskStore.ts";`, { storage: { "pzza.tasks.v1": { tasks: [task("far", "me@box", "me@box::work"), task("near", "", "work")] } } });
  app.useTasks.getState().renameSession("me@box", "work", "better", { "me@box::work": "me@box::better" });
  const names = (item) => [item.candidates[0].session, item.candidates[0].tileId, item.chain.steps[0].session, item.chain.steps[0].tileId, item.chain.steps[1].session];
  for (const tasks of [app.useTasks.getState().tasks, app.saved("pzza.tasks.v1").tasks]) {
    assert.deepEqual(names(tasks[0]), ["better", "me@box::better", "better", "me@box::better", undefined]);
    assert.deepEqual(names(tasks[1]), ["work", "work", "work", "work", undefined]);
    assert.equal(tasks[0].candidates[0].branch, "pzza/work", "the branch and worktree keep their names");
  }
  // Handed over to another agent in the same folder: the attempt goes on with that one.
  app.useTasks.getState().renameSession("", "work", "work 2", { work: "work 2" }, { id: "codex", mode: "default" });
  const near = app.useTasks.getState().tasks[1];
  assert.deepEqual([near.candidates[0].agent.id, ...near.chain.steps.map((step) => step.agent.id)], ["codex", "codex", "claude"]);
});

test("a task goes on with the agent its session was handed to on the same device", async (t) => {
  const row = (session, command) => ({ session, window: 0, active: true, command, panes: 1 });
  globalThis.__device = { rows: [row("work", "zsh")], order: [], open: (name) => { globalThis.__device.rows.push(row(name, "codex")); return name; } };
  t.after(() => { delete globalThis.__device; });
  const agent = { id: "claude", mode: "default" };
  const app = await load(t, `
    export { runHandoff } from "./src/sessionMove.ts"; export { useTasks } from "./src/tasks/taskStore.ts"; export { useStore } from "./src/state/store.ts";
  `, {
    stubs: {
      sessionActions: "export * from './src/sessionActions.ts'; export const sessionNamesInUse = async () => new Set(['work']); export const enqueueLaunch = (run) => run(); export const createSessionInApp = async ({ name }) => globalThis.__device.open(name);",
      serverApi: `export * from './src/serverApi.ts'; export const fetchSessionActivity = async () => globalThis.__device.rows; export const killSession = async (name) => { globalThis.__device.order.push(name); };
        export const handoffSession = async ({ folder }) => ({ folder, work: null, conversation: null, brief: { path: "/tmp/brief.md", prompt: "Go on" } });`,
    },
    storage: {
      "pzza.tiles": [{ id: "work", name: "work" }],
      "pzza.tasks.v1": { tasks: [{ id: "t1", title: "Task", prompt: "Do it", slug: "work", deviceId: "this-mac", host: "", repo: "/tmp/repo", base: "main", workspaceId: "ws-a", createdAt: 1,
        candidates: [{ id: "c1", agent, launch: "started", session: "work", tileId: "work", worktree: "/tmp/w", branch: "pzza/work", promptDelivery: "command", startedAt: 1, copied: [] }] }] },
    },
  });
  // The task is never left with a session that has no tile.
  const whenClosed = [];
  app.useStore.subscribe((state, before) => { if (before.tiles.length && !state.tiles.length) whenClosed.push(app.useTasks.getState().tasks[0].candidates[0].session); });
  const plan = { tileId: "work", session: "work", host: "", folder: "/tmp/w", agent: null, mode: null, conversation: null, conversations: [], reported: false, carryBlocked: "A shell has no conversation.", readable: false, statusSince: null, wait: null, idleKnown: true };
  const outcome = await app.runHandoff(plan, { device: { id: "this-mac", name: "This Device", host: "localhost" }, agent: "codex", mode: "default", account: null, carry: "brief" });
  assert.equal(outcome.stopped, true);
  assert.deepEqual(globalThis.__device.order, ["work"]);
  const [candidate] = app.useTasks.getState().tasks[0].candidates;
  assert.deepEqual([candidate.session, candidate.tileId, candidate.agent.id, candidate.worktree], [outcome.tileId, outcome.tileId, "codex", "/tmp/w"]);
  assert.notEqual(outcome.tileId, "work");
  assert.deepEqual(whenClosed, [outcome.tileId]);
});

test("a sync names the projects it left alone, never those the user left out", async (t) => {
  const { summarizeProjectSync } = await load(t, `export { summarizeProjectSync } from "./src/state/projectSync.ts";`);
  const result = (rel, status, detail = "") => ({ projectId: rel, rel, status, detail });
  const sync = (results) => summarizeProjectSync({ root: "~/Projects", devices: [{ id: "a", name: "A", host: "", error: null, envs: [], results }] });
  const summary = sync([
    result("web/app", "updated"), result("api", "stashed", "stashed 1 change"), result("web/site", "skipped", "local main has 1 commit not on origin; left alone"),
    result("old", "skipped", "sync is off for this project"), result("big", "skipped", "not chosen for this device"), result("new", "skipped", "missing here, cloning is off"),
  ]);
  assert.deepEqual([summary.title, summary.needsAttention], ["Sync completed", false]);
  assert.equal(summary.body, "1 updated or cloned, 1 updated with local changes stashed, left alone: site.");
  assert.equal(sync(["a", "b", "c", "d", "e"].map((rel) => result(rel, "skipped", "detached HEAD; left alone"))).body, "Left alone: a, b, c and 2 more.");
  assert.equal(sync([result("a", "failed", "x")]).body, "1 error. Open Sync to review.");
  assert.equal(sync([result("old", "skipped", "sync is off for this project")]).body, "No repositories changed.");
  const own = (rel) => result(rel, "skipped", "switching branches is off; feature was left alone");
  assert.equal(sync([result("a", "updated"), result("b", "current"), own("c"), own("d")]).body, "1 updated or cloned, 1 already current, 2 kept on their own branch.");
  assert.equal(sync([own("c")]).body, "1 kept on its own branch.");
});

test("a merge stopped by conflicts goes to the agent in that worktree, else says what to do", async (t) => {
  const row = (session, command) => ({ session, window: 0, active: true, command, panes: 1 });
  globalThis.__device = { rows: [row("main", "codex"), row("fix", "codex"), row("fix shell", "zsh")], sent: [] };
  t.after(() => { delete globalThis.__device; });
  const app = await load(t, `export { mergeWorktree, sendConflictToAgent } from "./src/worktreeLand.ts";`, {
    stubs: {
      confirmations: "export * from './src/state/confirmations.ts'; export const confirmAction = async () => true;",
      broadcast: "export * from './src/terminal/broadcast.ts'; export const sendPromptToTile = async (...args) => { globalThis.__device.sent.push(args); };",
      serverApi: `import { GitRequestError } from './src/serverApi.ts'; export * from './src/serverApi.ts'; export const fetchSessionActivity = async () => globalThis.__device.rows;
        export const mergeWorktreeBranch = async () => { throw new GitRequestError("Stopped on conflicts in a.txt.", { conflicts: ["a.txt"] }); };`,
    },
    storage: { "pzza.tiles": [{ id: "main", name: "main", cwd: "/r" }, { id: "fix shell", name: "fix shell", cwd: "/r.worktrees/fix" }, { id: "fix", name: "fix", cwd: "/r.worktrees/fix/web" }] },
  });
  const result = await app.mergeWorktree("", "/r.worktrees/fix", "pzza/fix", "main");
  assert.deepEqual([result.failed, result.conflict.tileId, result.conflict.files], [true, "fix", ["a.txt"]]);
  assert.equal((await app.sendConflictToAgent(result.conflict)).failed, false);
  const [[tileId, prompt]] = globalThis.__device.sent;
  assert.equal(tileId, "fix");
  assert.match(prompt, /^Merging pzza\/fix into main stops on conflicts in a\.txt\. Merge main into this branch here/);
  globalThis.__device.rows = [row("main", "codex"), row("fix", "zsh")];
  const alone = await app.mergeWorktree("", "/r.worktrees/fix", "pzza/fix", "main");
  assert.equal(alone.conflict, undefined);
  assert.match(alone.text, /Merge main into pzza\/fix in its worktree/);
});

test("sessions a restarted device could not start yet are tried again in the next round", async (t) => {
  const asked = [];
  let answers = false;
  const fetched = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    if (!String(url).includes("/sessions/restore")) return Response.json({});
    const names = JSON.parse(options.body).sessions.map((session) => session.name);
    asked.push(names);
    return Response.json(answers ? { restored: names, resumed: [], failed: [] } : { restored: [], resumed: [], failed: names.map((session) => ({ session, error: "Could not reach the device.", unreachable: true })) });
  };
  t.after(() => { globalThis.fetch = fetched; });
  const app = await load(t, `export { startRemoteSessionGuard } from "./src/state/remoteSessions.ts";`, {
    stubs: { serverApi: "export * from './src/serverApi.ts'; export const fetchSessionLayout = async () => ({ boot: 'b2', sessions: [] }); export const fetchSessionActivity = async () => [];" },
    storage: { "pzza.devices": [{ id: "b", name: "Box", host: "box" }], "pzza.remote.sessions.v1": { box: { boot: "b1", at: Date.now(), sessions: [{ name: "api", windows: [{ index: 0, path: "/srv/app" }] }] } } },
  });
  t.mock.timers.enable({ apis: ["setInterval"] });
  const stop = app.startRemoteSessionGuard(1000);
  await settle();
  answers = true;
  t.mock.timers.tick(1000);
  await settle();
  t.mock.timers.tick(1000);
  await settle();
  assert.deepEqual(asked, [["api"], ["api"]], "once more, and not again once it worked");
  stop();
});

test("a worker that went down with its server is no failure to stop the port", async (t) => {
  const listening = new Map([[10, "parent"], [11, "worker"]]);
  globalThis.__ports = { kill: async (pid) => { if (!listening.has(pid)) throw new Error("gone"); if (pid === 12) throw new Error("Permission denied"); listening.clear(); }, details: async () => [{ port: 3000, processes: [...listening.keys()].map((pid) => ({ pid })) }] };
  t.after(() => { delete globalThis.__ports; });
  const app = await load(t, `export { stopPortProcesses } from "./src/panels/PortsMenu.tsx";`, {
    stubs: { serverApi: "export * from './src/serverApi.ts'; export const killPortProcess = (pid) => globalThis.__ports.kill(pid); export const fetchPortDetails = () => globalThis.__ports.details();" },
  });
  await app.stopPortProcesses(3000, [10, 11], undefined);
  listening.set(12, "other user");
  await assert.rejects(app.stopPortProcesses(3000, [12], undefined), /Permission denied/);
  // One that takes the request but stays is named, not reported as stopped.
  listening.clear(); listening.set(13, "stubborn");
  globalThis.__ports.kill = async () => {};
  await assert.rejects(app.stopPortProcesses(3000, [13], undefined), /Port 3000 is still in use\. PID 13/);
});

test("a Quick Chat profile changed while a chat opens gets its own chat, after the other is closed", async (t) => {
  const log = [];
  const waiting = [];
  globalThis.__chat = {
    open: (host, agent) => { log.push(`open ${agent}`); return new Promise((resolve) => waiting.push(() => resolve({ session: "pzza-quick-chat", host, agent, launcher: agent, identity: agent }))); },
    close: async () => { log.push("close"); },
  };
  t.after(() => { delete globalThis.__chat; });
  const app = await load(t, `export { openChosenChat, useQuickChatPreferences } from "./src/panels/QuickChat.tsx";`, {
    stubs: { serverApi: "export * from './src/serverApi.ts'; export const openQuickChat = (...args) => globalThis.__chat.open(...args); export const closeQuickChat = (...args) => globalThis.__chat.close(...args); export const fetchSessionActivity = async () => [];" },
    storage: { "pzza.quickChat.defaults": { deviceId: "this-mac", agent: "claude" } },
  });
  const opened = app.openChosenChat();
  await settle();
  app.useQuickChatPreferences.getState().update({ agent: "codex" });
  await settle();
  waiting[0]();
  await settle();
  waiting[1]();
  assert.equal((await opened).agent, "codex");
  assert.equal(log.at(-1), "open codex");
  assert.deepEqual(log.filter((line) => line !== "close"), ["open claude", "open codex"]);
});
