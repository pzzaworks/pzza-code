import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";

const built = await build({ entryPoints: ["src/grid/editorLanguage.ts"], bundle: true, write: false, format: "esm", platform: "node", logLevel: "silent" });
const { editorLanguage, editorLanguageKey } = await import(`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString("base64")}`);

test("a file's highlighting comes from its name, then its extension", () => {
  const expected = {
    "/repo/src/app.tsx": "tsx", "/repo/Dockerfile.dev": "dockerfile", "/repo/.env.local": "properties", "/repo/CMakeLists.txt": "cmake",
    "/repo/notes.MD": "md", "/repo/main.rs": "rs", "/repo/plain": null,
    // Names every object already has are files without a language.
    "/repo/constructor": null, "/repo/a.constructor": null, "/repo/__proto__": null,
  };
  for (const [path, key] of Object.entries(expected)) {
    assert.equal(editorLanguageKey(path), key, path);
    if (key) assert.ok(editorLanguage(path), path);
  }
});
