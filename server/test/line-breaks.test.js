import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";

async function load(entry) {
  const built = await build({
    entryPoints: [entry], bundle: true, write: false, format: "esm", platform: "node", logLevel: "silent",
    plugins: [{ name: "no-server", setup(api) {
      api.onResolve({ filter: /serverApi$/ }, ({ path }) => ({ path, namespace: "stub" }));
      api.onLoad({ filter: /.*/, namespace: "stub" }, () => ({ contents: "export const postGitReview = null;" }));
    } }],
  });
  return import(`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString("base64")}`);
}
const { normalizeLines, withLineBreaks } = await load("src/grid/lineBreaks.ts");
const { diffAgainstHead, revertEdit } = await load("src/grid/gitLines.ts");

let seed = 7;
const random = (limit) => { seed = (seed * 48271) % 2147483647; return seed % limit; };
const lines = () => Array.from({ length: random(8) }, () => ["a", "b", "c", "", "}", " x"][random(6)]);

test("an edited file keeps its own line breaks", () => {
  assert.equal(withLineBreaks("Xone\ntwo\nnew\n", "one\r\ntwo\r\n"), "Xone\r\ntwo\r\nnew\r\n");
  assert.equal(withLineBreaks("one\ntwo\nX\nthree\n", "one\r\ntwo\nthree\r\n"), "one\r\ntwo\nX\r\nthree\r\n");
  assert.equal(withLineBreaks("one\nTWO\nthree\n", "one\r\ntwo\nthree\r\n"), "one\r\nTWO\nthree\r\n");
  assert.equal(withLineBreaks("a\nb", "a\rc"), "a\rb");
  assert.equal(withLineBreaks("a\nb\n", "a\n"), "a\nb\n");
  assert.equal(withLineBreaks("a\nb\n", "a"), "a\nb\n");
  assert.equal(withLineBreaks("", "a\r\n"), "");
});

test("a file nobody changed is written back byte for byte", () => {
  for (let round = 0; round < 3000; round++) {
    const original = lines().map((line) => line + ["\n", "\r\n", "\r\n"][random(3)]).join("") + ["", "end"][random(2)];
    assert.equal(withLineBreaks(normalizeLines(original), original), original);
    const edited = lines().join("\n");
    assert.equal(normalizeLines(withLineBreaks(edited, original)), edited);
  }
});

test("reverting every change against HEAD gives HEAD back", () => {
  for (let round = 0; round < 3000; round++) {
    const head = lines().join("\n");
    let buffer = lines().join("\n");
    for (let step = 0; buffer !== head; step++) {
      assert.ok(step < 20, JSON.stringify([head, buffer]));
      const { changes } = diffAgainstHead(head, buffer);
      assert.ok(changes.length && changes.every((change) => change.to > change.from || change.oldTo > change.oldFrom), JSON.stringify([head, buffer, changes]));
      const starts = [0, ...Array.from(buffer.matchAll(/\n/g), (match) => match.index + 1)];
      // From the last one up, as positions above it stay.
      const edit = revertEdit(changes.at(-1), head.split("\n"), (line) => starts[line], (line) => (starts[line + 1] ?? buffer.length + 1) - 1, starts.length, buffer.length);
      buffer = buffer.slice(0, edit.from) + edit.insert + buffer.slice(edit.to);
    }
  }
});
