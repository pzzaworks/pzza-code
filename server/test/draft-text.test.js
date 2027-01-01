import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";

const entries = new Map([
  ["pzza.draft:old", JSON.stringify({ text: "From last time", at: Date.now() - 1000 })],
  ["pzza.draft:stale", JSON.stringify({ text: "Long ago", at: Date.now() - 90 * 86_400_000 })],
  ["pzza.draft:broken", "{"],
  ["pzza.theme", "nord"],
]);
globalThis.localStorage = new Proxy({
  getItem: (key) => entries.get(key) ?? null, setItem: (key, value) => void entries.set(key, value), removeItem: (key) => void entries.delete(key),
}, { ownKeys: () => [...entries.keys()], getOwnPropertyDescriptor: () => ({ enumerable: true, configurable: true }) });

const built = await build({ entryPoints: ["src/state/draftText.ts"], bundle: true, write: false, format: "esm", platform: "node", logLevel: "silent", banner: { js: `import { createRequire } from "node:module"; const require = createRequire(${JSON.stringify(import.meta.url)});` } });
const { draftText, forgetDraftText, keepDraftText } = await import(`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString("base64")}`);

test("unsent text is kept until it is sent, given up or back to what it was", () => {
  keepDraftText("note", "Half a thought");
  assert.equal(draftText("note"), "Half a thought");
  forgetDraftText("note");
  assert.equal(draftText("note"), undefined);
  keepDraftText("commit", "", "Task title");
  assert.equal(draftText("commit"), "", "an emptied field stays empty");
  keepDraftText("commit", "Task title", "Task title");
  assert.equal(draftText("commit"), undefined);
});

test("text from before a restart is back, and what is sent leaves the storage", () => {
  assert.equal(draftText("old"), "From last time");
  assert.equal(draftText("stale"), undefined);
  assert.deepEqual(["old", "stale", "broken"].map((key) => entries.has(`pzza.draft:${key}`)), [true, false, false]);
  assert.equal(entries.get("pzza.theme"), "nord");
  keepDraftText("old", "More");
  assert.equal(JSON.parse(entries.get("pzza.draft:old")).text, "More");
  forgetDraftText("old");
  assert.equal(entries.has("pzza.draft:old"), false);
});

test("only the newest texts are kept", () => {
  for (let index = 0; index < 130; index++) keepDraftText(`k${index}`, "x");
  assert.equal(draftText("k0"), undefined);
  assert.equal(draftText("k129"), "x");
});
