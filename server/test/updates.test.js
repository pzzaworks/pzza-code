// Restart to update lands on the newest release, also when one was published
// after the waiting update was downloaded, and never waits on the network.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import { after, before, test } from "node:test";
import { build } from "esbuild";

// The update state and the updater as the app bundles them, on a stand-in for
// the native side (globalThis.native).
const STUBS = {
  "@tauri-apps/plugin-updater": "export const check = (options) => globalThis.native.check(options);",
  "@tauri-apps/api/core": "export const invoke = async (command) => globalThis.native.invoke(command);",
  "../tauriEnv": "export const HAS_TAURI = true;",
  "./tauriEnv": "export const HAS_TAURI = true;",
  "./unsavedWork": "export const confirmUnsavedWork = async () => globalThis.native.confirm;",
  "./notifications": "export const notify = () => {};",
  "./localSessionWork": "export const localSessionWorkRunning = () => false; export const whenLocalSessionWorkSettled = async () => {};",
  "./state/localSessionWork": "export const whenLocalSessionWorkSettled = async () => {};",
};
let dir;
let outfile;
before(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "pzza-updates-test-"));
  outfile = path.join(dir, "updates.mjs");
  await build({
    entryPoints: [fileURLToPath(new URL("../../src/state/updates.ts", import.meta.url))], outfile, bundle: true, format: "esm", platform: "node", logLevel: "silent",
    plugins: [{ name: "stubs", setup(context) {
      context.onResolve({ filter: /.*/ }, (args) => (Object.hasOwn(STUBS, args.path) ? { path: args.path, namespace: "stub" } : undefined));
      context.onLoad({ filter: /.*/, namespace: "stub" }, (args) => ({ contents: STUBS[args.path], loader: "js" }));
    } }],
  });
});
after(() => rm(dir, { recursive: true, force: true }));

let copy = 0;
// A window with `staged` installed and waiting for its restart, and `latest` published.
async function waiting(t, { autoUpdate = true, writable = true, confirm = true, download } = {}) {
  const calls = [];
  const release = (version) => version && {
    version, currentVersion: "0.3.24",
    download: async (onEvent) => {
      calls.push(`download ${version}`);
      await download?.(version, onEvent);
      onEvent({ event: "Finished" });
    },
    install: async () => { calls.push(`install ${version}`); },
  };
  const native = {
    latest: "0.3.25", confirm,
    check: async () => release(native.latest),
    invoke: async (command) => {
      if (command === "app_bundle_writable") return writable;
      calls.push(command);
    },
  };
  const storage = new Map([["pzza.autoUpdate", "true"]]);
  globalThis.native = native;
  globalThis.localStorage = { getItem: (key) => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value), removeItem: (key) => storage.delete(key) };
  globalThis.window = new EventTarget();
  t.after(() => { delete globalThis.native; delete globalThis.localStorage; delete globalThis.window; });
  const { useUpdates, restartApp } = await import(`${pathToFileURL(outfile).href}?${copy++}`);
  await useUpdates.getState().check();
  if (useUpdates.getState().status.kind === "available") await useUpdates.getState().install();
  assert.equal(useUpdates.getState().status.kind, "ready");
  useUpdates.getState().setAutoUpdate(autoUpdate);
  calls.length = 0;
  return { native, calls, useUpdates, restartApp, status: () => useUpdates.getState().status };
}

test("one restart reaches a release published after the waiting update", async (t) => {
  const app = await waiting(t);
  app.native.latest = "0.3.26";
  await app.useUpdates.getState().relaunch();
  assert.deepEqual(app.calls, ["download 0.3.26", "install 0.3.26", "app_restart"]);
  assert.equal(app.status().update.version, "0.3.26");
});

test("a waiting update that is still the latest is not downloaded again", async (t) => {
  const app = await waiting(t);
  await app.useUpdates.getState().relaunch();
  assert.deepEqual(app.calls, ["app_restart"]);
});

test("a restart goes on with the waiting update when the newer one cannot be had", async (t) => {
  const offline = await waiting(t);
  offline.native.check = async () => { throw new Error("offline"); };
  await offline.useUpdates.getState().relaunch();
  assert.deepEqual(offline.calls, ["app_restart"]);

  const broken = await waiting(t, { download: async (version) => { if (version === "0.3.26") throw new Error("lost"); } });
  broken.native.latest = "0.3.26";
  await broken.useUpdates.getState().relaunch();
  assert.deepEqual(broken.calls, ["download 0.3.26", "app_restart"]);
  assert.equal(broken.status().update.version, "0.3.25");
});

test("a check or download that hangs never holds the restart back", async (t) => {
  const app = await waiting(t, { download: (version) => (version === "0.3.26" ? new Promise(() => {}) : undefined) });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const settle = async () => { for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve)); };
  app.native.latest = "0.3.26";
  const restart = app.useUpdates.getState().relaunch();
  await settle();
  assert.equal(app.status().kind, "installing");
  t.mock.timers.tick(10_000);
  await restart;
  assert.deepEqual(app.calls, ["download 0.3.26", "app_restart"], "a stopped download is never installed");

  const silent = await waiting(t);
  silent.native.check = () => new Promise(() => {});
  const second = silent.useUpdates.getState().relaunch();
  await settle();
  t.mock.timers.tick(5_000);
  await second;
  assert.deepEqual(silent.calls, ["app_restart"]);
});

test("with automatic updates off, or an app folder that needs a password, only the waiting update is used", async (t) => {
  const manual = await waiting(t, { autoUpdate: false });
  manual.native.latest = "0.3.26";
  await manual.useUpdates.getState().relaunch();
  assert.deepEqual(manual.calls, ["app_restart"]);

  const locked = await waiting(t, { writable: false });
  locked.native.latest = "0.3.26";
  await locked.useUpdates.getState().relaunch();
  assert.deepEqual(locked.calls, ["app_restart"]);
});

test("staying for unsaved work keeps the newest update ready", async (t) => {
  const app = await waiting(t, { confirm: false });
  app.native.latest = "0.3.26";
  await app.useUpdates.getState().relaunch();
  assert.deepEqual(app.calls, ["download 0.3.26", "install 0.3.26"]);
  assert.deepEqual([app.status().kind, app.status().update.version, !!app.status().restarting], ["ready", "0.3.26", false]);
});

test("a restart for another reason also lands on the latest release", async (t) => {
  const app = await waiting(t);
  app.native.latest = "0.3.26";
  await app.restartApp();
  assert.deepEqual(app.calls, ["download 0.3.26", "install 0.3.26", "app_restart"]);

  // Nothing waiting, nothing new, or no answer: it only restarts.
  app.useUpdates.setState({ status: { kind: "latest" } });
  app.calls.length = 0;
  app.native.latest = null;
  await app.restartApp();
  app.native.check = async () => { throw new Error("offline"); };
  await app.restartApp();
  assert.deepEqual(app.calls, ["app_restart", "app_restart"]);
  assert.equal(app.status().kind, "latest");
});

test("a restart waits for an install that is under way", async (t) => {
  let finish;
  const app = await waiting(t, { download: (version) => (version === "0.3.26" ? new Promise((resolve) => { finish = resolve; }) : undefined) });
  app.native.latest = "0.3.26";
  const installing = app.useUpdates.getState().check();
  while (!finish) await new Promise((resolve) => setImmediate(resolve));
  const restart = app.restartApp();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(app.calls, ["download 0.3.26"]);
  finish();
  await Promise.all([installing, restart]);
  assert.deepEqual(app.calls, ["download 0.3.26", "install 0.3.26", "app_restart"]);
});

test("a restart during a background check installs the update once", async (t) => {
  const app = await waiting(t);
  app.useUpdates.setState({ status: { kind: "idle" } });
  app.native.latest = "0.3.26";
  const answer = app.native.check;
  let reply;
  app.native.check = () => new Promise((resolve) => { reply = () => resolve(answer()); });
  const checking = app.useUpdates.getState().check();
  while (!reply) await new Promise((resolve) => setImmediate(resolve));
  app.native.check = answer;
  const restart = app.restartApp();
  reply();
  await Promise.all([checking, restart]);
  assert.deepEqual(app.calls, ["download 0.3.26", "install 0.3.26", "app_restart"]);
});
