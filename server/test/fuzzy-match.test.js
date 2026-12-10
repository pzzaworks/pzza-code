import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

let fuzzyMatch;
let dir;
before(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "pzza-fuzzy-match-test-"));
  const outfile = path.join(dir, "fuzzy-match.mjs");
  await build({
    entryPoints: [fileURLToPath(new URL("../../src/fuzzyMatch.ts", import.meta.url))],
    outfile, bundle: true, format: "esm", platform: "node", logLevel: "silent",
  });
  ({ fuzzyMatch } = await import(pathToFileURL(outfile).href));
});
after(() => dir && rm(dir, { recursive: true, force: true }));

test("lowercase expansion keeps matches aligned with the original label", () => {
  assert.deepEqual(fuzzyMatch("notes", "İzmir notes")?.positions, [6, 7, 8, 9, 10]);
  assert.deepEqual(fuzzyMatch("s", "İzmir notes")?.positions, [10]);
  assert.deepEqual(fuzzyMatch("İ s", "İzmir notes")?.positions, [0, 10]);
});

test("lowercase expansion does not split supplementary characters or shift UTF-16 indexes", () => {
  assert.deepEqual(fuzzyMatch("𐐨s", "İ𐐀 notes")?.positions, [1, 2, 8]);
});

test("whole-string lowercase keeps contextual casing after an expansion", () => {
  assert.deepEqual(fuzzyMatch("ος", "İ ΟΣ")?.positions, [2, 3]);
});

test("blank queries, misses and ranking retain their behavior", () => {
  assert.deepEqual(fuzzyMatch("  ", "Notes"), { score: 0, positions: [] });
  assert.equal(fuzzyMatch("zzz", "Notes"), null);
  assert.ok(fuzzyMatch("ns", "New session").score > fuzzyMatch("ns", "Notifications").score);
});
