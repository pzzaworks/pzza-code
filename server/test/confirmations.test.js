import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";

const built = await build({ entryPoints: ["src/state/confirmations.ts"], bundle: true, write: false, format: "esm", platform: "node", logLevel: "silent" });
const { answerConfirmation, confirmAction, currentConfirmation } = await import(`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString("base64")}`);
const question = (title) => ({ title, message: `${title}?` });

test("a question taken back counts as no and leaves the others", async () => {
  const late = new AbortController();
  const answers = [confirmAction(question("first")), confirmAction(question("second"), late.signal), confirmAction(question("third"))];
  late.abort();
  assert.equal(await answers[1], false);
  assert.equal(currentConfirmation().title, "first");
  answerConfirmation(currentConfirmation(), true);
  assert.equal(await answers[0], true);
  assert.equal(currentConfirmation().title, "third");
  answerConfirmation(currentConfirmation(), false);
  assert.equal(await answers[2], false);
  assert.equal(currentConfirmation(), null);
});

test("a question answered in time stays answered", async () => {
  const late = new AbortController();
  const answer = confirmAction(question("first"), late.signal);
  answerConfirmation(currentConfirmation(), true);
  late.abort();
  assert.equal(await answer, true);
  assert.equal(await confirmAction(question("too late"), late.signal), false);
  assert.equal(currentConfirmation(), null);
});
