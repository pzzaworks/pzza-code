import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";

const { outputFiles } = await build({ entryPoints: [new URL("../../src/ui/promptFileList.ts", import.meta.url).pathname], bundle: true, format: "esm", platform: "node", write: false });
const { addFiles, attachedPrompt, splitAttached, PROMPT_FILES_MAX } = await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].text).toString("base64")}`);
const picture = (name, type = "image/png") => ({ name, file: new File(["x"], name, { type }) });

test("files of one name are told apart, whatever their case, and the copy carries the new name", () => {
  const files = addFiles(addFiles([], [picture("image.png"), picture("image.png")]), [picture("Image.PNG"), { name: "notes", path: "/a/notes" }, { name: "notes", path: "/b/notes" }]);
  assert.deepEqual(files.map((item) => item.name), ["image.png", "image-2.png", "Image-3.PNG", "notes", "notes-2"]);
  assert.deepEqual(files.map((item) => item.file?.name), ["image.png", "image-2.png", "Image-3.PNG", undefined, undefined]);
  assert.equal(files[1].file.type, "image/png");
  assert.equal(new Set(files.map((item) => item.key)).size, files.length);
});

test("a pasted picture without an ending gets the one of its kind", () => {
  assert.deepEqual(addFiles([], [picture("image", "image/jpeg"), picture("clipboard-image"), { name: "Makefile", file: new File(["x"], "Makefile") }]).map((item) => item.name), ["image.jpg", "clipboard-image.png", "Makefile"]);
});

test("a path counts once, and too many files change nothing", () => {
  const files = addFiles([], [{ name: "src", path: "/a/src" }, { name: "src", path: "/a/src" }]);
  assert.equal(files.length, 1);
  assert.throws(() => addFiles(files, Array.from({ length: PROMPT_FILES_MAX }, (_, index) => picture(`${index}.png`))), /at most 8/);
  assert.equal(files.length, 1);
});

test("the prompt names its files, one on a line, and can be files alone", () => {
  assert.equal(attachedPrompt("  Fix the header \n", ["/tmp/a b.png"]), "Fix the header\n\nAttached file:\n/tmp/a b.png");
  assert.equal(attachedPrompt("", ["/a", "/b"]), "Attached files:\n/a\n/b");
  assert.equal(attachedPrompt("As it is ", []), "As it is ");
});

test("a sent prompt comes apart again, and words that only look like it stay words", () => {
  for (const [words, paths] of [["Fix the header", ["/tmp/a b.png"]], ["", ["/a", "/b"]], ["One\n\ntwo", ["/x/y"]]]) assert.deepEqual(splitAttached(attachedPrompt(words, paths)), { words, paths });
  for (const prompt of ["Plain words", "Attached files:\nsee the folder", "Attached file:\n/a\nand then more"]) assert.deepEqual(splitAttached(prompt), { words: prompt, paths: [] });
});
