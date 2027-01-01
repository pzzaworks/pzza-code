import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";

async function load(file) {
  const { outputFiles } = await build({ entryPoints: [new URL(`../../src/grid/${file}`, import.meta.url).pathname], bundle: true, format: "esm", platform: "node", write: false });
  return import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].text).toString("base64")}`);
}
const { waitingSessions, shortAge } = await load("waiting.ts");
const notice = (tileId, event, createdAt, extra = {}) => ({ id: `${tileId}-${createdAt}`, category: "terminal", event, title: "Title", body: "", createdAt, read: false, target: { tileId }, ...extra });

test("the session that asked first leads, and the finished ones follow", () => {
  const list = waitingSessions([notice("new", "agent-permission", 900), notice("done", "agent-finished", 100), notice("old", "agent-permission", 300), notice("gone", "terminal-exit", 50)]);
  assert.deepEqual(list.map(({ tileId, kind }) => [tileId, kind]), [["old", "asks"], ["new", "asks"], ["done", "done"], ["gone", "ended"]]);
});

test("several notices of one session are one row: the most pressing, since the first, in the newest words", () => {
  const items = [notice("a", "agent-permission", 500, { body: "\n Run npm test? \nmore" }), notice("a", "agent-finished", 600, { body: "3 files changed" }), notice("a", "agent-permission", 200, { body: "Older" })];
  for (const order of [items, [...items].reverse()]) assert.deepEqual(waitingSessions(order), [{ tileId: "a", kind: "asks", since: 200, text: "Run npm test?" }]);
});

test("read notices and notices about no session wait for nobody", () => {
  assert.deepEqual(waitingSessions([notice("a", "agent-permission", 1, { read: true }), { ...notice("b", "sync-error", 1), target: { section: "sync" } }, { ...notice("c", "sync-error", 1), target: undefined }]), []);
});

test("an age takes a few letters", () => {
  const minute = 60000;
  assert.deepEqual([0, 30000, minute, 59 * minute, 60 * minute, 1439 * minute, 1440 * minute, -5].map((age) => shortAge(0, age)), ["now", "now", "1m", "59m", "1h", "23h", "1d", "now"]);
});
