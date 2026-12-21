import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { build } from "esbuild";

async function load(t, entry) {
  const dir = await mkdtemp(path.join(process.cwd(), "node_modules", ".pzza-session-work-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const outfile = path.join(dir, "module.mjs");
  await build({ entryPoints: [entry], outfile, bundle: true, format: "esm", platform: "node", external: ["react"], logLevel: "silent" });
  return import(pathToFileURL(outfile).href);
}

test("a session on screen works while it keeps printing, not when it is repainted or typed into", async (t) => {
  const { liveOutputReporter, onLiveOutputChange } = await load(t, "src/terminal/liveOutput.ts");
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_000_000 });
  let changes = 0;
  onLiveOutputChange(() => { changes += 1; });
  const session = liveOutputReporter("", "work", undefined);
  const print = (ms, before = () => {}) => { for (let at = 0; at < ms; at += 100) { before(); session.output(); t.mock.timers.tick(100); } };
  session.setVisible(true);
  print(1200);
  t.mock.timers.tick(3000);
  print(3000, () => session.input("a"));
  t.mock.timers.tick(3000);
  print(300);
  t.mock.timers.tick(3000);
  assert.equal(changes, 0, "a repaint, typing and one redraw are not work");
  session.input("\r");
  print(1500);
  assert.equal(changes, 1, "steady output after Enter is work");
  t.mock.timers.tick(2600);
  assert.equal(changes, 2, "quiet ends it");
  session.setVisible(false);
});

test("a workspace opens on the session working now, else the one that worked last", async (t) => {
  const { lastWorkedTile, trackWork } = await load(t, "src/state/lastWorked.ts");
  const previous = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const storage = new Map();
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem: (key) => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value) } });
  t.after(() => { if (previous) Object.defineProperty(globalThis, "localStorage", previous); else delete globalThis.localStorage; });
  t.mock.timers.enable({ apis: ["Date", "setInterval"], now: 1_000_000 });
  assert.equal(lastWorkedTile(["a", "b"]), undefined);
  const stopA = trackWork("a");
  t.mock.timers.tick(10);
  const stopB = trackWork("b");
  t.mock.timers.tick(10);
  stopB();
  assert.equal(lastWorkedTile(["a", "b"]), "a", "still working beats a later finish");
  t.mock.timers.tick(10);
  stopA();
  assert.equal(lastWorkedTile(["b", "a"]), "a");
  assert.equal(lastWorkedTile(["b", "c"]), "b", "only the workspace's own tiles count");
  storage.set("pzza.lastWorked", "not json");
  assert.equal(lastWorkedTile(["a"]), undefined);
});
