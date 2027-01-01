import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";

globalThis.localStorage ??= { getItem: () => null, setItem() {}, removeItem() {} };
const built = await build({ stdin: { contents: `export { followComments, movedLine, movedLines } from "./diffPlace.ts"; export { useDiffReview } from "./diffReview.ts";`, resolveDir: "src/grid", loader: "ts" },
  bundle: true, write: false, format: "esm", platform: "node", logLevel: "silent", banner: { js: `import { createRequire } from "node:module"; const require = createRequire(${JSON.stringify(import.meta.url)});` } });
const { followComments, movedLine, movedLines, useDiffReview } = await import(`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString("base64")}`);
const lines = (...names) => `${names.join("\n")}\n`;

test("a line is found again in a newer version of its file", () => {
  const before = lines("a", "b", "c", "d", "e");
  assert.equal(movedLine(before, before, 3), 3);
  assert.equal(movedLine(before, lines("new", "a", "b", "c", "d", "e"), 3), 4, "a line above it");
  assert.equal(movedLine(before, lines("a", "b", "new", "c", "d", "e"), 3), 4, "a line right above it");
  assert.equal(movedLine(before, lines("a", "b", "c", "new", "d", "e"), 3), 3, "a line right below it");
  assert.equal(movedLine(before, lines("c", "d", "e"), 3), 1);
  assert.equal(movedLine(before, lines("a", "b", "C!", "d", "e"), 3), 3, "rewritten");
  assert.equal(movedLine(before, lines("a", "b", "d", "e"), 3), 3, "gone: what took its place");
  assert.equal(movedLine(before, lines("a", "x", "e"), 4), 2, "three lines became one");
});

test("selected lines follow the side they are on", () => {
  const from = { before: lines("a", "b", "c"), after: lines("a", "B", "c") };
  const to = { before: from.before, after: lines("new", "a", "B", "c") };
  assert.deepEqual(movedLines(from, to, { side: "new", from: 2, to: 3, removed: false }), { side: "new", from: 3, to: 4, removed: false });
  assert.deepEqual(movedLines(from, to, { side: "old", from: 2, to: 2, removed: true }), { side: "old", from: 2, to: 2, removed: true });
});

test("pending comments stay on their lines while an agent goes on writing", () => {
  const review = () => useDiffReview.getState();
  const first = { before: lines("a", "b"), after: lines("a", "B") };
  followComments("tile", "one.ts", first);
  review().add("tile", { path: "one.ts", lines: { side: "new", from: 2, to: 2, removed: false }, note: "why?" });
  review().add("tile", { path: "two.ts", lines: { side: "new", from: 2, to: 2, removed: false }, note: "and this?" });
  const second = { before: first.before, after: lines("x", "y", "a", "B") };
  followComments("tile", "one.ts", second);
  followComments("tile", "one.ts", second);
  assert.deepEqual(review().comments.tile.map(({ path, lines: at }) => [path, at.from, at.to]), [["one.ts", 4, 4], ["two.ts", 2, 2]]);
  followComments("other", "one.ts", first);
  assert.equal(review().comments.tile[0].lines.from, 4);
});
