import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { carryFolder, carryMemory, underHome } from "../lib/bot-move.js";
import { claudeProjectSlug } from "../lib/session-carry.js";
import { UUID, clone, exists, files, makeOrigin, setup } from "./fixtures/devices.js";

const put = async (root, entries) => { for (const [name, text] of Object.entries(entries)) { const file = path.join(root, name); await mkdir(path.dirname(file), { recursive: true }); await writeFile(file, text); } };
const sides = (cwd, more = {}) => ({ from: { host: "alpha", cwd, agent: { id: "claude", mode: "default" }, conversation: null, session: null, ...more }, to: { host: "beta", cwd, agent: { id: more.agent?.id ?? "claude", mode: "default" } } });

test("a folder has the same name under every home folder", () => {
  assert.deepEqual(["/Users/dev/a", "/home/dev/a", "/root/a", "~/a", "/srv/a"].map(underHome), ["~/a", "~/a", "~/a", "~/a", "/srv/a"]);
});

test("a folder the new device lacks goes there whole, without environment files", async (t) => {
  const { alpha, beta, net } = await setup(t);
  await put(alpha.home, { "notes/a.md": "a", "notes/deep/b.md": "b", "notes/.env": "KEY=x", "notes/node_modules/x/index.js": "x" });
  assert.deepEqual(await carryFolder(sides("~/notes"), net.options), { env: true });
  assert.deepEqual(await files(path.join(beta.home, "notes")), { "a.md": "a", "deep/b.md": "b" });
  await put(alpha.home, { "notes/a.md": "newer" });
  assert.equal(await carryFolder(sides("~/notes"), net.options), null, "one that is there stays as it is");
  assert.equal(await readFile(path.join(beta.home, "notes/a.md"), "utf8"), "a");
  assert.deepEqual(Object.keys(await files(beta.home)).filter(name => name.includes(".pzza-move")), []);
});

test("a checkout goes with its branch and its changes", async (t) => {
  const { root, alpha, beta, net } = await setup(t);
  const { origin } = await makeOrigin(root, alpha);
  const dir = await clone(alpha, origin, path.join(alpha.home, "code/app"));
  await alpha.git(dir, "checkout", "-qb", "feature");
  await put(dir, { "new.txt": "new", "keep.txt": "changed" });
  await carryFolder(sides("~/code/app"), net.options);
  const there = path.join(beta.home, "code/app");
  assert.equal(await beta.git(there, "symbolic-ref", "--short", "HEAD"), "feature");
  assert.deepEqual([await readFile(path.join(there, "new.txt"), "utf8"), await readFile(path.join(there, "keep.txt"), "utf8")], ["new", "changed"]);
});

test("the home folder, settings, another folder and one that is gone are not copied", async (t) => {
  const { alpha, beta, net } = await setup(t);
  await put(alpha.home, { ".ssh/id": "x", "a/b": "b" });
  for (const cwd of ["~", "~/.ssh", "/etc", "~/gone"]) assert.equal(await carryFolder(sides(cwd), net.options), null, cwd);
  assert.equal(await carryFolder({ ...sides("~/a"), to: { ...sides("~/a").to, cwd: "~/other" } }, net.options), null);
  assert.deepEqual([await exists(path.join(beta.home, ".ssh")), await exists(path.join(beta.home, "a"))], [false, false]);
});

test("the conversation itself goes along, and a written account of it where that cannot be", async (t) => {
  const { alpha, beta, net } = await setup(t);
  await put(alpha.home, { "work/a": "a", [`.claude/projects/${claudeProjectSlug(path.join(alpha.home, "work"))}/${UUID}.jsonl`]: "{}\n" });
  await put(beta.home, { "work/a": "a" });
  assert.deepEqual(await carryMemory(sides("~/work", { conversation: UUID }), net.options), { conversation: UUID });
  assert.equal(await readFile(path.join(beta.home, `.claude/projects/${claudeProjectSlug(path.join(beta.home, "work"))}/${UUID}.jsonl`), "utf8"), "{}\n");

  const conversations = async () => ({ turns: [{ role: "user", text: "Water the plants", tools: [] }], plan: null, summary: null, request: "Water the plants", gap: false });
  const { handed } = await carryMemory(sides("~/work", { agent: { id: "opencode", mode: "default" }, conversation: "ses_0123456789abAbCdEfGhIjKlMn" }), { ...net.options, conversations });
  assert.ok(handed.startsWith(`${beta.home}/`));
  assert.match(await readFile(handed, "utf8"), /Water the plants/);
  assert.equal(await carryMemory(sides("~/work"), net.options), null, "nothing was said yet");
});
