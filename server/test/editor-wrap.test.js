import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";

const built = await build({ entryPoints: ["src/grid/editorWrap.ts"], bundle: true, write: false, format: "esm", platform: "node", logLevel: "silent", banner: { js: `import { createRequire } from "node:module"; const require = createRequire(${JSON.stringify(import.meta.url)});` } });
const { editorWraps, savedWrap, toggleEditorWrap, wrapKind } = await import(`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString("base64")}`);

test("text wraps and code does not, until each is changed on its own", () => {
  assert.equal(wrapKind("/p/README.md"), "prose");
  assert.equal(wrapKind("/p/notes.TXT"), "prose");
  assert.equal(wrapKind("/p/md.ts"), "code");
  assert.deepEqual([editorWraps("a.md"), editorWraps("a.ts")], [true, false]);
  toggleEditorWrap("b.ts");
  assert.deepEqual([editorWraps("a.md"), editorWraps("a.ts")], [true, true]);
  toggleEditorWrap("b.md");
  assert.deepEqual([editorWraps("a.md"), editorWraps("a.ts")], [false, true]);
});

test("a saved choice that cannot be read is the default", () => {
  for (const raw of [null, "", "{", "[]", '"on"', '{"prose":"no"}']) assert.deepEqual(savedWrap(raw), { prose: true, code: false }, String(raw));
  assert.deepEqual(savedWrap('{"prose":false}'), { prose: false, code: false });
});
