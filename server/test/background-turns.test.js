import assert from "node:assert/strict";
import test from "node:test";
import { createBackgroundTurns } from "../../src/backgroundTurns.ts";

const settle = () => new Promise((resolve) => setImmediate(resolve));

test("background work leaves connections free and a slow device holds back no other", async () => {
  const turn = createBackgroundTurns({ total: 4, perDevice: 2 });
  const started = [], finish = new Map();
  const task = (name) => () => { started.push(name); return new Promise((resolve, reject) => finish.set(name, { resolve, reject })); };
  const results = ["a1", "a2", "a3", "b1", "b2", "c1"].map((name) => turn(name[0], task(name)).catch((error) => error.message));
  await settle();
  assert.deepEqual(started, ["a1", "a2", "b1", "b2"]);
  // A failed task gives its turn back like any other.
  finish.get("b1").reject(new Error("offline"));
  await settle();
  assert.deepEqual(started, ["a1", "a2", "b1", "b2", "c1"]);
  finish.get("a1").resolve("a1");
  await settle();
  assert.equal(started.at(-1), "a3");
  for (const name of ["a2", "b2", "c1", "a3"]) finish.get(name).resolve(name);
  assert.deepEqual(await Promise.all(results), ["a1", "a2", "a3", "offline", "b2", "c1"]);
});
