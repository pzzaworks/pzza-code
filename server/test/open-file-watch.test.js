import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";

globalThis.localStorage ??= { getItem: () => null, setItem() {}, removeItem() {} };
const built = await build({ stdin: { contents: `export { textEdits } from "./openFileWatch.ts"; export { EditorState } from "@codemirror/state";`, resolveDir: "src/grid", loader: "ts" },
  bundle: true, write: false, format: "esm", platform: "node", logLevel: "silent", banner: { js: `import { createRequire } from "node:module"; const require = createRequire(${JSON.stringify(import.meta.url)});` } });
const { textEdits, EditorState } = await import(`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString("base64")}`);

test("a newer version of the open file leaves the cursor at the text it was at", () => {
  const before = Array.from({ length: 300 }, (_, index) => `line ${index}`).join("\n");
  const after = `new first\n${before.replace("line 299", "the end")}`;
  const state = EditorState.create({ doc: before, selection: { anchor: before.indexOf("line 150") + 4 } });
  const next = state.update({ changes: textEdits(before, after) }).state;
  assert.equal(next.doc.toString(), after);
  assert.equal(next.selection.main.head, after.indexOf("line 150") + 4);
});

test("any text turns into any other", () => {
  for (const [before, after] of [["", "a\n"], ["a\n", ""], ["one\ntwo\n", "two\none\n"], ["ağaç 🌲", "🌲 ağaç"], ["x".repeat(5000), "y".repeat(4000)]]) {
    const state = EditorState.create({ doc: before });
    assert.equal(state.update({ changes: textEdits(before, after) }).state.doc.toString(), after);
  }
  assert.deepEqual(textEdits("same", "same"), []);
});
