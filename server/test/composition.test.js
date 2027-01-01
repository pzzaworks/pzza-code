import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";

const built = await build({ entryPoints: ["src/ui/composition.ts"], bundle: true, write: false, format: "esm", platform: "node", logLevel: "silent" });
const { inputMethodKey, keepCompositionKeys } = await import(`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString("base64")}`);

test("the input method's Enter is told from a plain one, with or without isComposing", () => {
  assert.equal(inputMethodKey({ key: "Enter", keyCode: 229, isComposing: true }), true);
  assert.equal(inputMethodKey({ key: "Enter", keyCode: 229, isComposing: false }), true, "the Mac's web view clears isComposing first");
  assert.equal(inputMethodKey({ key: "Enter", keyCode: 13, isComposing: false }), false);
  assert.equal(inputMethodKey({ key: "Escape", keyCode: 229, isComposing: true }), true);
  assert.equal(inputMethodKey({ key: "a", keyCode: 229, isComposing: true }), false, "letters are typed as usual");
});

test("its keys reach no shortcut or field, except in a terminal or the code editor", (t) => {
  const saved = { window: globalThis.window, Element: globalThis.Element };
  t.after(() => { Object.assign(globalThis, saved); });
  class Element { constructor(own) { this.own = own; } closest() { return this.own ? this : null; } }
  const listeners = [];
  globalThis.Element = Element;
  globalThis.window = { addEventListener: (type, listener, capture) => listeners.push({ type, listener, capture }) };
  keepCompositionKeys();
  assert.deepEqual(listeners.map(({ type, capture }) => [type, capture]), [["keydown", true]]);
  const stopped = (keyCode, own) => {
    let count = 0;
    listeners[0].listener({ key: "Enter", keyCode, isComposing: false, target: new Element(own), stopImmediatePropagation: () => { count += 1; } });
    return count === 1;
  };
  assert.equal(stopped(229, false), true);
  assert.equal(stopped(13, false), false);
  assert.equal(stopped(229, true), false);
});
