import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const { outputFiles } = await build({
  entryPoints: [fileURLToPath(new URL("../../src/projectSettings.ts", import.meta.url))],
  bundle: true, write: false, format: "esm", platform: "node", logLevel: "silent",
});
const { deviceExclusions, projectSettings, clonePolicy, copyChosen, clonesOnto, withCopyTo, withClonePolicy } = await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString("base64")}`);

const defaults = { cloneMissing: true, switchToDefault: true, stashDirty: true, syncEnvs: true, envExclude: [], repos: {}, deviceClone: {} };

test("saved device exclusions remain arrays when the sync menu is reopened", () => {
  const loaded = deviceExclusions(JSON.parse('["devbox"]'));
  assert.equal(loaded.includes("devbox"), true);
  assert.deepEqual(deviceExclusions([]), []);
  for (const value of [null, {}, "devbox", 1]) assert.deepEqual(deviceExclusions(value), []);
});

test("malformed persisted sync options cannot break render-time array and repository operations", () => {
  for (const value of [null, [], "invalid", { envExclude: null, repos: null }, { envExclude: "text", repos: { broken: null } }]) {
    const settings = projectSettings(value, defaults);
    assert.equal(settings.envExclude.join(", "), "");
    assert.deepEqual(settings.repos, {});
  }
  const settings = projectSettings({ stashDirty: false, envExclude: ["*.secret", 42], repos: { app: { enabled: false, env: false } } }, defaults);
  assert.equal(settings.stashDirty, false);
  assert.deepEqual(settings.envExclude, ["*.secret"]);
  assert.deepEqual(settings.repos.app, { enabled: false, env: false });
});

test("saved device policies and copy choices load like the agent normalizes them", () => {
  const settings = projectSettings(JSON.parse(`{
    "deviceClone": { "devbox": "chosen", "laptop": "all", "bad": "maybe", "__proto__": "chosen" },
    "repos": { "app": { "copyTo": ["devbox", "devbox", 3, "", "laptop"] }, "other": { "copyTo": "devbox" } }
  }`), defaults);
  assert.deepEqual(settings.deviceClone, { devbox: "chosen", laptop: "all" });
  assert.equal(Object.getPrototypeOf(settings.deviceClone), Object.prototype);
  assert.deepEqual(settings.repos.app, { enabled: true, env: true, copyTo: ["devbox", "laptop"] });
  assert.deepEqual(settings.repos.other, { enabled: true, env: true });
  for (const value of [{}, { deviceClone: null }, { deviceClone: ["chosen"] }]) assert.deepEqual(projectSettings(value, defaults).deviceClone, {});
  // Options saved before device policies existed keep today's behavior.
  assert.equal(clonePolicy(projectSettings({ repos: {} }, defaults), "devbox"), "all");
});

test("copy choices and device policies decide where a missing project is cloned", () => {
  let options = withClonePolicy(defaults, "devbox", "chosen");
  assert.deepEqual(options.deviceClone, { devbox: "chosen" });
  assert.equal(clonesOnto(options, "app", "devbox"), false);
  assert.equal(clonesOnto(options, "app", "laptop"), true);
  options = withCopyTo(options, ["app", "web"], "devbox", true);
  assert.deepEqual(options.repos.app, { enabled: true, env: true, copyTo: ["devbox"] });
  assert.equal(copyChosen(options, "web", "devbox"), true);
  assert.equal(clonesOnto(options, "app", "devbox"), true);
  // Choosing twice keeps one entry; a choice survives cloning being off, not sync being off.
  options = withCopyTo(options, ["app"], "devbox", true);
  assert.deepEqual(options.repos.app.copyTo, ["devbox"]);
  assert.equal(clonesOnto({ ...options, cloneMissing: false }, "app", "devbox"), true);
  assert.equal(clonesOnto({ ...options, cloneMissing: false }, "app", "laptop"), false);
  assert.equal(clonesOnto({ ...options, repos: { app: { enabled: false, env: true, copyTo: ["devbox"] } } }, "app", "devbox"), false);
  options = withCopyTo(options, ["app"], "devbox", false);
  assert.deepEqual(options.repos.app, { enabled: true, env: true });
  assert.equal(copyChosen(options, "app", "devbox"), false);
  assert.deepEqual(withClonePolicy(options, "devbox", "all").deviceClone, {});
  assert.deepEqual(defaults.repos, {}, "inputs are never mutated");
});
