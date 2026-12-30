import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import { promisify } from "node:util";
import { build } from "esbuild";
import { readReleaseLog } from "../../scripts/release-log.mjs";

const built = await build({ entryPoints: ["src/whatsNew/releaseLog.ts"], bundle: true, write: false, format: "esm", platform: "node", logLevel: "silent", define: { __APP_VERSION__: '"0.3.10"', __RELEASE_LOG__: "[]" } });
const { compareVersions, mergeReleases, pagesOf, releasesSince } = await import(`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString("base64")}`);
const { WRITTEN } = await import("../../src/whatsNew/releases.ts");
const story = (title) => ({ title, text: "Text.", picture: { kind: "icon", icon: "fix" } });
const logged = (version, ...changes) => ({ version, date: "2026-12-30", title: `Title of ${version}`, changes });

test("a release tells what it brought from its commit alone", () => {
  const commits = [
    ["Add bots, with mascots, for version 0.4.1", "- Run agents on a schedule\n- Keep them working\n  while the app is closed\n- Cover them with tests"], ["Update the cask", "- Not a release"],
    ["Prepare version 0.4.0 with a lighter app", "- Load less at start"], ["Again for version 0.4.0", "- A second commit of one version"],
  ].map(([subject, body]) => `${subject}\x1f${body}\n\x1f2026-12-30\x1e`).join("\n");
  assert.deepEqual(readReleaseLog(commits), [
    { version: "0.4.1", date: "2026-12-30", title: "Add bots, with mascots", changes: ["Run agents on a schedule", "Keep them working while the app is closed"] },
    { version: "0.4.0", date: "2026-12-30", title: "A lighter app", changes: ["Load less at start"] },
  ]);
  assert.deepEqual(readReleaseLog(""), []);
});

test("what is written for a version comes first, and one nobody wrote about still has its page", () => {
  const releases = mergeReleases([{ version: "0.3.9", stories: [story("Bots")], small: [["fix", "A fix"]] }, { version: "0.3.2", stories: [story("Tasks")] }], [logged("0.3.10", "Faster start"), logged("0.3.9", "Not shown"), logged("0.3.2", "From the commit")]);
  assert.deepEqual(pagesOf(releases).map((page) => [page.version, page.kind === "story" ? page.story.title : page.title, page.changes?.map(({ text }) => text)]), [
    ["0.3.10", "Title of 0.3.10", ["Faster start"]], ["0.3.9", "Bots", undefined], ["0.3.9", "Smaller things", ["A fix"]], ["0.3.2", "Tasks", undefined], ["0.3.2", "Smaller things", ["From the commit"]],
  ]);
});

test("an update shows what came after the version last seen, and nothing twice", () => {
  const list = mergeReleases([], [logged("0.4.0", "a"), logged("0.3.10", "b"), logged("0.3.9", "c"), logged("0.3.2", "d")]);
  const versions = (seen, current) => releasesSince(seen, current, list).map((item) => item.version);
  assert.deepEqual(versions("0.3.2", "0.3.10"), ["0.3.10", "0.3.9"]);
  assert.deepEqual(versions("0.3.10", "0.3.10"), []);
  assert.deepEqual(versions("0.4.0", "0.3.10"), [], "an older version opened again has no news");
  assert.ok(compareVersions("0.3.10", "0.3.9") > 0);
});

test("every version is written once, newest first, and has something to say", () => {
  const versions = WRITTEN.map((item) => item.version);
  assert.deepEqual(versions, [...new Set(versions)].sort((a, b) => compareVersions(b, a)));
  assert.equal(versions.at(-1), "0.1.0");
  // The newest have theirs from their commits; the log reads no further back than 200.
  for (const { version, date } of WRITTEN.slice(10)) assert.match(date ?? "", /^\d{4}-\d\d-\d\d$/, version);
});

test("every written picture can be shown", () => {
  const scenes = ["scenes.tsx", ...["settings", "workspace", "git", "terminal", "agents"].map((name) => `kit/components/docs/${name}Scenes.tsx`)].map((file) => fs.readFileSync(`src/help/generated/${file}`, "utf8")).join("\n");
  for (const { version, stories, small } of WRITTEN) {
    assert.ok(stories.length || small?.length, version);
    for (const { picture } of stories) if (picture.kind === "scene") assert.match(scenes, new RegExp(`^  ${picture.scene}: `, "m"), picture.scene);
    for (const { picture } of stories) if (picture.kind === "image") assert.ok(fs.existsSync(`src/whatsNew/images/${picture.file}`), picture.file);
  }
});

test("the published notes say the same, or the release does not go out", async () => {
  const run = (version) => promisify(execFile)(process.execPath, ["--no-warnings", "scripts/release-notes.mjs", version]);
  const { stdout } = await run("0.3.28");
  assert.match(stdout, /### Bots work while you are away[\s\S]+### Smaller things\n\n- /);
  await assert.rejects(run("99.0.0"), /Nothing is known about 99\.0\.0/);
});
