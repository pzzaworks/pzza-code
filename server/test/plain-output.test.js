// Terminal output shown outside a terminal: checks, container logs, Git messages.
import assert from "node:assert/strict";
import test from "node:test";
import { cleanLogLines } from "../lib/device-docker.js";
import { plainOutput, stripEscapes } from "../lib/plain-output.js";
import { cleanCheckOutput } from "../lib/tasks.js";

test("every kind of escape sequence goes, the text around it stays", () => {
  assert.equal(stripEscapes("\x1b[1;32mok\x1b(B\x1b[m done\x1b7\x1b="), "ok done");
  assert.equal(stripEscapes("\x1b[38:2:1:2:3mred\x1b[0m"), "red");
  assert.equal(stripEscapes("\x1b]8;;https://example.com\x1b\\link\x1b]8;;\x1b\\ after"), "link after");
  assert.equal(stripEscapes("\x1bP1$r0m\x1b\\text"), "text");
  // An unfinished title does not swallow the lines after it.
  assert.equal(stripEscapes("\x1b]0;title\nnext"), "\nnext");
  assert.equal(stripEscapes("x [32m y (B 7 \\ z"), "x [32m y (B 7 \\ z");
});

test("a line rewritten in place keeps only its last state", () => {
  assert.equal(plainOutput("first\na 10%\ra 50%\ra 100%\r\nlast\r\n"), "first\na 100%\nlast\n");
  assert.equal(plainOutput("a 10%\ra 20%\r"), "a 20%");
  assert.equal(plainOutput("one\r\r\ntwo\tthree\x07"), "one\ntwo\tthree");
});

test("check output and container logs are cleaned the same way", () => {
  assert.equal(cleanCheckOutput(Buffer.from("a 10%\ra 100%\nok\x1b(B\x1b[m done\r\n")), "a 100%\nok done\n");
  assert.deepEqual(cleanLogLines("a 10%\ra 100%\nok\x1b(B\x1b[m\tdone\r\n"), ["a 100%", "ok  done"]);
});

test("very long lines cost no more than their length", () => {
  const line = "x".repeat(8000);
  const started = performance.now();
  const text = plainOutput(`${line}\n`.repeat(400));
  assert.equal(text.length, 400 * 8001);
  assert.ok(performance.now() - started < 1000, "a search from every start of a line takes half a minute here");
});
