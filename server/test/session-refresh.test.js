import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { build } from "esbuild";

// The refresh module as the app bundles it, on an empty in-memory localStorage.
// `native` answers the app's native commands; `dialogs` are the ones on screen.
async function loadRefresh(t, { native, dialogs = [], stored = {} } = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "pzza-session-refresh-test-"));
  const globals = new Map(["navigator", "localStorage", "window", "document", "self"].map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  t.after(async () => {
    for (const [key, descriptor] of globals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
    await rm(dir, { recursive: true, force: true });
  });
  const storage = new Map(Object.entries(stored));
  Object.defineProperty(globalThis, "window", { configurable: true, value: new EventTarget() });
  Object.defineProperty(globalThis, "self", { configurable: true, value: globalThis });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { platform: "MacIntel", userAgent: "" } });
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    getItem: (key) => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value), removeItem: (key) => storage.delete(key),
  } });
  if (native) window.__TAURI_INTERNALS__ = { invoke: native };
  Object.assign(window, { reminders: [], setTimeout: (run, ms) => { if (ms > 60_000) return window.reminders.push({ run, ms }); const timer = setTimeout(run, Math.min(ms, 5)); timer.unref(); return timer; }, clearTimeout });
  Object.defineProperty(globalThis, "document", { configurable: true, value: { querySelectorAll: () => dialogs, addEventListener() {}, visibilityState: "visible" } });
  const outfile = path.join(dir, "refresh.mjs");
  await build({ stdin: { contents: 'export * from "./src/state/sessionRefresh.ts"; export { useStore } from "./src/state/store.ts";', resolveDir: process.cwd() }, outfile, bundle: true, format: "esm", platform: "node", logLevel: "silent", loader: { ".css": "empty", ".svg": "empty", ".png": "empty" } });
  return import(pathToFileURL(outfile).href);
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 60));
// This Mac's terminal helper with one session, which counts as busy: its activity cannot be read here.
const helper = (state) => async (command) => {
  if (command === "local_tmux_helper") return state;
  if (command === "tmux_list_sessions") return [{ name: "work", windows: 1 }];
  throw new Error(`unexpected ${command}`);
};

test("terminals left on the version before an update are asked about, once no other dialog is open", async (t) => {
  const dialogs = [{ closest: () => null }];
  const { checkTerminalsUpdated, closeRefreshSessions, useSessionRefresh, useStore } = await loadRefresh(t, { native: helper({ outdated: true, run: "1-1" }), dialogs });
  const stop = checkTerminalsUpdated(0);
  await settle();
  assert.equal(useSessionRefresh.getState().needed, "update");
  assert.equal(useSessionRefresh.getState().dialogOpen, false);
  dialogs.pop();
  await settle();
  assert.equal(useSessionRefresh.getState().dialogOpen, true);
  // Later: the top bar keeps the reminder, and the question comes back in an hour.
  closeRefreshSessions();
  await settle();
  assert.equal(useSessionRefresh.getState().dialogOpen, false);
  assert.equal(useSessionRefresh.getState().needed, "update");
  assert.deepEqual(window.reminders.map(({ ms }) => ms), [60 * 60 * 1000]);
  window.reminders[0].run();
  assert.equal(useSessionRefresh.getState().dialogOpen, true);
  // Turned off in Settings the hour passes quietly; turned on again, the next one asks.
  closeRefreshSessions();
  useStore.getState().setRefreshReminder(false);
  window.reminders[1].run();
  assert.equal(useSessionRefresh.getState().dialogOpen, false);
  useStore.getState().setRefreshReminder(true);
  window.reminders[2].run();
  assert.equal(useSessionRefresh.getState().dialogOpen, true);
  // Refreshed meanwhile: nothing is asked any more.
  closeRefreshSessions();
  useSessionRefresh.setState({ needed: null });
  window.reminders[3].run();
  assert.equal(useSessionRefresh.getState().dialogOpen, false);
  assert.equal(window.reminders.length, 4);
  stop();
  await settle();
});

test("a permission granted while terminals run is asked about, also after the app restarts, until the helper does", async (t) => {
  const native = helper({ outdated: false, run: "7-100" });
  const first = await loadRefresh(t, { native });
  first.observePermissionStatuses({ fullDiskAccess: "notGranted" });
  await settle();
  assert.equal(first.useSessionRefresh.getState().needed, null);
  first.observePermissionStatuses({ fullDiskAccess: "granted" });
  await settle();
  assert.equal(first.useSessionRefresh.getState().needed, "permission");
  assert.equal(first.useSessionRefresh.getState().dialogOpen, true);
  const stored = { "pzza.permissions.grantedDuring.v1": localStorage.getItem("pzza.permissions.grantedDuring.v1") };

  const again = await loadRefresh(t, { native, stored });
  t.after(again.checkTerminalsUpdated(0));
  await settle();
  assert.equal(again.useSessionRefresh.getState().needed, "permission");

  const refreshed = await loadRefresh(t, { native: helper({ outdated: false, run: "8-200" }), stored });
  t.after(refreshed.checkTerminalsUpdated(0));
  await settle();
  assert.equal(refreshed.useSessionRefresh.getState().needed, null);
});

const CONVERSATION = "0b5c2a8e-3f41-4d7a-9c1e-5a6b7c8d9e0f";
const claude = (session, launch, extra = {}) => ({ session, window: 0, active: true, panes: 1, command: "claude", effectiveProvider: null, launch: { mode: null, account: null, ...launch }, ...extra });

test("an agent resumes with the conversation it reported, and without one the native record decides", async (t) => {
  const { agentsToResume } = await loadRefresh(t);
  const [known, unknown] = agentsToResume([claude("one", { conversation: CONVERSATION }), claude("two", {})], []);
  assert.equal(known.session, "one");
  assert.equal(known.conversation, CONVERSATION);
  assert.match(known.command, /^claude /);
  assert.equal(unknown.session, "two");
  assert.equal("conversation" in unknown, false);
});

test("a bypass agent of another account resumes in bypass, and an asking one keeps asking", async (t) => {
  const { agentsToResume } = await loadRefresh(t);
  const account = "/Users/dev/.claude-alt";
  const [bypass, asking] = agentsToResume([claude("one", { mode: "bypass", account }), claude("two", { mode: "default", account })], []);
  assert.equal(bypass.command, `env CLAUDE_CONFIG_DIR=${account} claude -c --dangerously-skip-permissions`);
  assert.equal(asking.command, `env CLAUDE_CONFIG_DIR=${account} claude -c --permission-mode manual`);
});

test("only shells and idle agents leave a session free to refresh", async (t) => {
  const { busySessions } = await loadRefresh(t);
  assert.deepEqual(busySessions([
    { session: "shell", window: 0, active: true, panes: 1, command: "zsh", effectiveProvider: null },
    { session: "login-shell", window: 0, active: true, panes: 1, command: "-zsh", effectiveProvider: null },
    claude("idle", { status: "idle", conversation: CONVERSATION }),
  ]), []);
  assert.deepEqual(busySessions([
    claude("working", { status: "busy" }),
    // No status reported: not known to be idle.
    claude("unknown", {}),
    { session: "server", window: 0, active: true, panes: 1, command: "node", effectiveProvider: null },
    // Only the active pane is read, so a split window is never assumed idle.
    { session: "split", window: 1, active: true, panes: 2, command: "zsh", effectiveProvider: null },
    claude("working", { status: "busy" }, { window: 2 }),
  ]), ["working", "unknown", "server", "split"]);
});

test("an agent that does not report its turns counts as idle after a quiet minute", async (t) => {
  const { busySessions, settleQuietAgents } = await loadRefresh(t);
  const now = 1_800_000_000_000;
  const row = (session, command, launch) => ({ session, window: 0, command, effectiveProvider: null, ...(launch ? { launch } : {}) });
  const rows = [row("quiet", "codex"), row("fresh", "codex"), row("unknown", "codex"), row("turn", "claude", { mode: null, account: null, status: "busy" }), row("server", "node")];
  const output = ["quiet", "turn", "server"].map(session => ({ session, window: 0, activity: now / 1000 - 90 })).concat({ session: "fresh", window: 0, activity: now / 1000 - 10 });
  assert.deepEqual(busySessions(settleQuietAgents(rows, output, now)), ["fresh", "unknown", "turn", "server"]);
});
