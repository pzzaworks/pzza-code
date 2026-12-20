import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";

const bundle = await build({ entryPoints: [new URL("../../src/terminal/wheelBatcher.ts", import.meta.url).pathname], bundle: true, format: "esm", write: false });
const { createWheelBatcher, wheelReport, MAX_BATCH, DRAW_TIMEOUT_MS } = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`);

// A batcher on a hand-run clock: frames and timers fire only when the test says.
function harness() {
  const sent = [];
  let frames = [];
  let timers = [];
  let handles = 0;
  const batcher = createWheelBatcher({
    send: reports => sent.push(reports),
    frame: callback => { frames.push({ id: ++handles, callback }); return handles; },
    cancelFrame: id => { frames = frames.filter(frame => frame.id !== id); },
    setTimer: (callback, ms) => { const timer = { id: ++handles, callback, ms }; timers.push(timer); return timer; },
    clearTimer: timer => { timers = timers.filter(entry => entry !== timer); },
  });
  return {
    batcher, sent,
    frame() { const due = frames; frames = []; for (const frame of due) frame.callback(); },
    timeout() { const due = timers; timers = []; for (const timer of due) timer.callback(); },
    pending: () => ({ frames: frames.length, timers: timers.map(timer => timer.ms) }),
  };
}

const up = (count, column = 10, row = 5) => wheelReport(-1, column, row, 0).repeat(count);

test("wheel reports are SGR presses for buttons 64 and 65 with modifier bits", () => {
  assert.equal(wheelReport(-1, 3, 7, 0), "\x1b[<64;3;7M");
  assert.equal(wheelReport(1, 3, 7, 8 | 16), "\x1b[<89;3;7M");
});

test("a burst of steps goes out as one write per frame", () => {
  const h = harness();
  for (let i = 0; i < 5; i++) h.batcher.step(-1, 10, 5, 0);
  assert.equal(h.sent.length, 0);
  assert.equal(h.pending().frames, 1);
  h.frame();
  assert.deepEqual(h.sent, [up(5)]);
});

test("the next write waits for the program to draw, and a backlog never grows past one batch", () => {
  const h = harness();
  h.batcher.step(-1, 10, 5, 0);
  h.frame();
  // Sixty more steps while the program is still drawing the first.
  for (let i = 0; i < 60; i++) h.batcher.step(-1, 10, 5, 0);
  h.frame();
  assert.equal(h.sent.length, 1);
  h.batcher.drew();
  assert.equal(h.pending().frames, 1);
  h.frame();
  assert.deepEqual(h.sent, [up(1), up(MAX_BATCH)]);
  // Nothing more was kept: the scroll stops when the fingers did.
  h.batcher.drew();
  h.frame();
  assert.equal(h.sent.length, 2);
});

test("a program that draws nothing does not hold the next batch past the timeout", () => {
  const h = harness();
  h.batcher.step(1, 4, 4, 0);
  h.frame();
  h.batcher.step(1, 4, 4, 0);
  assert.deepEqual(h.pending().timers, [DRAW_TIMEOUT_MS]);
  h.timeout();
  h.frame();
  assert.deepEqual(h.sent, [wheelReport(1, 4, 4, 0), wheelReport(1, 4, 4, 0)]);
});

test("turning the wheel the other way drops what was still going the first way", () => {
  const h = harness();
  for (let i = 0; i < 4; i++) h.batcher.step(-1, 10, 5, 0);
  h.batcher.step(1, 12, 6, 0);
  h.batcher.step(1, 12, 6, 0);
  h.frame();
  assert.deepEqual(h.sent, [wheelReport(1, 12, 6, 0).repeat(2)]);
});

test("a disposed batcher sends nothing and leaves no frame or timer behind", () => {
  const h = harness();
  h.batcher.step(-1, 1, 1, 0);
  h.frame();
  h.batcher.step(-1, 1, 1, 0);
  h.batcher.dispose();
  assert.deepEqual(h.pending(), { frames: 0, timers: [] });
  h.batcher.drew();
  h.batcher.step(-1, 1, 1, 0);
  assert.deepEqual(h.pending(), { frames: 0, timers: [] });
  assert.equal(h.sent.length, 1);
});
