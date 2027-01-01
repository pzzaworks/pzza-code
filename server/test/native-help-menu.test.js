import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { build } from "esbuild";

// The Mac menu is built natively, so its Help topics are written out a second
// time; a page added to Help has to be added there too.
test("the Mac Help menu has the app's Help topics, in its order and words", async () => {
  const built = await build({
    stdin: { contents: `export { HELP_SECTIONS, helpLabel } from "./src/panels/helpTopics.ts";`, resolveDir: process.cwd(), loader: "ts" },
    bundle: true, write: false, format: "esm", platform: "node", jsx: "automatic", logLevel: "silent", define: { "process.env.NODE_ENV": '"production"' }, banner: { js: `import { createRequire } from "node:module"; const require = createRequire("${import.meta.url}");` },
  });
  const { HELP_SECTIONS, helpLabel } = await import(`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString("base64")}`);
  const rust = await readFile(new URL("../../src-tauri/src/menu.rs", import.meta.url), "utf8");
  const source = rust.slice(rust.indexOf("let groups"), rust.indexOf("for (label, topics) in groups"));
  const menu = [...source.matchAll(/"([^"]+)",\s*(?:&\[|"([^"]+)")/g)].map(([, first, label]) => (label ? [first, label] : first));
  assert.deepEqual(menu, HELP_SECTIONS.flatMap((section) => [section.label, ...section.topics.map((topic) => [topic, helpLabel(topic)])]));
});
