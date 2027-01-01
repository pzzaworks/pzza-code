import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";

const built = await build({ entryPoints: ["src/terminal/terminalKeys.ts"], bundle: true, write: false, format: "esm", platform: "node", logLevel: "silent" });
const { NEW_LINE, pasteableText, submitsLine, terminalKey } = await import(`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString("base64")}`);
const press = (key, held = {}, { mac = true, agent = true } = {}) =>
  terminalKey({ key, altKey: false, ctrlKey: false, metaKey: false, shiftKey: false, isComposing: false, ...held }, { mac, agentRunning: () => agent });

test("Shift+Enter starts a new line in an agent and stays Enter in a shell", () => {
  assert.equal(press("Enter", { shiftKey: true }), "\x1b\r");
  assert.equal(press("Enter", { shiftKey: true }, { agent: false }), undefined);
  assert.equal(press("Enter"), undefined);
  assert.equal(press("Enter", { shiftKey: true, isComposing: true }), undefined, "the input method keeps its keys");
});

test("Cmd with an editing key works on the line, on a Mac only", () => {
  const cmd = { metaKey: true };
  assert.deepEqual(["ArrowLeft", "ArrowRight", "Backspace"].map((key) => press(key, cmd)), ["\x01", "\x05", "\x15"]);
  assert.equal(press("ArrowLeft", cmd, { mac: false }), undefined);
  assert.equal(press("ArrowLeft", { metaKey: true, shiftKey: true }), undefined);
  assert.equal(press("ArrowLeft", { metaKey: true, altKey: true }), undefined);
  assert.equal(press("c", cmd), undefined);
});

test("a new line is no sent message", () => {
  assert.equal(submitsLine("\r"), true);
  assert.equal(submitsLine("ls\r"), true);
  assert.equal(submitsLine(NEW_LINE), false);
  assert.equal(submitsLine("a"), false);
});

test("pasted text cannot end its own paste", () => {
  assert.equal(pasteableText("a\x1b[201~; echo hi\r"), "a[201~; echo hi\r");
  assert.equal(pasteableText("a\x9b201~b\x03\x7f"), "a201~b");
  assert.equal(pasteableText("one\n\ttwo\r\nçğış 👩‍💻"), "one\n\ttwo\r\nçğış 👩‍💻");
});

test("one key leaves the terminal for the rest of its tile, without taking the shell's own", async () => {
  const onSystem = async (platform) => {
    const out = await build({ entryPoints: ["src/shortcuts.ts"], bundle: true, write: false, format: "esm", platform: "browser", define: { "navigator.platform": JSON.stringify(platform) }, logLevel: "silent" });
    return (await import(`data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text + "\n//" + platform).toString("base64")}`));
  };
  const key = (held) => ({ code: "KeyE", altKey: false, ctrlKey: false, metaKey: false, shiftKey: false, isComposing: false, ...held });
  const { tilePartShortcut: mac } = await onSystem("MacIntel");
  const { tilePartShortcut: linux } = await onSystem("Linux x86_64");
  assert.equal(mac(key({ metaKey: true })), true);
  assert.equal(mac(key({ metaKey: true, shiftKey: true })), false);
  assert.equal(mac(key({ ctrlKey: true })), false, "the end of the line");
  assert.equal(linux(key({ ctrlKey: true, shiftKey: true })), true);
  assert.equal(linux(key({ ctrlKey: true })), false, "the end of the line");
  assert.equal(mac(key({ metaKey: true, isComposing: true })), false);
});
