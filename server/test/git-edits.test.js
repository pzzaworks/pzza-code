import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";

const { outputFiles } = await build({ entryPoints: [new URL("../../src/gitEdits.ts", import.meta.url).pathname], bundle: true, format: "esm", platform: "node", write: false });
const { editsLabel, editsSentence } = await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].text).toString("base64")}`);
const edits = (value) => ({ changed: 0, fresh: 0, more: false, added: null, removed: null, ...value });
const label = (value) => Object.values(editsLabel(value)).filter(Boolean).join(" ");

test("a session's changes read as lines, with new files counted beside them", () => {
  assert.equal(label(edits({ changed: 4, fresh: 2, added: 53, removed: 6 })), "+53 −6 2 new");
  assert.equal(label(edits({ changed: 1, added: 7, removed: 0 })), "+7");
  assert.equal(label(edits({ changed: 1, added: 0, removed: 3 })), "−3");
  assert.equal(label(edits({ fresh: 2 })), "2 new");
  assert.equal(label(edits({ changed: 9, added: 12345, removed: 999 })), "+12.3K −999");
});

test("without lines to show, the files themselves count", () => {
  assert.equal(label(edits({ changed: 2, added: 0, removed: 0 })), "2 changed", "a picture or a moved file");
  assert.equal(label(edits({ changed: 300, fresh: 4 })), "304 changed");
  assert.equal(label(edits({ changed: 400, fresh: 100, more: true })), "500+ files");
  assert.equal(label(null), "Changes", "a device whose agent does not count yet");
});

test("the tooltip says it in full", () => {
  assert.equal(editsSentence(edits({ changed: 1, fresh: 1, added: 1, removed: 0 })), "1 changed file (1 line added, 0 removed), 1 new file, not committed");
  assert.equal(editsSentence(edits({ changed: 2 })), "2 changed files, not committed");
  assert.equal(editsSentence(edits({ changed: 400, fresh: 100, more: true })), "500 or more uncommitted files");
  assert.equal(editsSentence(undefined), "uncommitted changes");
});
