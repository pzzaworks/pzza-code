import assert from "node:assert/strict";
import test from "node:test";
import { currentSession } from "../lib/current-session.js";

const run = async (command) => command === "ps"
  ? "    1     0\n  100     1\n  200   100\n  300   200\n  400   300\n  900     1\n"
  // The app's own view of a session lists the same pane.
  : "200\t2\tapi server\t/Users/dev/my project\n200\t2\tpzza-v-1\t/Users/dev/my project\n500\t0\tother\t/tmp\n";

test("a process belongs to the session whose pane it was started from, however deep", async () => {
  const session = { inPzzaCode: true, session: "api server", window: 2, cwd: "/Users/dev/my project" };
  assert.deepEqual(await currentSession(400, { run, tmux: [] }), session);
  assert.deepEqual(await currentSession(200, { run, tmux: [] }), session);
});

test("a process outside every pane, or without a terminal server, is outside PzzaCode", async () => {
  assert.deepEqual(await currentSession(900, { run, tmux: [] }), { inPzzaCode: false });
  assert.deepEqual(await currentSession(400, { run: async () => "", tmux: [] }), { inPzzaCode: false });
  await assert.rejects(currentSession(0, { run, tmux: [] }), /Invalid process ID/);
});
