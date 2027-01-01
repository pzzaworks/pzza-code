import assert from "node:assert/strict";
import { test } from "node:test";
import { pathFilter } from "../lib/path-filter.js";

const FILES = ["README.md", "src/app.ts", "src/app.test.ts", "src/ui/Menu.tsx", "packages/web/src/index.ts", "docs/src.md", "notes/ü b.txt"];
const kept = (text) => FILES.filter(pathFilter(text));

test("a name fits anywhere, a path from the searched folder, and a folder covers what is in it", () => {
  assert.deepEqual(kept("src"), ["src/app.ts", "src/app.test.ts", "src/ui/Menu.tsx", "packages/web/src/index.ts"]);
  assert.deepEqual(kept("/src"), ["src/app.ts", "src/app.test.ts", "src/ui/Menu.tsx"]);
  assert.deepEqual(kept("./src/ui"), ["src/ui/Menu.tsx"]);
  assert.deepEqual(kept("readme.md, menu.tsx"), ["README.md", "src/ui/Menu.tsx"]);
  assert.deepEqual(kept("app.ts/"), [], "a slash at the end names a folder");
  assert.deepEqual(kept("ü b.txt".normalize("NFD")), ["notes/ü b.txt"]);
});

test("stars stay within a name, two of them cross folders", () => {
  assert.deepEqual(kept("*.ts"), ["src/app.ts", "src/app.test.ts", "packages/web/src/index.ts"]);
  assert.deepEqual(kept("src/*.ts"), ["src/app.ts", "src/app.test.ts"]);
  assert.deepEqual(kept("packages/**/*.ts"), ["packages/web/src/index.ts"]);
  assert.deepEqual(kept("src/**/app.t?"), ["src/app.ts"]);
});

test("an exclamation mark leaves files out, alone or from the ones named", () => {
  assert.deepEqual(kept("src, !*.test.*, !ui"), ["src/app.ts", "packages/web/src/index.ts"]);
  assert.deepEqual(kept("!src, ! docs"), ["README.md", "notes/ü b.txt"]);
  for (const nothing of ["", " , ", "!", "/", "./"]) assert.equal(pathFilter(nothing), null, nothing);
});

test("signs of other pattern languages are plain letters, and many stars stay quick", () => {
  assert.equal(pathFilter("[a].ts")("a.ts"), false);
  assert.equal(pathFilter("[a].ts")("app/[a].ts"), true);
  const began = performance.now();
  assert.equal(pathFilter("*a".repeat(200) + "b")(`${"a".repeat(250)}/${"a".repeat(250)}`), false);
  assert.ok(performance.now() - began < 500);
});
