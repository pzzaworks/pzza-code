import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { build } from "esbuild";

const { outputFiles } = await build({ entryPoints: [new URL("../../src/panels/settingsIndex.ts", import.meta.url).pathname], bundle: true, format: "esm", platform: "node", write: false, define: { "import.meta.env": "{}", "import.meta.env.VITE_AGENT_PORT": "undefined" } });
globalThis.window ??= globalThis;
globalThis.localStorage ??= { getItem: () => null, setItem() {}, removeItem() {} };
const { SETTINGS_INDEX, searchSettings } = await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].text).toString("base64")}`);
const names = (query) => searchSettings(query).map((entry) => entry.label);

test("a setting is found by its name, by part of it and by what people call it", () => {
  assert.equal(names("font")[0], "Font size");
  assert.equal(names("blink")[0], "Cursor blink");
  assert.ok(names("dark").includes("Theme"));
  assert.ok(names("mute").includes("Pause alerts"));
  assert.ok(names("port for").includes("Port forwarding"));
});

test("every typed word has to fit, and nothing typed finds nothing", () => {
  assert.deepEqual(names("font zebra"), []);
  assert.deepEqual(names("  "), []);
  assert.ok(searchSettings("s").length <= 8);
});

test("a row's name is the one its page shows", async () => {
  const files = ["SettingsMenu", "Notifications", "McpMenu", "DeviceLiveSettings", "../sound/SoundSettings"];
  const source = (await Promise.all(files.map((file) => readFile(new URL(`../../src/panels/${file}.tsx`, import.meta.url), "utf8")))).join("\n");
  for (const { label, row } of SETTINGS_INDEX) if (row) assert.ok(source.includes(`"${label}"`) || source.includes(`>${label}<`), label);
});
