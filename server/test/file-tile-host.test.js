import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { build } from "esbuild";

// File and folder tiles on another device: their ids carry the device's host,
// the store keeps and checks it across launches, and the same path on two
// devices is two tiles. The store runs as the app runs it, on an in-memory
// localStorage seeded with stored tiles.
async function loadStore(t, seed) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "pzza-file-tile-host-test-"));
  const globals = new Map(["navigator", "localStorage", "window", "document"].map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  t.after(async () => {
    for (const [key, descriptor] of globals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
    await rm(dir, { recursive: true, force: true });
  });
  const storage = new Map(Object.entries(seed).map(([key, value]) => [key, JSON.stringify(value)]));
  Object.defineProperty(globalThis, "window", { configurable: true, value: new EventTarget() });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { platform: "MacIntel", userAgent: "" } });
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    getItem: (key) => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value), removeItem: (key) => storage.delete(key),
  } });
  const outfile = path.join(dir, "store.mjs");
  await build({ entryPoints: ["src/state/store.ts"], outfile, bundle: true, format: "esm", platform: "node", logLevel: "silent" });
  const store = await import(pathToFileURL(outfile).href);
  return { ...store, saved: (key) => JSON.parse(storage.get(key) ?? "null") };
}

test("file and folder tile ids carry the device host, so one path on two devices is two tiles", async (t) => {
  const { fileTileId, folderTileId, validFileTileHost } = await loadStore(t, {});
  assert.equal(fileTileId("/repo/a.ts"), "file:/repo/a.ts");
  assert.equal(fileTileId("/repo/a.ts", ""), "file:/repo/a.ts");
  assert.equal(fileTileId("/repo/a.ts", "dev@box.local"), "file:dev@box.local:/repo/a.ts");
  assert.equal(folderTileId("/repo", "box"), "folder:box:/repo");
  assert.notEqual(fileTileId("/repo/a.ts", "box"), fileTileId("/repo/a.ts"));
  for (const host of [undefined, ""]) assert.equal(validFileTileHost(host), undefined);
  for (const host of ["box", "dev@box.local", "10.0.0.2", "_box-1"]) assert.equal(validFileTileHost(host), host);
  for (const host of ["-oProxyCommand=x", "bad host", "a:b", "a/b", "x".repeat(129), 1, null, {}]) assert.equal(validFileTileHost(host), null);
});

test("stored file tiles keep a valid host and are dropped when the host or id does not fit", async (t) => {
  const { useStore } = await loadStore(t, {
    "pzza.tiles": [
      { kind: "file", id: "file:/repo/a.ts", name: "a.ts", file: "/repo/a.ts" },
      { kind: "file", id: "file:box:/repo/a.ts", name: "a.ts", file: "/repo/a.ts", host: "box" },
      { kind: "file", id: "folder:dev@box:/srv", name: "srv", folder: "/srv", host: "dev@box" },
      // The id names no host while the tile does, or the other way round.
      { kind: "file", id: "file:/repo/b.ts", name: "b.ts", file: "/repo/b.ts", host: "box" },
      { kind: "file", id: "file:box:/repo/c.ts", name: "c.ts", file: "/repo/c.ts" },
      // A host that is not an ssh target is never read as this device.
      { kind: "file", id: "file:-oProxyCommand=x:/repo/d.ts", name: "d.ts", file: "/repo/d.ts", host: "-oProxyCommand=x" },
      { kind: "file", id: "file:/repo/e.ts", name: "e.ts", file: "/repo/e.ts", host: 7 },
      { id: "work", name: "work" },
    ],
  });
  assert.deepEqual(useStore.getState().tiles, [
    { kind: "file", id: "file:/repo/a.ts", name: "a.ts", file: "/repo/a.ts" },
    { kind: "file", id: "file:box:/repo/a.ts", name: "a.ts", file: "/repo/a.ts", host: "box" },
    { kind: "file", id: "folder:dev@box:/srv", name: "srv", folder: "/srv", host: "dev@box" },
    { id: "work", name: "work" },
  ]);
});

test("opening a file or folder on a device makes its own tile, reveals it again, and persists the host", async (t) => {
  const { useStore, saved } = await loadStore(t, { "pzza.workspaces": [{ id: "ws-a", name: "A" }] });
  const state = () => useStore.getState();
  const remote = state().openFileTile("/home/dev/app/main.go", "/home/dev/app", "ws-a", "dev@box");
  assert.equal(remote, "file:dev@box:/home/dev/app/main.go");
  const local = state().openFileTile("/home/dev/app/main.go", "/home/dev/app", "ws-a");
  assert.equal(local, "file:/home/dev/app/main.go");
  assert.equal(state().openFileTile("/home/dev/app/main.go", "/elsewhere", "ws-a", "dev@box"), remote, "an open tile is only revealed");
  assert.equal(state().openFileTile("/home/dev/app/main.go", "/elsewhere", "ws-a", ""), local, "an empty host is this device");
  const folder = state().openFolderTile("/home/dev/app", "ws-a", "dev@box");
  assert.equal(folder, "folder:dev@box:/home/dev/app");

  assert.deepEqual(state().tiles, [
    { kind: "file", id: remote, name: "main.go", file: "/home/dev/app/main.go", host: "dev@box" },
    { kind: "file", id: local, name: "main.go", file: "/home/dev/app/main.go" },
    { kind: "file", id: folder, name: "app", folder: "/home/dev/app", host: "dev@box" },
  ]);
  assert.deepEqual(saved("pzza.tiles"), state().tiles);
  assert.deepEqual(state().tileCode[remote], { open: true, layout: "full", root: "/home/dev/app", path: "/home/dev/app/main.go", tree: false });
  assert.equal(state().sessionWs[remote], "ws-a");
  assert.equal(state().activeId, folder);

  // Neither an invalid host nor a relative path opens a tile.
  assert.throws(() => state().openFileTile("/x", "/", "ws-a", "bad host"), /unsupported SSH host/);
  assert.throws(() => state().openFolderTile("relative/path", "ws-a", "box"), /absolute/);
  assert.equal(state().tiles.length, 3);
});
