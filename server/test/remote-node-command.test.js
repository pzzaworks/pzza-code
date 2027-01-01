// A device with no Node.js: the plain shell command that stands in for the script.
import test from "node:test";
import assert from "node:assert/strict";
import { remoteNodeCommand } from "../lib/shell.js";
import { remoteScript } from "./fixtures/remote-script.js";

test("without Node.js the fallback still finds Homebrew's tools", () => {
  const script = remoteScript(remoteNodeCommand("probe()", "tmux ls"));
  const missing = script.slice(script.indexOf("else "));
  assert.match(missing, /^else PATH="\$PATH:\/opt\/homebrew\/bin:\/usr\/local\/bin"; tmux ls; fi/);
});
