import assert from "node:assert/strict";
import test from "node:test";
import { build } from "esbuild";

const built = await build({ entryPoints: [new URL("../../src/terminal/tileReconnect.ts", import.meta.url).pathname], bundle: true, write: false, format: "esm" });
const { closedLink, createTileReconnect } = await import(`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString("base64")}`);

function setup() {
  const timers = new Map();
  const state = { time: 0, attaches: 0, links: [], timers };
  let id = 0;
  state.reconnect = createTileReconnect({
    attach: () => { state.attaches++; }, onChange: (link) => state.links.push(link), random: () => 0.5, now: () => state.time,
    schedule: (callback, delay) => { timers.set(++id, { callback, delay }); return id; }, unschedule: (timer) => timers.delete(timer),
  });
  state.fire = () => {
    assert.equal(timers.size, 1);
    const [[timer, { callback, delay }]] = timers;
    timers.delete(timer);
    state.time += delay;
    callback();
    return delay;
  };
  return state;
}

test("only ssh's own status is a lost connection", () => {
  assert.equal(closedLink(255, "").phase, "lost");
  assert.equal(closedLink(0, "[exited]").phase, "ended");
  assert.equal(closedLink(0, "\u001b[?1049l[detached (from session api)]\r\n").phase, "detached");
  assert.equal(closedLink(1, "").phase, "failed");
});

test("a lost connection is tried again with growing pauses, then left to the user", () => {
  const state = setup();
  const delays = [];
  let settled = state.reconnect.closed({ phase: "lost" });
  while (!settled) { delays.push(state.fire()); settled = state.reconnect.closed({ phase: "lost" }); }
  assert.deepEqual(delays, [1000, 3000, 8000, 15000, 30000, 60000, 60000, 60000]);
  assert.equal(state.links.at(-1).phase, "lost");
  assert.equal(state.timers.size, 0);
  state.reconnect.wake();
  assert.equal(state.attaches, 9);
});

test("the pauses start over only after an attachment that lasted", () => {
  const state = setup();
  state.reconnect.closed({ phase: "lost" });
  state.fire();
  state.reconnect.attached();
  assert.equal(state.links.at(-1), null);
  state.time += 2000;
  state.reconnect.closed({ phase: "lost" });
  assert.equal(state.fire(), 3000);
  state.reconnect.attached();
  state.time += 20_000;
  state.reconnect.closed({ phase: "lost" });
  assert.equal(state.fire(), 1000);
});

test("an ended or detached session opens again only when asked", () => {
  for (const phase of ["ended", "detached", "failed"]) {
    const state = setup();
    assert.equal(state.reconnect.closed({ phase, message: "" }), true);
    state.reconnect.wake();
    assert.equal(state.timers.size, 0);
    assert.equal(state.attaches, 0);
    state.reconnect.retry();
    state.reconnect.retry();
    assert.equal(state.attaches, 1);
  }
});

test("a hidden tile stops trying", () => {
  const state = setup();
  state.reconnect.closed({ phase: "lost" });
  state.reconnect.cancel();
  assert.equal(state.timers.size, 0);
  assert.equal(state.links.at(-1), null);
});
