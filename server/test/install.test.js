// The Add a device install hands a password-protected sudo to a terminal and
// waits for that run's result file on the device: only this run's result counts.
import assert from "node:assert/strict";
import test from "node:test";
import { needsTerminalLine, parseInstallResult } from "../lib/install.js";

const id = "0123456789abcdef0123456789abcdef";

test("only the waiting run's own result ends the wait", () => {
  assert.equal(parseInstallResult(`ok ${id}\n`, id), "ok");
  assert.equal(parseInstallResult(`failed ${id}`, id), "failed");
  // Nothing yet, or a result an earlier run left behind.
  assert.equal(parseInstallResult("", id), null);
  assert.equal(parseInstallResult("ok fedcba9876543210fedcba9876543210", id), null);
  assert.equal(parseInstallResult(`running ${id}`, id), null);
  assert.equal(parseInstallResult(`ok ${id.slice(1)}`, id), null);
});

test("the hand-off line carries the run id the dialog opens its terminal with", () => {
  assert.match(needsTerminalLine(id), new RegExp(`^==> NEEDS TERMINAL ${id}\\b`));
});
