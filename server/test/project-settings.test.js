import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const { outputFiles } = await build({
  entryPoints: [fileURLToPath(new URL("../../src/projectSettings.ts", import.meta.url))],
  bundle: true, write: false, format: "esm", platform: "node", logLevel: "silent",
});
const { deviceExclusions, projectSettings, clonePolicy, copyChosen, clonesOnto, withCopyTo, withClonePolicy, deviceAccessNotice } = await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString("base64")}`);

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

test("a device row asks for GitHub sign-in only when the device cannot reach GitHub repositories", () => {
  const access = (gh, credentialHelper = false) => ({ git: true, gh, packageManager: "apt", passwordlessSudo: false, credentialHelper });
  const device = (id, extra = {}, repos = []) => ({ id, name: id, host: id, error: null, root: "/home/dev/Projects", repos, ...extra });
  const repo = (origin) => ({ projectId: "origin:github.com/example-org/app", rel: "app", origin, envs: [] });
  const scan = (target, origin = "https://github.com/example-org/app.git") => ({ root: "~/Projects", devices: [device("mac", { access: access("ready", true) }, [repo(origin)]), target] });
  const signIn = { text: "GitHub sign-in needed", action: "Set up GitHub", setup: "github" };
  const fresh = device("devbox", { access: access("missing"), rootMissing: true });
  // Before any sync: a fresh device without gh or a credential helper, with GitHub https projects around.
  assert.deepEqual(deviceAccessNotice(fresh, scan(fresh)), signIn);
  assert.equal(deviceAccessNotice(fresh, scan(fresh, "git@github.com:example-org/app.git")), null, "ssh origins do not need gh");
  const helper = device("devbox", { access: access("missing", true) });
  assert.equal(deviceAccessNotice(helper, scan(helper)), null, "a configured credential helper is trusted until a sync says otherwise");
  // After a sync: sign-in failures stay until gh is signed in and connected to git.
  const failed = [{ projectId: "origin:github.com/example-org/app", rel: "app", status: "failed", detail: "GitHub sign-in needed on this device; nothing cloned", cause: "sign-in" }];
  assert.deepEqual(deviceAccessNotice(helper, scan(helper), failed), signIn);
  const ready = device("devbox", { access: access("ready", true) });
  assert.equal(deviceAccessNotice(ready, scan(ready), failed), null);
  const sshFailed = [{ ...failed[0], cause: "ssh-key" }];
  assert.deepEqual(deviceAccessNotice(helper, scan(helper), sshFailed), { text: "GitHub SSH key needed", action: "Set up GitHub", setup: "github-ssh" });
  const otherHost = [{ ...failed[0], projectId: "origin:git.example.com/team/app" }];
  assert.equal(deviceAccessNotice(ready, scan(ready), otherHost), null);
  // Missing git comes first; other device errors offer nothing.
  const noGit = device("devbox", { error: "git is not installed", access: { ...access("missing"), git: false } });
  assert.deepEqual(deviceAccessNotice(noGit, scan(noGit)), { text: "git is not installed", action: "Install git", setup: "git" });
  const offline = device("devbox", { error: "ssh: connect to host devbox port 22: Connection refused" });
  assert.equal(deviceAccessNotice(offline, scan(offline)), null);
});
