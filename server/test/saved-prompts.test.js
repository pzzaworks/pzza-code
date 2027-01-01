import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";

const stored = new Map();
globalThis.localStorage = { getItem: (key) => stored.get(key) ?? null, setItem: (key, value) => stored.set(key, value) };
const built = await build({ entryPoints: ["src/state/prompts.ts"], bundle: true, write: false, format: "esm", platform: "node", logLevel: "silent" });
const load = (run) => import(`data:text/javascript;base64,${Buffer.from(`${built.outputFiles[0].text}\n// ${run}`).toString("base64")}`);

test("a prompt keeps its lines, also after the app opens again", async () => {
  const { addPrompt, usePrompts, updatePrompt, movePrompt } = await load(1);
  const prompt = addPrompt("  Review ", "\r\nCheck:\r\n\t- bugs\n\n- tests\n");
  assert.deepEqual([prompt.name, prompt.text], ["Review", "Check:\n  - bugs\n\n- tests"]);
  movePrompt(prompt.id, -1);
  updatePrompt("default-tests", "Tests", "one\ntwo");
  const again = await load(2);
  assert.deepEqual(again.usePrompts.getState().prompts, usePrompts.getState().prompts);
  assert.equal(again.usePrompts.getState().prompts.at(-2).text, prompt.text);
});

test("names stay one line and control characters are refused", async () => {
  const { validatePrompt, PROMPT_TEXT_MAX } = await load(3);
  assert.throws(() => validatePrompt("a\nb", "text"), /one line/);
  for (const text of ["a\x1b[201~b", "a\u2028b", "a\x00b"]) assert.throws(() => validatePrompt("n", text), /control characters/);
  assert.throws(() => validatePrompt("n", " \n\t "), /Write the prompt/);
  assert.throws(() => validatePrompt("n", "x".repeat(PROMPT_TEXT_MAX + 1)), /at most 8000/);
});
