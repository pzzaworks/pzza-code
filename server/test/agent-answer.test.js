import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";

const built = await build({ entryPoints: ["src/agentAnswer.ts"], bundle: true, write: false, format: "esm", platform: "node", logLevel: "silent" });
const { AGENT_TIMED_OUT, AGENT_UNREACHABLE, AGENT_UNREADABLE, agentFailure, readableAnswer } = await import(`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString("base64")}`);

test("a dropped connection is told in the app's words", () => {
  const cause = new TypeError("Failed to fetch");
  const error = agentFailure(cause, new AbortController().signal);
  assert.equal(error.message, AGENT_UNREACHABLE);
  assert.equal(error.cause, cause);
  assert.equal(agentFailure(cause).message, AGENT_UNREACHABLE);
});

test("a request that ran out of time says so, one the app called off keeps its error", () => {
  const late = new AbortController();
  late.abort(new DOMException("signal timed out", "TimeoutError"));
  assert.equal(agentFailure(late.signal.reason, late.signal).message, AGENT_TIMED_OUT);
  const off = new AbortController();
  off.abort();
  assert.equal(agentFailure(off.signal.reason, off.signal), off.signal.reason);
});

test("an answer that is not JSON is unreadable, a JSON one is read as before", async () => {
  await assert.rejects(readableAnswer(new Response("<html>login</html>")).json(), { message: AGENT_UNREADABLE });
  assert.deepEqual(await readableAnswer(new Response('{"ok":true}')).json(), { ok: true });
});
