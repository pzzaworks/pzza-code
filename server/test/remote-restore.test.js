import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

// The restore rules as the app bundles them (they have only type imports).
let rules;
let dir;
before(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "pzza-remote-restore-test-"));
  const outfile = path.join(dir, "remote-restore.mjs");
  await build({ entryPoints: [fileURLToPath(new URL("../../src/remoteRestore.ts", import.meta.url))], outfile, bundle: true, format: "esm", platform: "node", logLevel: "silent" });
  rules = await import(pathToFileURL(outfile).href);
});
after(() => rm(dir, { recursive: true, force: true }));

const UUID = "0b5c2a8e-3f41-4d7a-9c1e-5a6b7c8d9e0f";
const NOW = 1_800_000_000_000;
const DAY = 24 * 60 * 60 * 1000;
const claude = { id: "claude", mode: "plan", account: null, conversation: UUID };

const shell = (index = 0, extra = {}) => ({ index, panes: 1, command: "zsh", history: 2, path: "/home/dev", ...extra });
const layout = (boot, sessions = [], server = "") => ({ boot, server, sessions });
const record = (boot, sessions, at = NOW - DAY) => ({ boot, at, sessions });
const lost = [
  { name: "work", windows: [{ index: 0, path: "/home/dev/app", agent: claude }, { index: 3, path: "/home/dev/docs" }] },
  { name: "api", windows: [{ index: 1, path: "/srv/api", agent: { id: "codex", mode: null, account: null } }] },
];

test("nothing is restored without a restart of the device", () => {
  const { sessionsToRestore } = rules;
  assert.deepEqual(sessionsToRestore(undefined, layout("b2"), NOW), []);
  assert.deepEqual(sessionsToRestore(record("b1", lost), layout("b1"), NOW), [], "same boot: the sessions ended");
  assert.deepEqual(sessionsToRestore(record("", lost), layout("b2"), NOW), [], "unknown recorded boot");
  assert.deepEqual(sessionsToRestore(record("b1", lost), layout(""), NOW), [], "unknown current boot");
  assert.deepEqual(sessionsToRestore(record("b1", lost, NOW - rules.RECORD_MAX_AGE_MS - 1), layout("b2"), NOW), [], "record too old");
  assert.equal(rules.RECORD_MAX_AGE_MS, 7 * DAY);
});

test("after a restart the recorded sessions the device lost come back with their windows and agents", () => {
  const { sessionsToRestore } = rules;
  assert.deepEqual(sessionsToRestore(record("b1", lost), layout("b2"), NOW), lost);
  // A record exactly at the age limit still counts.
  assert.deepEqual(sessionsToRestore(record("b1", lost, NOW - rules.RECORD_MAX_AGE_MS), layout("b2"), NOW), lost);
  // A window without an agent carries no agent key.
  const [work] = sessionsToRestore(record("b1", lost), layout("b2"), NOW);
  assert.equal("agent" in work.windows[1], false);
});

test("a session a tile recreated empty is restored into, one in real use is not", () => {
  const { sessionsToRestore } = rules;
  const names = (sessions) => sessionsToRestore(record("b1", lost), layout("b2", sessions, "1 2"), NOW).map((session) => session.name);
  assert.deepEqual(names([{ name: "work", windows: [shell()] }]), ["work", "api"]);
  assert.deepEqual(names([{ name: "work", windows: [shell(0, { command: "-zsh" })] }]), ["work", "api"], "a login shell");
  assert.deepEqual(names([{ name: "work", windows: [shell(0, { command: "/bin/bash" })] }]), ["work", "api"]);
  assert.deepEqual(names([{ name: "work", windows: [shell(0, { history: 100 })] }]), ["work", "api"]);
  assert.deepEqual(names([{ name: "work", windows: [shell(0, { history: 101 })] }]), ["api"], "a shell with real output");
  assert.deepEqual(names([{ name: "work", windows: [shell(0, { command: "node" })] }]), ["api"], "a program running");
  assert.deepEqual(names([{ name: "work", windows: [shell(0, { panes: 2 })] }]), ["api"], "a split window");
  assert.deepEqual(names([{ name: "work", windows: [shell(0), shell(1)] }]), ["api"], "two windows");
  assert.deepEqual(names([{ name: "work", windows: [] }, { name: "api", windows: [shell()] }]), ["api"], "a session with no windows is not a placeholder");
});

test("sessions that cannot be restored are skipped", () => {
  const { sessionsToRestore } = rules;
  const window = [{ index: 0, path: "/x" }];
  const sessions = [
    { name: "pzza-v-1", windows: window }, { name: "pzza-quick-chat", windows: window }, { name: "bad;name", windows: window },
    { name: " lead", windows: window }, { name: "x".repeat(129), windows: window }, { name: "empty", windows: [] }, { name: "ok", windows: window },
  ];
  assert.deepEqual(sessionsToRestore(record("b1", sessions), layout("b2"), NOW), [{ name: "ok", windows: window }]);
});

test("isPlaceholder and isShell read the device's window shape", () => {
  const { isPlaceholder, isShell } = rules;
  assert.equal(isPlaceholder([shell()]), true);
  assert.equal(isPlaceholder([]), false);
  assert.equal(isPlaceholder([shell(0, { command: "claude" })]), false);
  for (const command of ["zsh", "-zsh", "/usr/local/bin/fish", "BASH", "sh", "login"]) assert.equal(isShell(command), true, command);
  for (const command of ["", "node", "sleep", "zshx"]) assert.equal(isShell(command), false, command);
});

const row = (session, window, command, launch) => ({
  session, window, active: true, panes: 1, command, effectiveModel: null, effectiveProvider: null, effectiveModelEvidence: null, ...(launch ? { launch } : {}),
});
const agentOf = (item) => (["claude", "codex"].includes(item.command) ? item.command : undefined);

test("recordFrom keeps each window's agent from the activity rows", () => {
  const { recordFrom } = rules;
  const current = layout("b2", [
    { name: "work", windows: [shell(0, { path: "/home/dev/app" }), shell(1, { path: "/home/dev/lib" }), shell(2, { path: "/home/dev/x" }), shell(3, { path: "" })] },
    { name: "pzza-v-9", windows: [shell()] },
    { name: "pzza-quick-chat", windows: [shell()] },
    { name: "odd.name", windows: [shell()] },
  ]);
  const rows = [
    row("work", 0, "claude", { mode: "plan", account: "/home/dev/.claude-work", conversation: UUID }),
    row("work", 1, "codex"),
    row("work", 2, "claude", { mode: "auto", account: "/home/dev/weird", accountUnusable: true }),
    row("work", 3, "zsh"),
    row("pzza-v-9", 0, "claude", { mode: "plan" }),
  ];
  assert.deepEqual(recordFrom(current, rows, undefined, agentOf, NOW), {
    boot: "b2", at: NOW,
    sessions: [{ name: "work", windows: [
      { index: 0, path: "/home/dev/app", agent: { id: "claude", mode: "plan", account: "/home/dev/.claude-work", conversation: UUID } },
      { index: 1, path: "/home/dev/lib", agent: { id: "codex", mode: null, account: null } },
      // An agent whose account folder cannot be passed back stays at the shell.
      { index: 2, path: "/home/dev/x" },
      { index: 3, path: "" },
    ] }],
  });
});

test("recordFrom keeps the agents recorded before when the activity rows are unavailable", () => {
  const { recordFrom } = rules;
  const previous = record("b1", [
    { name: "work", windows: [{ index: 0, path: "/old", agent: claude }, { index: 1, path: "/old", agent: { id: "codex", mode: null, account: null } }] },
    { name: "other", windows: [{ index: 2, path: "/old", agent: claude }] },
  ]);
  const current = layout("b1", [
    { name: "work", windows: [shell(0, { path: "/new" }), shell(2, { path: "/new" })] },
    { name: "fresh", windows: [shell(2)] },
  ]);
  assert.deepEqual(recordFrom(current, null, previous, agentOf, NOW), {
    boot: "b1", at: NOW,
    sessions: [
      { name: "work", windows: [{ index: 0, path: "/new", agent: claude }, { index: 2, path: "/new" }] },
      { name: "fresh", windows: [{ index: 2, path: "/home/dev" }] },
    ],
  });
  // With rows (even none), the rows decide: an agent that is gone is not kept.
  assert.deepEqual(recordFrom(current, [], previous, agentOf, NOW).sessions[0].windows, [{ index: 0, path: "/new" }, { index: 2, path: "/new" }]);
  assert.deepEqual(recordFrom(current, null, undefined, agentOf, NOW).sessions[0].windows, [{ index: 0, path: "/new" }, { index: 2, path: "/new" }]);
});

test("parseDeviceRecord rejects malformed records", () => {
  const { parseDeviceRecord } = rules;
  for (const value of [null, undefined, "x", 3, [], {}, { boot: 1, at: 1, sessions: [] }, { boot: "b", at: "1", sessions: [] }, { boot: "b", at: 1, sessions: {} }, { boot: "b", at: 1 }]) {
    assert.equal(parseDeviceRecord(value), undefined, JSON.stringify(value));
  }
});

test("parseDeviceRecord keeps the valid parts of a record", () => {
  const { parseDeviceRecord } = rules;
  const parsed = parseDeviceRecord({
    boot: "b1", at: NOW, extra: true,
    sessions: [
      null, "work", { name: "pzza-v-1", windows: [{ index: 0, path: "/a" }] }, { name: "bad;name", windows: [{ index: 0, path: "/a" }] },
      { name: "no windows", windows: "x" },
      { name: "all bad", windows: [{ index: -1, path: "/a" }, { index: 1.5, path: "/a" }, { index: "2", path: "/a" }, { index: 0, path: 5 }, null] },
      { name: "ok", windows: [
        { index: 0, path: "/a", agent: { id: "claude", mode: 3, account: "/home/dev/.claude", conversation: 7, junk: 1 } },
        { index: 2, path: "/b", agent: { mode: "plan" } },
        { index: 4, path: "", agent: { id: "codex", mode: "auto", account: null, conversation: UUID } },
        { index: 5, path: "/c", agent: "claude" },
      ] },
    ],
  });
  assert.deepEqual(parsed, {
    boot: "b1", at: NOW,
    sessions: [{ name: "ok", windows: [
      { index: 0, path: "/a", agent: { id: "claude", mode: null, account: "/home/dev/.claude" } },
      { index: 2, path: "/b" },
      { index: 4, path: "", agent: { id: "codex", mode: "auto", account: null, conversation: UUID } },
      { index: 5, path: "/c" },
    ] }],
  });
  // A saved record survives the JSON round trip it is stored with.
  assert.deepEqual(parseDeviceRecord(JSON.parse(JSON.stringify(parsed))), parsed);
});

test("sessions the device did not answer for are tried again, the others never twice", () => {
  const { recordAfterRestore, sessionsToRestore } = rules;
  const before = record("b1", lost);
  const done = recordAfterRestore(before, "b2", [], NOW);
  assert.deepEqual(sessionsToRestore(done, layout("b2"), NOW), []);
  const partly = recordAfterRestore(before, "b2", ["api"], NOW);
  assert.deepEqual(sessionsToRestore(partly, layout("b2"), NOW).map((session) => session.name), ["api"]);
});

test("a boot time recorded for a Mac is not taken for another boot", () => {
  assert.equal(rules.parseDeviceRecord(record("{ sec = 1800000000, usec = 1 } Fri Jan 1", lost)), undefined);
});
