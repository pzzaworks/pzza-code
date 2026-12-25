import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

// src/state/forwarding.ts with the native side and the app store replaced: which
// device the keeper is told to forward, and in which order.
const calls = [];
let revision = 0;
let answer = () => Promise.resolve();
globalThis.window = { __TAURI_INTERNALS__: {} };
globalThis.document = { visibilityState: "visible", addEventListener() {}, removeEventListener() {} };
globalThis.forwardingTest = {
  async invoke(command, args) {
    const host = command === "forward_keep" ? args.source?.host ?? null : undefined;
    calls.push(command === "forward_keep" ? `keep ${host}` : command);
    await answer(host);
    calls.push("done");
    return { revision: ++revision, host: host ?? null, masterUp: !!host, remote: [], wanted: [], forwarded: host ? [3000] : [] };
  },
};
const stubs = {
  "@tauri-apps/api/core": "export const invoke = (...args) => globalThis.forwardingTest.invoke(...args);",
  "@tauri-apps/api/event": "export const listen = async (name, handler) => { globalThis.forwardingTest.emit = (payload) => handler({ payload }); return () => {}; };",
  "./store": "import { create } from 'zustand'; export const useStore = create(() => ({ activeDevices: [] }));",
};
const folder = await mkdtemp(join(tmpdir(), "pzza-forwarding-"));
const outfile = join(folder, "forwarding.mjs");
await build({
  stdin: {
    contents: 'export * from "./src/state/forwarding.ts"; export { useStore } from "./src/state/store.ts";',
    resolveDir: fileURLToPath(new URL("../..", import.meta.url)),
  },
  outfile, bundle: true, format: "esm", platform: "node", logLevel: "silent",
  banner: { js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);' },
  plugins: [{
    name: "stubs",
    setup(context) {
      context.onResolve({ filter: /^@tauri-apps\/api\/(core|event)$|\/store(\.ts)?$/ }, ({ path }) => ({ path: path.includes("store") ? "./store" : path, namespace: "stub" }));
      context.onLoad({ filter: /.*/, namespace: "stub" }, ({ path }) => ({ contents: stubs[path], resolveDir: fileURLToPath(new URL("../..", import.meta.url)) }));
    },
  }],
});
const forwarding = await import(pathToFileURL(outfile).href);
test.after(() => rm(folder, { recursive: true, force: true }));

const mac = { id: "this-mac", name: "This Device", host: "localhost" };
const devbox = { id: "devbox", name: "Devbox", host: "devbox", user: "dev" };
const spare = { id: "spare", name: "Spare", host: "spare" };
const config = { serverId: "", clientId: "this-mac", enabled: true };
const idle = async () => { await forwarding.applyForwarding().catch(() => undefined); };
const taken = () => calls.splice(0).filter((call) => call !== "done");

test("the forwarded host follows the switch, the chosen source and the enabled devices", () => {
  const { forwardingHost } = forwarding;
  assert.equal(forwardingHost(config, [mac, devbox, spare]), "dev@devbox", "no choice means the first remote device");
  assert.equal(forwardingHost({ ...config, serverId: "spare" }, [mac, devbox, spare]), "spare");
  assert.equal(forwardingHost({ ...config, serverId: "gone" }, [mac, devbox]), "dev@devbox");
  assert.equal(forwardingHost({ ...config, serverId: "this-mac" }, [mac, devbox]), null, "this device has nothing to forward to itself");
  assert.equal(forwardingHost({ ...config, enabled: false }, [mac, devbox]), null);
  assert.equal(forwardingHost({ ...config, clientId: "spare" }, [mac, devbox, spare]), null);
  assert.equal(forwardingHost(config, [mac]), null);
});

test("the keeper is told about every change with no view open, one message at a time", async () => {
  const stop = forwarding.startForwarding();
  await idle();
  assert.deepEqual(taken(), [], "nothing to forward yet");
  forwarding.useStore.setState({ activeDevices: [mac, devbox] });
  forwarding.useStore.setState({ other: 1 });
  await idle();
  assert.deepEqual(taken(), ["keep dev@devbox"]);
  assert.deepEqual(forwarding.useForwardedPorts.getState(), { count: 1 });
  // Off and on again while the first message is still being handled.
  forwarding.updateForwardConfig({ enabled: false });
  forwarding.updateForwardConfig({ enabled: true });
  forwarding.updateForwardConfig({ enabled: false });
  await idle();
  assert.deepEqual(calls.splice(0), ["keep null", "done", "keep dev@devbox", "done", "keep null", "done"]);
  assert.deepEqual(forwarding.useForwardedPorts.getState(), { count: 0 });
  // The implicit source is disabled: the next one takes over.
  forwarding.updateForwardConfig({ enabled: true });
  forwarding.useStore.setState({ activeDevices: [mac, spare] });
  await idle();
  assert.deepEqual(taken(), ["keep dev@devbox", "keep spare"]);
  stop();
  forwarding.useStore.setState({ activeDevices: [mac] });
  assert.deepEqual(taken(), []);
  await idle();
  assert.deepEqual(taken(), ["keep null"]);
});

test("the forwards are let go while their connection is replaced, and come back even when that fails", async () => {
  forwarding.useStore.setState({ activeDevices: [mac, devbox] });
  await idle();
  taken();
  assert.equal(await forwarding.withForwardsReleased(async () => { calls.push("reconnect"); return 7; }), 7);
  await idle();
  assert.deepEqual(taken(), ["keep null", "reconnect", "keep dev@devbox"]);
  await assert.rejects(forwarding.withForwardsReleased(async () => { throw new Error("no agent"); }), /no agent/);
  await idle();
  assert.deepEqual(taken(), ["keep null", "keep dev@devbox"]);
});

test("a failed message does not block the next one, and a late answer never replaces a newer status", async () => {
  answer = (host) => host === "dev@devbox" ? Promise.reject(new Error("invalid host")) : Promise.resolve();
  forwarding.updateForwardConfig({ enabled: false });
  await idle();
  forwarding.updateForwardConfig({ enabled: true });
  await assert.rejects(forwarding.applyForwarding(), /invalid host/);
  // The same choice is sent again until it takes: nothing else has to change.
  taken();
  await assert.rejects(forwarding.applyForwarding(), /invalid host/);
  assert.deepEqual(taken(), ["keep dev@devbox"]);
  forwarding.useStore.setState({ activeDevices: [mac, spare] });
  assert.equal((await forwarding.applyForwarding()).host, "spare");
  answer = () => Promise.resolve();
  const stop = forwarding.startForwarding();
  globalThis.forwardingTest.emit({ revision: 900, host: "spare", masterUp: true, remote: [], wanted: [], forwarded: [1, 2] });
  await forwarding.checkForwarding();
  assert.equal(forwarding.useForwardedPorts.getState().count, 2);
  stop();
});
