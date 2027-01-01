import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";

const built = await build({ stdin: { contents: `export * from "./src/theme/themes.ts"; export * from "./src/theme/types.ts";`, resolveDir: process.cwd(), loader: "ts" }, bundle: true, write: false, format: "esm", platform: "node", logLevel: "silent" });
const { allThemes, contrastRatio, primaryFill, readable, terminalPalette, textVisibilityVars, themeById } = await import(`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString("base64")}`);

test("the interface reads in every theme", () => {
  for (const { id, chrome } of allThemes()) {
    const reads = (text, surfaces, ratio) => { for (const surface of surfaces) assert.ok(contrastRatio(chrome[text], chrome[surface]) >= ratio, `${id}: ${text} on ${surface}`); };
    reads("text", ["bg", "surface"], 7);
    reads("muted", ["bg", "surface", "surfaceAlt", "hover"], 4.5);
    reads("selectedText", ["selected"], 4.5);
    for (const status of ["success", "warning", "danger"]) reads(status, ["bg", "surface"], 4.5);
    reads("accentText", ["accent"], 4.5);
  }
});

test("a main button stands out from the panel and its label reads, in every theme", () => {
  for (const { id, chrome } of allThemes()) {
    const { fill, text } = primaryFill(chrome);
    assert.ok(contrastRatio(text, fill) >= 4.5, `${id}: label ${contrastRatio(text, fill)}`);
    for (const surface of ["bg", "surface"]) assert.ok(contrastRatio(fill, chrome[surface]) >= 4, `${id}: fill on ${surface}`);
  }
});

test("accent text and the grey of a chosen row read in every theme, at any text visibility", () => {
  for (const { id, appearance, chrome } of allThemes()) for (const visibility of [0, 50, 100]) {
    const vars = textVisibilityVars(chrome, appearance, visibility);
    for (const surface of ["bg", "surface", "surfaceAlt"]) assert.ok(contrastRatio(vars["--accent-foreground"], chrome[surface]) >= 4.5, `${id}: accent text on ${surface} at ${visibility}`);
    for (const surface of ["selected", "surfaceAlt"]) assert.ok(contrastRatio(vars["--selected-muted"], chrome[surface]) >= 4.5, `${id}: chosen row on ${surface} at ${visibility}`);
  }
});

test("a color that reads is left alone, and the terminal keeps every color of its scheme", () => {
  assert.equal(readable("#1f2328", ["#ffffff"], 7, "light"), "#1f2328");
  assert.equal(readable("#777777", ["#000000"], 21, "dark"), "#ffffff");
  const lifted = readable("#93a1a1", ["#fdf6e3"], 4.5, "light");
  assert.ok(contrastRatio(lifted, "#fdf6e3") >= 4.5 && contrastRatio(lifted, "#fdf6e3") < 4.7, lifted);
  assert.equal(terminalPalette(themeById("dracula"), false, false).red, "#ff5555");
});
