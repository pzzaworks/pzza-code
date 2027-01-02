import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { execFile } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import os, { homedir } from "node:os";
import { createHash } from "node:crypto";
import path from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import { reconcileGithubOrigins, groupProjects, migrateProjectOptions, normalizeOptions, originKey, paneProbe, planEnvSync, planSync, explainGit, projectIdFor, rootExpr, scanProjects, syncScript, syncProjects, cancelProjectSync, envWriteScript, createProjectsRoot, createRootScript, normalizeScope, parseAccess } from "../lib/projects.js";
import { shQuote } from "../lib/shell.js";

const exec = promisify(execFile);
const run = (command, args, options = {}) => exec(command, args, { timeout: 20_000, ...options });
const git = (cwd, ...args) => run("git", ["-C", cwd, ...args]);

async function fixture(t, count) {
  const root = await mkdtemp(path.join(homedir(), ".pzza-sync-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const origin = path.join(root, "origin");
  const projects = path.join(root, "projects");
  await mkdir(origin);
  await mkdir(projects);
  await git(origin, "init", "--initial-branch=main");
  await git(origin, "config", "user.name", "Sync Test");
  await git(origin, "config", "user.email", "sync-test@example.invalid");
  await writeFile(path.join(origin, "tracked.txt"), "initial\n");
  await git(origin, "add", "tracked.txt");
  await git(origin, "commit", "-m", "Initial fixture");
  const plan = [];
  for (let index = 0; index < count; index++) {
    const rel = `repo ${index}`;
    await run("git", ["clone", "--quiet", origin, path.join(projects, rel)]);
    plan.push({ rel, action: "update", origin });
  }
  return { root, origin, projects, plan };
}

const results = (stdout) => stdout.trim().split("\n").map((line) => line.split("\t")).filter(([marker]) => marker === "PZZA_R");

async function waitForFile(file) {
  for (let attempt = 0; attempt < 100; attempt++) {
    try { return await readFile(file, "utf8"); }
    catch { await new Promise(resolve => setTimeout(resolve, 20)); }
  }
  throw new Error(`Timed out waiting for ${file}`);
}

function waitForExit(child) {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve({ code: child.exitCode, signal: child.signalCode });
  }
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });
}

test("parallel scans preserve every repository and dirty/untracked counts", async (t) => {
  const { projects, plan } = await fixture(t, 6);
  await writeFile(path.join(projects, plan[0].rel, "tracked.txt"), "edited\n");
  await writeFile(path.join(projects, plan[1].rel, "untracked.txt"), "untracked\n");
  const updates = [];
  const scan = await scanProjects(
    { root: projects, devices: [{ id: "local", host: "" }, { id: "duplicate", host: "" }] },
    { onProgress: (progress) => updates.push(progress) },
  );
  assert.deepEqual(updates, [
    { completed: 0, total: 1, repos: 0, finished: [] },
    { completed: 1, total: 1, repos: 6, finished: [{ id: "local", error: false }] },
  ]);
  assert.equal(scan.devices[0].error, null);
  const repos = scan.devices[0].repos;
  assert.equal(repos.length, 6);
  assert.deepEqual(repos.map((repo) => repo.rel), plan.map((step) => step.rel));
  assert.equal(repos.find((repo) => repo.rel === plan[0].rel).modified, 1);
  assert.equal(repos.find((repo) => repo.rel === plan[1].rel).untracked, 1);
  assert.ok(repos.every((repo) => repo.branch === "main" && repo.head));
});

test("scans exclude linked worktrees but retain main clones, duplicate clones and submodules", async (t) => {
  const { root, origin, projects, plan } = await fixture(t, 2);
  const main = path.join(projects, plan[0].rel);
  await git(main, "worktree", "add", "-b", "feature", path.join(projects, "feature checkout"));
  await git(main, "worktree", "add", "--detach", path.join(projects, "detached checkout"));
  await git(main, "-c", "protocol.file.allow=always", "submodule", "add", "--quiet", origin, "module");
  await run("git", ["clone", "--quiet", "--separate-git-dir", path.join(root, "separate-metadata"), origin, path.join(projects, "separate checkout")]);
  const scan = await scanProjects({ root: projects, devices: [{ id: "local", host: "" }] });
  assert.equal(scan.devices[0].error, null);
  assert.deepEqual(scan.devices[0].repos.map((repo) => repo.rel).sort(), [plan[0].rel, `${plan[0].rel}/module`, plan[1].rel, "separate checkout"].sort());
});

test("sync rechecks stale targets and leaves linked worktrees unchanged", async (t) => {
  const { origin, projects, plan } = await fixture(t, 1);
  const main = path.join(projects, plan[0].rel);
  const rel = "feature checkout";
  const linked = path.join(projects, rel);
  await git(main, "worktree", "add", "-b", "feature", linked);
  await writeFile(path.join(linked, "tracked.txt"), "unfinished feature\n");
  const head = (await git(linked, "rev-parse", "HEAD")).stdout;
  for (const action of ["update", "clone"]) {
    const { stdout } = await run("sh", ["-c", syncScript(rootExpr(projects), [{ rel, origin, action }], normalizeOptions({ stashDirty: true, switchToDefault: true }))]);
    assert.deepEqual(results(stdout), [["PZZA_R", rel, "skipped", "linked worktree; left alone"]]);
  }
  assert.equal((await git(linked, "branch", "--show-current")).stdout.trim(), "feature");
  assert.equal((await git(linked, "rev-parse", "HEAD")).stdout, head);
  assert.equal((await git(linked, "stash", "list")).stdout, "");
  assert.equal(await readFile(path.join(linked, "tracked.txt"), "utf8"), "unfinished feature\n");
});

test("parallel sync updates all repos, leaves dirty changes alone, and reports failures", async (t) => {
  const { projects, origin, plan } = await fixture(t, 6);
  await writeFile(path.join(origin, "tracked.txt"), "updated\n");
  await git(origin, "commit", "-am", "Update fixture");
  await writeFile(path.join(projects, plan[0].rel, "tracked.txt"), "local edit\n");
  await git(path.join(projects, plan[1].rel), "remote", "set-url", "origin", path.join(projects, "missing"));
  const opts = normalizeOptions({ stashDirty: false });
  const { stdout } = await run("sh", ["-c", syncScript(rootExpr(projects), plan, opts)]);
  const rows = results(stdout);
  assert.equal(rows.length, 6);
  assert.equal(rows.find((row) => row[1] === plan[0].rel)[2], "dirty");
  assert.equal(rows.find((row) => row[1] === plan[1].rel)[2], "skipped");
  assert.match(rows.find((row) => row[1] === plan[1].rel)[3], /origin changed since scan/);
  assert.equal(rows.filter((row) => row[2] === "updated").length, 4);
  assert.equal(await readFile(path.join(projects, plan[0].rel, "tracked.txt"), "utf8"), "local edit\n");
  for (const step of plan.slice(2)) {
    assert.equal(await readFile(path.join(projects, step.rel, "tracked.txt"), "utf8"), "updated\n");
  }
});

test("parallel sync retains stash, branch switching, clone and current behavior", async (t) => {
  const { projects, origin, plan } = await fixture(t, 3);
  const first = path.join(projects, plan[0].rel);
  await git(first, "checkout", "-b", "feature");
  await writeFile(path.join(first, "tracked.txt"), "local edit\n");
  await writeFile(path.join(first, "untracked.txt"), "keep\n");
  plan.push({ rel: "cloned repo", action: "clone", origin });
  const { stdout } = await run("sh", ["-c", syncScript(rootExpr(projects), plan, normalizeOptions())]);
  const rows = results(stdout);
  assert.equal(rows.find((row) => row[1] === plan[0].rel)[2], "stashed");
  assert.equal(rows.filter((row) => row[2] === "current").length, 2);
  assert.equal(rows.find((row) => row[1] === "cloned repo")[2], "cloned");
  assert.equal((await git(first, "branch", "--show-current")).stdout.trim(), "main");
  assert.match((await git(first, "stash", "show", "-p")).stdout, /local edit/);
  const stashId = (await git(first, "rev-parse", "refs/stash")).stdout.trim();
  assert.equal((await git(first, "rev-parse", `refs/pzza-sync/stashes/${stashId}`)).stdout.trim(), stashId);
  assert.equal((await git(first, "show", "stash@{0}^3:untracked.txt")).stdout, "keep\n");
});

test("clone and scan select development instead of origin HEAD", async (t) => {
  const { origin, projects } = await fixture(t, 0);
  await git(origin, "checkout", "-b", "development");
  await writeFile(path.join(origin, "development.txt"), "development checkout\n");
  await git(origin, "add", ".");
  await git(origin, "commit", "-m", "Development clone fixture");
  await git(origin, "checkout", "main");

  const plan = [{ rel: "development clone", action: "clone", origin }];
  const { stdout } = await run("sh", ["-c", syncScript(rootExpr(projects), plan, normalizeOptions())]);
  assert.deepEqual(results(stdout), [["PZZA_R", "development clone", "cloned", "development"]]);
  const clone = path.join(projects, "development clone");
  assert.equal((await git(clone, "branch", "--show-current")).stdout.trim(), "development");
  assert.equal(await readFile(path.join(clone, "development.txt"), "utf8"), "development checkout\n");
  const scan = await scanProjects({ root: projects, devices: [{ id: "local", host: "" }] });
  assert.equal(scan.devices[0].repos[0].defaultBranch, "development");
});

test("sync runs at most four remote checks together and separates nested repositories", async (t) => {
  const { root, origin, projects, plan } = await fixture(t, 6);
  const nested = `${plan[0].rel}/child`;
  await run("git", ["clone", "--quiet", origin, path.join(projects, nested)]);
  plan.splice(1, 0, { rel: nested, action: "update", origin });
  const bin = path.join(root, "bin");
  const log = path.join(root, "fetch.log");
  await mkdir(bin);
  const realGit = (await run("sh", ["-c", "command -v git"])).stdout.trim();
  await writeFile(path.join(bin, "git"), `#!/bin/sh
if [ "$3" = ls-remote ]; then
  printf 'start\\t%s\\n' "$2" >> "$PZZA_TEST_LOG"
  sleep 0.05
  "$PZZA_TEST_GIT" "$@"
  result=$?
  printf 'end\\t%s\\n' "$2" >> "$PZZA_TEST_LOG"
  exit "$result"
fi
exec "$PZZA_TEST_GIT" "$@"
`, { mode: 0o700 });
  await run("sh", ["-c", syncScript(rootExpr(projects), plan, normalizeOptions({ stashDirty: false }))], {
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, PZZA_TEST_GIT: realGit, PZZA_TEST_LOG: log },
  });
  const active = new Set();
  let peak = 0;
  for (const line of (await readFile(log, "utf8")).trim().split("\n")) {
    const [event, rel] = line.split("\t");
    if (event === "start") {
      for (const current of active) {
        assert.ok(!rel.startsWith(`${current}/`) && !current.startsWith(`${rel}/`));
      }
      active.add(rel);
      peak = Math.max(peak, active.size);
    } else active.delete(rel);
  }
  assert.equal(active.size, 0);
  assert.ok(peak > 1, "independent repositories should check their remotes concurrently");
  assert.ok(peak <= 4, "remote concurrency must remain bounded");
});

test("scan skips dependency/cache/output trees and linked worktrees while preserving real nested projects", async (t) => {
  const { projects, origin, plan } = await fixture(t, 1);
  const clone = async (rel) => {
    const dest = path.join(projects, rel);
    await mkdir(path.dirname(dest), { recursive: true });
    await run("git", ["clone", "--quiet", origin, dest]);
  };
  for (const rel of ["node_modules/dependency", ".cache/download", ".venv/package", "build/generated", "vendor/dependency"]) await clone(rel);
  const kept = ["dist", "Library/project", "AppData/project", `${plan[0].rel}/packages/nested`, "one/two/three/four"];
  for (const rel of [...kept, "one/two/three/four/five"]) await clone(rel);
  await git(path.join(projects, plan[0].rel), "worktree", "add", "--quiet", "-b", "linked", path.join(projects, "linked"));
  const scan = await scanProjects({ root: projects, devices: [{ id: "local", host: "" }] });
  assert.equal(scan.devices[0].error, null);
  assert.deepEqual(scan.devices[0].repos.map((repo) => repo.rel).sort(), [...kept, plan[0].rel].sort());
});

test("consolidated scan keeps tracking, stash, rename, detached and unborn metadata accurate", async (t) => {
  const { projects, origin, plan } = await fixture(t, 2);
  const repo = path.join(projects, plan[0].rel);
  await writeFile(path.join(origin, "remote.txt"), "remote update\n");
  await git(origin, "add", "remote.txt");
  await git(origin, "commit", "-m", "Remote fixture update");
  await git(repo, "fetch", "--quiet");
  await writeFile(path.join(repo, "local.txt"), "local update\n");
  await git(repo, "add", "local.txt");
  await git(repo, "-c", "user.name=Scan Test", "-c", "user.email=scan-test@example.invalid", "commit", "-m", "Local fixture update");
  await writeFile(path.join(repo, "tracked.txt"), "stashed edit\n");
  await git(repo, "stash", "push", "--quiet");
  await git(repo, "mv", "tracked.txt", "renamed.txt");
  await writeFile(path.join(repo, "untracked\nfile.txt"), "untracked\n");
  await git(repo, "config", "status.aheadBehind", "false");
  await git(path.join(projects, plan[1].rel), "checkout", "--detach", "--quiet");
  const empty = path.join(projects, "empty");
  await mkdir(empty);
  await git(empty, "init", "--initial-branch=main");
  const scan = await scanProjects({ root: projects, devices: [{ id: "local", host: "" }] });
  const repos = scan.devices[0].repos;
  const current = repos.find((r) => r.rel === plan[0].rel);
  assert.equal(current.ahead, 1);
  assert.equal(current.behind, 1);
  assert.equal(current.stashes, 1);
  assert.equal(current.modified, 1);
  assert.equal(current.untracked, 1);
  assert.equal(current.head, (await git(repo, "rev-parse", "--short", "HEAD")).stdout.trim());
  assert.equal(current.lastCommitTs, Number((await git(repo, "log", "-1", "--format=%ct")).stdout.trim()));
  assert.equal(repos.find((r) => r.rel === plan[1].rel).branch, "HEAD");
  const unborn = repos.find((r) => r.rel === "empty");
  assert.equal(unborn.branch, "main");
  assert.equal(unborn.head, null);
  assert.equal(unborn.ahead, null);
  assert.equal(unborn.behind, null);
});

test("concurrent scans share work while completed refreshes see new edits", async (t) => {
  const { root, projects, plan } = await fixture(t, 1);
  const bin = path.join(root, "bin");
  const log = path.join(root, "status.log");
  const realGit = (await run("sh", ["-c", "command -v git"])).stdout.trim();
  await mkdir(bin);
  await writeFile(path.join(bin, "git"), `#!/bin/sh
if [ "$4" = status ]; then
  printf 'status\\n' >> "$PZZA_TEST_LOG"
  sleep 0.05
fi
exec "$PZZA_TEST_GIT" "$@"
`, { mode: 0o700 });
  const original = { PATH: process.env.PATH, PZZA_TEST_GIT: process.env.PZZA_TEST_GIT, PZZA_TEST_LOG: process.env.PZZA_TEST_LOG };
  Object.assign(process.env, { PATH: `${bin}:${original.PATH}`, PZZA_TEST_GIT: realGit, PZZA_TEST_LOG: log });
  try {
    const scans = await Promise.all(Array.from({ length: 4 }, (_, index) => scanProjects({ root: projects, devices: [{ id: `local-${index}`, host: "" }] })));
    assert.equal((await readFile(log, "utf8")).trim().split("\n").length, 1);
    assert.deepEqual(scans.map((scan) => scan.devices[0].id), ["local-0", "local-1", "local-2", "local-3"]);
    scans[0].devices[0].repos[0].branch = "changed report";
    assert.equal(scans[1].devices[0].repos[0].branch, "main");
    await writeFile(path.join(projects, plan[0].rel, "tracked.txt"), "new edit\n");
    const refreshed = await scanProjects({ root: projects, devices: [{ id: "local", host: "" }] });
    assert.equal(refreshed.devices[0].repos[0].modified, 1);
    assert.equal((await readFile(log, "utf8")).trim().split("\n").length, 2);
  } finally {
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("a remote scan through a zsh login shell lists projects with and without environment files", { skip: !existsSync("/bin/zsh") && "zsh is not installed" }, async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pzza-scan-zsh-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = path.join(root, "home");
  for (const name of ["plain", "variants"]) {
    await mkdir(path.join(home, "Projects", name), { recursive: true });
    await git(path.join(home, "Projects", name), "init", "--quiet");
  }
  await writeFile(path.join(home, "Projects", "variants", ".env.local"), "A=1\n");
  const execute = childProcess.execFile;
  const transport = t.mock.method(childProcess, "execFile", (command, args, options, callback) => command === "ssh"
    ? execute("/bin/zsh", ["-f", "-c", args.at(-1)], { ...options, env: { ...process.env, HOME: home } }, callback)
    : execute(command, args, options, callback));
  syncBuiltinESMExports();
  try {
    const scan = await scanProjects({ root: "~/Projects", devices: [{ id: "remote", host: "scan-zsh-device" }] });
    assert.equal(scan.devices[0].error, null);
    assert.deepEqual(scan.devices[0].repos.map((repo) => repo.rel).sort(), ["plain", "variants"]);
  } finally {
    transport.mock.restore();
    syncBuiltinESMExports();
  }
});

test("remote scans reuse the terminal SSH control socket and retry after failures", async (t) => {
  let calls = 0;
  const probe = t.mock.method(childProcess, "execFile", (command, args, options, callback) => {
    calls++;
    assert.equal(command, "ssh");
    assert.ok(args.includes("ControlMaster=auto"));
    assert.ok(args.includes("ControlPath=~/.ssh/pzza-mux-%C"));
    assert.ok(args.includes("ControlPersist=120"));
    assert.ok(args.includes("BatchMode=yes"));
    assert.equal(args.at(-2), "scan-test-device");
    assert.equal(options.timeout, 60000);
    queueMicrotask(() => calls === 1
      ? callback(new Error("connection interrupted"), "", "connection interrupted")
      : callback(null, "PZZA_ROOT\t/home/test/projects\n", ""));
  });
  syncBuiltinESMExports();
  try {
    const body = { root: "~/projects", devices: [{ id: "remote", host: "scan-test-device" }] };
    const failed = await scanProjects(body);
    assert.match(failed.devices[0].error, /connection interrupted/);
    const retried = await scanProjects(body);
    assert.equal(retried.devices[0].error, null);
    assert.equal(calls, 2);
  } finally {
    probe.mock.restore();
    syncBuiltinESMExports();
  }
});

const repoMetadata = (rel, origin, envs = []) => ({ rel, origin, envs });
const deviceMetadata = (id, repos) => ({ id, name: id, host: id, error: null, repos });
const successfulResults = (scan) => new Map(scan.devices.map((device) => [device.id, device.repos.map((repo) => ({
  projectId: projectIdFor(device.id, repo), rel: repo.rel, status: "current",
}))]));
const envMetadata = (hash, mtime) => ({ name: ".env", hash, mtime });

test("repository identity normalizes transport and host, preserving path case and non-default ports", () => {
  const variants = [
    "git@EXAMPLE.com:Org/Repo.git",
    "ssh://git@example.com/Org/Repo",
    "ssh://git@example.com:22/Org/Repo.git",
    "https://example.com/Org/Repo.git",
    "https://example.com:443/Org/Repo.git/",
  ];
  for (const origin of variants) assert.equal(originKey(origin), "example.com/Org/Repo");
  assert.notEqual(originKey(variants[0]), originKey("https://example.com/org/repo.git"));
  assert.notEqual(originKey(variants[0]), originKey("ssh://git@example.com:2222/Org/Repo.git"));
  for (const origin of ["/local/repo", "file:///local/repo", "ftp://example.com/team/repo", "ext::command"]) {
    assert.equal(originKey(origin), null);
  }
  assert.equal(originKey(null), null);
});

test("matching origins in different folders update their own paths and clone the first source path", () => {
  const first = repoMetadata("work/alpha", "git@example.com:team/app.git");
  const second = repoMetadata("personal/different-name", "https://example.com/team/app.git");
  const scan = { devices: [deviceMetadata("a", [first]), deviceMetadata("b", [second]), deviceMetadata("c", [])] };
  const groups = groupProjects(scan);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].members.size, 2);
  const id = projectIdFor("a", first);
  assert.equal(projectIdFor("b", second), id);
  const plans = planSync(scan);
  assert.deepEqual(plans.map((device) => device.plan.map(({ projectId, rel, action }) => ({ projectId, rel, action }))), [
    [{ projectId: id, rel: first.rel, action: "update" }],
    [{ projectId: id, rel: second.rel, action: "update" }],
    [{ projectId: id, rel: first.rel, action: "clone" }],
  ]);
});

test("unrelated same-path origins each get their own checkout instead of blocking", () => {
  const first = repoMetadata("same", "https://example.com/team/one.git");
  const second = repoMetadata("same", "https://example.com/team/two.git");
  const scan = { devices: [deviceMetadata("a", [first]), deviceMetadata("b", [second]), deviceMetadata("c", [])] };
  assert.equal(groupProjects(scan).length, 2);
  const plans = planSync(scan);
  assert.deepEqual(plans.map((device) => device.plan.map((step) => [step.action, step.rel])), [
    [["update", "same"], ["clone", "same-2"]],
    [["update", "same"], ["clone", "same-2"]],
    [["clone", "same"], ["clone", "same-2"]],
  ]);
  assert.deepEqual(plans.map((device) => device.skipped.length), [0, 0, 0]);
  assert.match(plans[2].plan[1].note, /cloned as same-2/);
});

test("unpublished and unsupported origins at the same path stay device-local and never exchange env files", () => {
  for (const origin of [null, "/local/origin"]) {
    const first = repoMetadata("same", origin, [envMetadata("first", 20)]);
    const second = repoMetadata("same", origin, [envMetadata("second", 10)]);
    const scan = { devices: [deviceMetadata("a", [first]), deviceMetadata("b", [second])] };
    assert.equal(groupProjects(scan).length, 2);
    assert.notEqual(projectIdFor("a", first), projectIdFor("b", second));
    assert.ok(projectIdFor("a", first).startsWith("local:"));
    assert.ok(planSync(scan).every((device) => device.plan.length === 0 && device.skipped.length === 1));
    assert.deepEqual(planEnvSync(scan, successfulResults(scan)), []);
  }
});

test("project ID options isolate unrelated projects sharing a folder name", () => {
  const first = repoMetadata("same", "https://example.com/team/one.git");
  const second = repoMetadata("same", "https://example.com/team/two.git");
  const scan = { devices: [deviceMetadata("a", [first]), deviceMetadata("b", [second])] };
  const options = normalizeOptions({ repos: { [projectIdFor("a", first)]: { enabled: false } } });
  const plans = planSync(scan, options);
  assert.equal(plans[0].plan.length, 1);
  assert.equal(plans[0].plan[0].rel, "same-2");
  assert.equal(plans[0].plan[0].projectId, projectIdFor("b", second));
  assert.ok(plans[0].skipped.some((result) => result.projectId === projectIdFor("a", first) && result.status === "skipped"));
  assert.equal(plans[1].plan.length, 1);
  assert.equal(plans[1].plan[0].projectId, projectIdFor("b", second));
});

test("duplicate checkouts are all reported, excluded from env sync, and cannot supply a clone path", () => {
  const first = repoMetadata("one", "https://example.com/team/app.git", [envMetadata("newest", 30)]);
  const duplicate = repoMetadata("two", "git@example.com:team/app.git", [envMetadata("other", 40)]);
  const unambiguous = repoMetadata("safe", first.origin, [envMetadata("safe", 10)]);
  const scan = { devices: [deviceMetadata("a", [first, duplicate]), deviceMetadata("b", [unambiguous]), deviceMetadata("c", [])] };
  assert.equal(groupProjects(scan)[0].duplicates.get("a").length, 2);
  const plans = planSync(scan);
  assert.equal(plans[0].plan.length, 0);
  assert.deepEqual(plans[0].skipped.map((result) => result.rel).sort(), ["one", "two"]);
  assert.ok(plans[0].skipped.every((result) => result.status === "failed"));
  assert.equal(plans[2].plan[0].rel, "safe");
  assert.deepEqual(planEnvSync(scan, successfulResults(scan)), []);
  const onlyDuplicates = { devices: [scan.devices[0], scan.devices[2]] };
  assert.ok(planSync(onlyDuplicates).every((device) => device.plan.length === 0));
  assert.equal(planSync(onlyDuplicates)[1].skipped[0].status, "failed");
});

test("env sync routes only successful matching projects using each device's own relative path", () => {
  const first = repoMetadata("source/path", "https://example.com/team/app.git", [envMetadata("new", 20)]);
  const second = repoMetadata("target/path", "git@example.com:team/app.git", [envMetadata("old", 10)]);
  const scan = { devices: [deviceMetadata("a", [first]), deviceMetadata("b", [second]), deviceMetadata("c", [])] };
  const id = projectIdFor("a", first);
  const gitResults = successfulResults(scan);
  gitResults.set("c", [{ projectId: id, rel: first.rel, status: "cloned" }]);
  const jobs = planEnvSync(scan, gitResults);
  assert.deepEqual(jobs.map((job) => [job.projectId, job.from.id, job.srcRel, job.target.id, job.rel]), [
    [id, "a", first.rel, "b", second.rel],
    [id, "a", first.rel, "c", first.rel],
  ]);
  for (const status of ["failed", "dirty", "skipped"]) {
    const unsuccessful = new Map(gitResults);
    unsuccessful.set("a", [{ projectId: id, rel: first.rel, status }]);
    assert.ok(planEnvSync(scan, unsuccessful).every((job) => job.from.id !== "a" && job.target.id !== "a"));
    unsuccessful.set("a", gitResults.get("a"));
    unsuccessful.set("b", [{ projectId: id, rel: second.rel, status }]);
    assert.ok(planEnvSync(scan, unsuccessful).every((job) => job.target.id !== "b"));
  }
  assert.deepEqual(planEnvSync(scan, gitResults, normalizeOptions({ repos: { [id]: { env: false } } })), []);
});

test("coincident clone paths and wrong relative-path reports cannot transfer another project's env files", () => {
  const first = repoMetadata("same", "https://example.com/team/one.git", [envMetadata("one", 20)]);
  const second = repoMetadata("same", "https://example.com/team/two.git", [envMetadata("two", 10)]);
  const scan = { devices: [deviceMetadata("a", [first]), deviceMetadata("b", [second]), deviceMetadata("c", [])] };
  const gitResults = successfulResults(scan);
  gitResults.set("c", [{ projectId: projectIdFor("b", second), rel: "same", status: "cloned" }]);
  const jobs = planEnvSync(scan, gitResults);
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].from.id, "b");
  assert.equal(jobs[0].target.id, "c");
  assert.equal(jobs[0].projectId, projectIdFor("b", second));
  gitResults.set("c", [{ projectId: projectIdFor("a", first), rel: "wrong", status: "cloned" }]);
  assert.deepEqual(planEnvSync(scan, gitResults), []);
});

test("saved path exclusions migrate against newly available repos without crossing project identities", () => {
  const first = repoMetadata("same", "https://example.com/team/one.git");
  const second = repoMetadata("same", "https://example.com/team/two.git");
  const relocated = repoMetadata("other/path", first.origin);
  const scan = { devices: [deviceMetadata("a", [first]), deviceMetadata("b", [second]), deviceMetadata("c", [relocated])] };
  const firstId = projectIdFor("a", first);
  const secondId = projectIdFor("b", second);
  const options = { repos: { same: { enabled: false, env: true }, "other/path": { env: false }, [firstId]: { enabled: true, env: true } } };
  const migrated = migrateProjectOptions(options, scan);
  assert.deepEqual(migrated.repos[firstId], { enabled: false, env: false });
  assert.deepEqual(migrated.repos[secondId], { enabled: false, env: true });
  assert.equal(migrated.repos.same, undefined);
  assert.equal(options.repos.same.enabled, false);
  assert.deepEqual(migrateProjectOptions(migrated, scan), migrated);
  const identityOnly = migrateProjectOptions({ repos: { [firstId]: { enabled: false } } }, scan);
  assert.equal(identityOnly.repos[secondId], undefined);
});

test("sync options normalize device clone policies and per-device copy choices", () => {
  const raw = JSON.parse(`{
    "deviceClone": { "devbox": "chosen", "laptop": "all", "bad": "some", "": "chosen", "__proto__": "chosen" },
    "repos": {
      "origin:example.com/team/app": { "enabled": true, "copyTo": ["devbox", "devbox", 7, "", "line\\nbreak", "laptop"] },
      "origin:example.com/team/other": { "copyTo": "devbox" },
      "__proto__": { "enabled": false }
    }
  }`);
  const options = normalizeOptions(raw);
  assert.deepEqual(options.deviceClone, { devbox: "chosen", laptop: "all" });
  assert.equal(Object.getPrototypeOf(options.deviceClone), Object.prototype);
  assert.deepEqual(options.repos["origin:example.com/team/app"], { enabled: true, env: true, copyTo: ["devbox", "laptop"] });
  assert.deepEqual(options.repos["origin:example.com/team/other"], { enabled: true, env: true });
  assert.equal(Object.hasOwn(options.repos, "__proto__"), false);
  assert.equal(Object.getPrototypeOf(options.repos), Object.prototype);
  for (const value of [undefined, null, [], { deviceClone: ["chosen"], repos: { app: null } }]) {
    const normalized = normalizeOptions(value);
    assert.deepEqual(normalized.deviceClone, {});
    assert.ok(Object.values(normalized.repos).every((repo) => !("copyTo" in repo)));
  }
  assert.deepEqual(normalizeOptions({ repos: { app: { copyTo: Array.from({ length: 80 }, (_, i) => `d${i}`) } } }).repos.app.copyTo.length, 64);
});

test("a device that takes only chosen projects clones just those and calmly skips the rest", () => {
  const one = repoMetadata("one", "https://example.com/team/one.git");
  const two = repoMetadata("two", "https://example.com/team/two.git");
  const scan = { devices: [deviceMetadata("mac", [one, two]), deviceMetadata("devbox", []), deviceMetadata("laptop", [])] };
  const oneId = projectIdFor("mac", one);
  const twoId = projectIdFor("mac", two);
  const plans = planSync(scan, normalizeOptions({ deviceClone: { devbox: "chosen" }, repos: { [oneId]: { copyTo: ["devbox"] } } }));
  const devbox = plans.find((d) => d.id === "devbox");
  assert.deepEqual(devbox.plan.map((step) => [step.projectId, step.action]), [[oneId, "clone"]]);
  assert.deepEqual(devbox.skipped, [{ projectId: twoId, rel: "two", status: "skipped", detail: "not chosen for this device" }]);
  // Devices without a policy keep taking every project.
  assert.deepEqual(plans.find((d) => d.id === "laptop").plan.map((step) => step.projectId), [oneId, twoId]);
  assert.deepEqual(plans.find((d) => d.id === "mac").plan.map((step) => step.action), ["update", "update"]);
  // Nothing chosen: no work at all on that device, and nothing that needs attention.
  const none = planSync(scan, normalizeOptions({ deviceClone: { devbox: "chosen" } })).find((d) => d.id === "devbox");
  assert.deepEqual(none.plan, []);
  assert.ok(none.skipped.every((result) => result.status === "skipped"));
});

test("a project chosen for a device is cloned there even with automatic cloning off, unless its sync is off", () => {
  const one = repoMetadata("one", "https://example.com/team/one.git");
  const two = repoMetadata("two", "https://example.com/team/two.git");
  const scan = { devices: [deviceMetadata("mac", [one, two]), deviceMetadata("devbox", [])] };
  const oneId = projectIdFor("mac", one);
  const twoId = projectIdFor("mac", two);
  const devbox = (options) => planSync(scan, normalizeOptions(options)).find((d) => d.id === "devbox");
  const off = devbox({ cloneMissing: false, repos: { [oneId]: { copyTo: ["devbox"] } } });
  assert.deepEqual(off.plan.map((step) => step.projectId), [oneId]);
  assert.deepEqual(off.skipped.map((result) => [result.projectId, result.detail]), [[twoId, "missing here, cloning is off"]]);
  const disabled = devbox({ repos: { [oneId]: { enabled: false, copyTo: ["devbox"] } } });
  assert.deepEqual(disabled.plan.map((step) => step.projectId), [twoId]);
  // A choice for another device does not count here.
  const elsewhere = devbox({ deviceClone: { devbox: "chosen" }, repos: { [oneId]: { copyTo: ["laptop"] } } });
  assert.deepEqual(elsewhere.plan, []);
  // Saved path settings migrate to the project identity with their choices.
  const migrated = migrateProjectOptions({ deviceClone: { devbox: "chosen" }, repos: { one: { copyTo: ["devbox"] }, [oneId]: { copyTo: ["laptop"] } } }, scan);
  assert.deepEqual(migrated.repos[oneId], { enabled: true, env: true, copyTo: ["laptop", "devbox"] });
  assert.deepEqual(migrated.deviceClone, { devbox: "chosen" });
});

test("sync scopes validate against the request's devices", () => {
  const devices = [{ id: "mac" }, { id: "devbox" }];
  assert.deepEqual(normalizeScope(undefined, devices), { scope: null });
  assert.deepEqual(normalizeScope(null, devices), { scope: null });
  const { scope } = normalizeScope({ projectIds: ["origin:example.com/a", "origin:example.com/a"], deviceIds: ["devbox"] }, devices);
  assert.deepEqual([...scope.projectIds], ["origin:example.com/a"]);
  assert.deepEqual([...scope.deviceIds], ["devbox"]);
  for (const invalid of [[], "devbox", { projectIds: [], deviceIds: ["devbox"] }, { projectIds: ["a"], deviceIds: [] },
    { projectIds: ["a"], deviceIds: ["laptop"] }, { projectIds: ["a"] }, { projectIds: ["a", 7], deviceIds: ["devbox"] },
    { projectIds: ["a"], deviceIds: ["devbox"], all: true }, { projectIds: ["a\n"], deviceIds: ["devbox"] },
    { projectIds: Array.from({ length: 2049 }, (_, i) => `p${i}`), deviceIds: ["devbox"] }]) {
    assert.deepEqual(normalizeScope(invalid, devices), { error: "invalid sync scope" }, JSON.stringify(invalid)?.slice(0, 80));
  }
});

test("a scoped sync clones and copies env files only for its projects on its devices", async () => {
  const env = (hash, mtime) => [{ name: ".env", hash, mtime }];
  const one = { rel: "team/one", origin: "https://example.invalid/team/one.git", envs: env("a".repeat(64), 20) };
  const two = { rel: "team/two", origin: "https://example.invalid/team/two.git", envs: env("b".repeat(64), 20) };
  const shared = { rel: "team/shared", origin: "https://example.invalid/team/shared.git", envs: env("c".repeat(64), 30) };
  const staleShared = { ...shared, envs: env("d".repeat(64), 10) };
  const scan = { root: "~/Projects", devices: [
    { id: "mac", name: "mac", host: "", error: null, repos: [one, two, shared] },
    { id: "devbox", name: "devbox", host: "devbox", error: null, repos: [staleShared] },
    { id: "laptop", name: "laptop", host: "laptop", error: null, repos: [] },
  ] };
  const ids = Object.fromEntries(scan.devices[0].repos.map((repo) => [repo.rel, projectIdFor("mac", repo)]));
  const scope = { projectIds: new Set([ids["team/one"], ids["team/shared"]]), deviceIds: new Set(["devbox"]) };
  const plans = planSync(scan, normalizeOptions(), scope);
  assert.deepEqual(plans.map((d) => [d.id, Boolean(d.outOfScope), d.plan.map((step) => [step.rel, step.action]), d.skipped.length]), [
    ["mac", true, [], 0],
    ["devbox", false, [["team/one", "clone"], ["team/shared", "update"]], 0],
    ["laptop", true, [], 0],
  ]);

  const ran = [];
  const copied = [];
  const result = await syncProjects({
    root: "~/Projects",
    devices: [{ id: "mac", host: "" }, { id: "devbox", host: "devbox" }, { id: "laptop", host: "laptop" }],
    scope: { projectIds: [ids["team/one"]], deviceIds: ["devbox"] },
  }, {
    scan: async () => structuredClone(scan),
    probe: () => "",
    run: async (host, script) => {
      ran.push(host);
      const clones = [...script.matchAll(/pz_clone \S+ '([^']+)'/g)].map((match) => match[1]);
      assert.doesNotMatch(script, /\(pz_start_update '/, "present projects outside the scope are not updated");
      return { ok: true, stdout: clones.map((rel) => `PZZA_R\t${rel}\tcloned\tmain`).join("\n"), stderr: "" };
    },
    copy: async (_root, from, to, srcRel, rel, name) => { copied.push([from, to, srcRel, rel, name]); return null; },
  });
  assert.deepEqual(ran, ["devbox"], "only the scoped device runs anything");
  assert.deepEqual(copied, [["", "devbox", "team/one", "team/one", ".env"]], "env files follow the scope; the source is read only");
  assert.deepEqual(result.devices.map((d) => d.id), ["devbox"]);
  assert.deepEqual(result.devices[0].results.map((r) => [r.rel, r.status]), [["team/one", "cloned"]]);
  assert.deepEqual(result.devices[0].envs.map((e) => [e.rel, e.status]), [["team/one", "copied"]]);

  let touched = 0;
  const refused = await syncProjects({ root: "~/Projects", devices: [{ id: "mac", host: "" }], scope: { projectIds: [ids["team/one"]], deviceIds: ["devbox"] } }, {
    scan: async () => { touched++; return scan; }, run: async () => { touched++; return { ok: true, stdout: "", stderr: "" }; },
  });
  assert.deepEqual(refused, { error: "invalid sync scope" });
  assert.equal(touched, 0, "an invalid scope is refused before scanning");
});

test("suffixed clones report their adjusted folder in results", async () => {
  const scan = { root: "~/Projects", devices: [
    { id: "a", name: "a", host: "", error: null, repos: [{ rel: "titan", origin: "https://example.invalid/x.git", envs: [] }] },
    { id: "b", name: "b", host: "", error: null, repos: [] },
    { id: "c", name: "c", host: "", error: null, repos: [{ rel: "titan", origin: "https://example.invalid/y.git", envs: [] }] },
  ] };
  const result = await syncProjects({ root: "~/Projects" }, {
    scan: async () => scan,
    run: async (_host, script) => {
      const rels = [...script.matchAll(/pz_clone \S+ '([^']+)'/g)].map((match) => match[1]);
      return { ok: true, stdout: rels.map((rel) => `PZZA_R\t${rel}\tcloned\tmain`).join("\n"), stderr: "" };
    },
    copy: async () => { throw new Error("no env copies expected"); },
  });
  const device = result.devices.find((d) => d.id === "b");
  assert.deepEqual(device.results.map((r) => [r.rel, r.status]), [["titan", "cloned"], ["titan-2", "cloned"]]);
  assert.match(device.results[1].detail, /cloned as titan-2/);
});

test("a project cloned into a suffixed folder gets its environment files there", () => {
  const origin = "https://example.invalid/x.git";
  const env = { name: ".env", mtime: 1, hash: "a".repeat(64) };
  const scan = { root: "~/Projects", devices: [
    { id: "a", name: "a", host: "", error: null, repos: [{ rel: "titan", origin, envs: [env] }] },
    { id: "b", name: "b", host: "", error: null, repos: [{ rel: "titan", origin: "https://example.invalid/y.git", envs: [] }] },
  ] };
  const projectId = projectIdFor("a", scan.devices[0].repos[0]);
  const results = new Map([
    ["a", [{ projectId, rel: "titan", status: "current" }]],
    ["b", [{ projectId, rel: "titan-2", status: "cloned" }]],
  ]);
  assert.deepEqual(planEnvSync(scan, results).map((job) => [job.target.id, job.srcRel, job.rel, job.name]), [["b", "titan", "titan-2", ".env"]]);
});

test("sync refuses an origin changed after planning without touching the worktree", async (t) => {
  const { projects, origin, plan } = await fixture(t, 1);
  const repo = path.join(projects, plan[0].rel);
  await writeFile(path.join(repo, "tracked.txt"), "keep this edit\n");
  await git(repo, "remote", "set-url", "origin", path.join(origin, "changed"));
  const { stdout } = await run("sh", ["-c", syncScript(rootExpr(projects), plan, normalizeOptions())]);
  const rows = results(stdout);
  assert.equal(rows[0][2], "skipped");
  assert.match(rows[0][3], /origin changed since scan/);
  assert.equal(await readFile(path.join(repo, "tracked.txt"), "utf8"), "keep this edit\n");
  assert.equal((await git(repo, "stash", "list")).stdout, "");
});

test("dead origins skip before stashing so local work is never touched", async (t) => {
  const { projects, plan } = await fixture(t, 1);
  const repo = path.join(projects, plan[0].rel);
  await writeFile(path.join(repo, "tracked.txt"), "precious local edit\n");
  await writeFile(path.join(repo, "untracked.txt"), "untracked work\n");
  const dead = { ...plan[0], origin: "https://localhost:1/dead.git" };
  await git(repo, "remote", "set-url", "origin", dead.origin);
  const { stdout } = await run("sh", ["-c", syncScript(rootExpr(projects), [dead], normalizeOptions({ stashDirty: true }))]);
  const rows = results(stdout);
  assert.equal(rows[0][2], "skipped");
  assert.match(rows[0][3], /check origin/);
  assert.equal(await readFile(path.join(repo, "tracked.txt"), "utf8"), "precious local edit\n");
  assert.equal(await readFile(path.join(repo, "untracked.txt"), "utf8"), "untracked work\n");
  assert.equal((await git(repo, "stash", "list")).stdout, "");
  assert.equal((await git(repo, "for-each-ref", "refs/pzza-sync")).stdout, "");
});

test("unfinished merge, cherry-pick and rebase states skip without stashing", async (t) => {
  const { projects, plan } = await fixture(t, 3);
  const repos = plan.map((step) => path.join(projects, step.rel));
  for (const repo of repos) await writeFile(path.join(repo, "tracked.txt"), "local edit\n");
  const gitdir = (await git(repos[0], "rev-parse", "--absolute-git-dir")).stdout.trim();
  await writeFile(path.join(gitdir, "MERGE_HEAD"), `${"0".repeat(40)}\n`);
  await writeFile(path.join(gitdir, "CHERRY_PICK_HEAD"), `${"0".repeat(40)}\n`);
  const secondDir = (await git(repos[1], "rev-parse", "--absolute-git-dir")).stdout.trim();
  await mkdir(path.join(secondDir, "rebase-apply"));
  const thirdDir = (await git(repos[2], "rev-parse", "--absolute-git-dir")).stdout.trim();
  await writeFile(path.join(thirdDir, "REVERT_HEAD"), `${"0".repeat(40)}\n`);
  const { stdout } = await run("sh", ["-c", syncScript(rootExpr(projects), plan, normalizeOptions())]);
  const rows = results(stdout);
  assert.equal(rows.length, 3);
  for (const row of rows) {
    assert.equal(row[2], "skipped");
    assert.match(row[3], /unfinished merge or rebase/);
  }
  for (const repo of repos) {
    assert.equal(await readFile(path.join(repo, "tracked.txt"), "utf8"), "local edit\n");
    assert.equal((await git(repo, "stash", "list")).stdout, "");
  }
});

test("a checkout blocked by racing files retries and then aligns", async (t) => {
  const { root, origin, projects, plan } = await fixture(t, 1);
  const repo = path.join(projects, plan[0].rel);
  await writeFile(path.join(origin, "tracked.txt"), "updated\n");
  await git(origin, "commit", "-am", "Update fixture");
  await writeFile(path.join(repo, "tracked.txt"), "local edit\n");
  const bin = path.join(root, "bin");
  const marker = path.join(root, "checkout-failed-once");
  const realGit = (await run("sh", ["-c", "command -v git"])).stdout.trim();
  await mkdir(bin);
  await writeFile(path.join(bin, "git"), `#!/bin/sh
if [ "$3" = checkout ] && [ ! -f "$PZZA_SHIM_MARKER" ]; then touch "$PZZA_SHIM_MARKER"; echo "error: Your local changes to the following files would be overwritten by checkout" >&2; exit 1; fi
exec "$PZZA_TEST_GIT" "$@"
`, { mode: 0o700 });
  const { stdout } = await run("sh", ["-c", syncScript(rootExpr(projects), plan, normalizeOptions())], {
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, PZZA_SHIM_MARKER: marker, PZZA_TEST_GIT: realGit },
  });
  const rows = results(stdout);
  assert.equal(rows[0][2], "stashed");
  assert.match(rows[0][3], /on the latest /);
  assert.equal(await readFile(marker, "utf8"), "");
  assert.equal(await readFile(path.join(repo, "tracked.txt"), "utf8"), "updated\n");
  assert.match((await git(repo, "stash", "list")).stdout, /pzza-sync/);
  assert.match((await git(repo, "stash", "show", "-p", "stash@{0}")).stdout, /local edit/);
  assert.notEqual((await git(repo, "for-each-ref", "refs/pzza-sync/stashes")).stdout, "");
});

test("cloning a dead origin skips without creating anything", async (t) => {
  const { projects } = await fixture(t, 0);
  const { stdout } = await run("sh", ["-c", syncScript(rootExpr(projects), [{ rel: "dead", action: "clone", origin: "https://localhost:1/dead.git" }], normalizeOptions())]);
  const rows = results(stdout);
  assert.equal(rows[0][2], "skipped");
  assert.match(rows[0][3], /nothing cloned/);
  let missing = false;
  try { await readFile(path.join(projects, "dead", ".git", "HEAD"), "utf8"); } catch { missing = true; }
  assert.equal(missing, true);
});

test("sync stops before alignment when another edit arrives during fetch", async (t) => {
  const { root, origin, projects, plan } = await fixture(t, 1);
  const repo = path.join(projects, plan[0].rel);
  const before = (await git(repo, "rev-parse", "HEAD")).stdout.trim();
  await writeFile(path.join(origin, "remote.txt"), "remote update\n");
  await git(origin, "add", ".");
  await git(origin, "commit", "-m", "Concurrent edit fixture");
  const bin = path.join(root, "bin");
  const edited = path.join(repo, "arrived-during-sync.txt");
  const realGit = (await run("sh", ["-c", "command -v git"])).stdout.trim();
  await mkdir(bin);
  await writeFile(path.join(bin, "git"), `#!/bin/sh
if [ "$3" = fetch ]; then printf 'concurrent edit\\n' > "$PZZA_EDIT_PATH"; fi
exec "$PZZA_TEST_GIT" "$@"
`, { mode: 0o700 });

  const { stdout } = await run("sh", ["-c", syncScript(rootExpr(projects), plan, normalizeOptions())], {
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, PZZA_EDIT_PATH: edited, PZZA_TEST_GIT: realGit },
  });
  assert.equal(results(stdout)[0][2], "skipped");
  assert.match(results(stdout)[0][3], /working files changed during sync/);
  assert.match(results(stdout)[0][3], /stashed 1 change\(s\) in refs\/pzza-sync\/stashes\//);
  assert.equal((await git(repo, "rev-parse", "HEAD")).stdout.trim(), before);
  // The racing file was preserved in a durable stash on every attempt, never lost.
  // Untracked content lives in the stash's third parent, not in `stash show`.
  assert.match((await git(repo, "stash", "list")).stdout, /pzza-sync/);
  assert.equal((await git(repo, "ls-tree", "-r", "--name-only", "stash@{0}^3")).stdout.trim(), "arrived-during-sync.txt");
});

test("per-repository Sync lock leaves a live owner checkout alone", async (t) => {
  const { projects, plan } = await fixture(t, 1);
  const repo = path.join(projects, plan[0].rel);
  const before = (await git(repo, "rev-parse", "HEAD")).stdout.trim();
  const lock = path.join(repo, ".git", "pzza-sync.lock");
  await mkdir(lock);
  await writeFile(path.join(lock, "owner"), `${process.pid}\n`);
  const { stdout } = await run("sh", ["-c", syncScript(rootExpr(projects), plan, normalizeOptions())]);
  assert.equal(results(stdout)[0][2], "failed");
  assert.match(results(stdout)[0][3], new RegExp(`another Sync is updating this repository \\(process ${process.pid}\\)`));
  assert.equal((await git(repo, "rev-parse", "HEAD")).stdout.trim(), before);
});

test("sync safely reclaims a lock whose recorded owner exited", async (t) => {
  const { projects, plan } = await fixture(t, 1);
  const repo = path.join(projects, plan[0].rel);
  const lock = path.join(repo, ".git", "pzza-sync.lock");
  const owner = path.join(lock, "owner");
  await mkdir(lock);
  await writeFile(owner, "99999999\n");
  const { stdout } = await run("sh", ["-c", syncScript(rootExpr(projects), plan, normalizeOptions())]);
  assert.equal(results(stdout)[0][2], "current");
  await assert.rejects(readFile(owner, "utf8"));
});

test("cancelled Sync releases its owned repository lock", async (t) => {
  const { root, origin, projects, plan } = await fixture(t, 1);
  const repo = path.join(projects, plan[0].rel);
  const before = (await git(repo, "rev-parse", "HEAD")).stdout.trim();
  await writeFile(path.join(origin, "remote.txt"), "remote update\n");
  await git(origin, "add", ".");
  await git(origin, "commit", "-m", "Cancellation lock fixture");
  const bin = path.join(root, "bin");
  const started = path.join(root, "fetch-started");
  const realGit = (await run("sh", ["-c", "command -v git"])).stdout.trim();
  await mkdir(bin);
  await writeFile(path.join(bin, "git"), `#!/bin/sh
if [ "$3" = fetch ]; then : > "$PZZA_FETCH_STARTED"; sleep 2; fi
exec "$PZZA_TEST_GIT" "$@"
`, { mode: 0o700 });
  const child = childProcess.spawn("sh", ["-c", syncScript(rootExpr(projects), plan, normalizeOptions())], {
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, PZZA_FETCH_STARTED: started, PZZA_TEST_GIT: realGit },
    stdio: "ignore",
  });
  const owner = path.join(repo, ".git", "pzza-sync.lock", "owner");
  let ownerPid = 0;
  t.after(() => {
    if (ownerPid > 0) {
      try { process.kill(ownerPid, "SIGKILL"); } catch { /* The worker already exited. */ }
    }
    if (child.exitCode === null) child.kill("SIGKILL");
  });
  await waitForFile(started);
  ownerPid = Number((await readFile(owner, "utf8")).trim());
  assert.notEqual(ownerPid, process.pid);
  process.kill(ownerPid, "SIGTERM");
  await waitForExit(child);

  await assert.rejects(readFile(owner, "utf8"));
  assert.equal((await git(repo, "rev-parse", "HEAD")).stdout.trim(), before);
  await assert.rejects(readFile(path.join(repo, "remote.txt"), "utf8"));
  const resumed = await run("sh", ["-c", syncScript(rootExpr(projects), plan, normalizeOptions())]);
  assert.equal(results(resumed.stdout)[0][2], "updated");
});

test("scan progress counts failed devices and does not fabricate repositories", async () => {
  const updates = [];
  // An existing folder outside home is refused on the device.
  const result = await scanProjects(
    { root: await realpath(os.tmpdir()), devices: [{ id: "local", host: "" }] },
    { onProgress: (progress) => updates.push(progress) },
  );
  assert.equal(result.devices[0].error, "projects root is outside home");
  assert.deepEqual(result.devices[0].repos, []);
  assert.deepEqual(updates.at(-1), {
    completed: 1, total: 1, repos: 0, finished: [{ id: "local", error: true }],
  });
});

test("a reachable device without the projects root scans as an empty device, not an error", async (t) => {
  const { root } = await fixture(t, 0);
  const updates = [];
  const result = await scanProjects(
    { root: path.join(root, "missing", "Projects"), devices: [{ id: "local", host: "" }] },
    { onProgress: (progress) => updates.push(progress) },
  );
  assert.equal(result.devices[0].error, null);
  assert.equal(result.devices[0].rootMissing, true);
  assert.deepEqual(result.devices[0].repos, []);
  assert.deepEqual(updates.at(-1).finished, [{ id: "local", error: false }]);
  // Nothing is created by a scan.
  await assert.rejects(readdir(path.join(root, "missing")));
});

const shell = async (_host, script) => {
  try {
    const { stdout, stderr } = await exec("sh", ["-c", script], { timeout: 20_000 });
    return { ok: true, stdout, stderr, error: null };
  } catch (error) {
    return { ok: false, stdout: String(error.stdout ?? ""), stderr: String(error.stderr ?? ""), error: error.message };
  }
};

test("projects root creation stays inside home and reuses folders that differ only in case", async (t) => {
  const { root } = await fixture(t, 0);
  for (const invalid of ["", "relative/Projects", "~/../outside", "~/a/../../b", "~/$(touch x)", "~/a`b`", "~/a*", "~/a;b'"]) {
    assert.equal(createRootScript(invalid), null, invalid);
  }
  const device = { id: "local", name: "Local", host: "" };
  // The literal path is made with every missing parent, below the home folder.
  const tilde = `~/${path.relative(homedir(), root)}/fresh/Projects`;
  const made = await createProjectsRoot({ root: tilde, device }, { run: shell });
  assert.equal(made.error, undefined);
  assert.equal(made.root, path.join(await realpath(root), "fresh", "Projects"));
  assert.deepEqual(await readdir(path.join(root, "fresh", "Projects")), []);
  // Running it again is a no-op on the existing folder.
  assert.equal((await createProjectsRoot({ root: tilde, device }, { run: shell })).root, made.root);
  // An existing parent that differs in case is reused, never duplicated.
  await mkdir(path.join(root, "Code"));
  await createProjectsRoot({ root: path.join(root, "code", "Projects"), device }, { run: shell });
  assert.deepEqual((await readdir(root)).filter((name) => name.toLowerCase() === "code"), ["Code"]);
  assert.deepEqual(await readdir(path.join(root, "Code")), ["Projects"]);
});

test("projects root creation refuses absolute roots outside home, symlink escapes and bad requests", async (t) => {
  const { root } = await fixture(t, 0);
  const outside = await mkdtemp(path.join(await realpath(os.tmpdir()), "pzza-root-outside-"));
  t.after(() => rm(outside, { recursive: true, force: true }));
  const device = { id: "local", name: "Local", host: "" };
  const absolute = await createProjectsRoot({ root: path.join(outside, "Projects"), device }, { run: shell });
  assert.equal(absolute.error, "projects root is outside home");
  await symlink(outside, path.join(root, "link"));
  const escaped = await createProjectsRoot({ root: path.join(root, "link", "nested", "Projects"), device }, { run: shell });
  assert.equal(escaped.error, "projects root is outside home");
  assert.deepEqual(await readdir(outside), [], "nothing is created outside home");
  let ran = 0;
  const counted = async (...args) => { ran++; return shell(...args); };
  for (const body of [null, [], { root: "~/Projects" }, { root: "~/Projects", device: "local" }, { root: "~/../x", device }, { root: "~/Projects", device: { id: "x", host: "-oProxyCommand=x" } }]) {
    assert.ok((await createProjectsRoot(body, { run: counted })).error);
  }
  assert.equal(ran, 0);
});

test("sync creates a missing projects root only on devices that receive a clone", async (t) => {
  const { root } = await fixture(t, 0);
  const projectsRoot = path.join(root, "fresh", "Projects");
  const origin = "https://example.invalid/team/app.git";
  const scan = { root: projectsRoot, devices: [
    { id: "a", name: "a", host: "alpha", error: null, repos: [{ rel: "app", origin, envs: [] }] },
    { id: "b", name: "b", host: "", error: null, rootMissing: true, root: null, repos: [] },
    { id: "c", name: "c", host: "charlie", error: null, rootMissing: true, root: null, repos: [] },
  ] };
  const scripts = [];
  const result = await syncProjects({
    root: projectsRoot,
    devices: [{ id: "a", host: "alpha" }, { id: "b", host: "" }, { id: "c", host: "charlie" }],
    options: { deviceClone: { c: "chosen" } },
  }, {
    scan: async () => scan,
    probe: () => "",
    copy: async () => { throw new Error("no env copies expected"); },
    run: async (host, script, timeout) => {
      scripts.push([host, script.includes("pz_mkroot") ? "create" : "sync"]);
      if (script.includes("pz_mkroot")) return shell(host, script, timeout);
      const rels = [...script.matchAll(/pz_clone \S+ '([^']+)'/g)].map((match) => match[1]);
      const updates = [...script.matchAll(/pz_start_update '([^']+)'/g)].map((match) => match[1]);
      return { ok: true, stdout: [...rels.map((rel) => `PZZA_R\t${rel}\tcloned\tmain`), ...updates.map((rel) => `PZZA_R\t${rel}\tcurrent\tmain`)].join("\n"), stderr: "" };
    },
  });
  assert.deepEqual(scripts.filter(([, kind]) => kind === "create"), [["", "create"]]);
  assert.deepEqual(await readdir(projectsRoot), []);
  assert.deepEqual(result.devices.find((d) => d.id === "b").results.map((r) => [r.rel, r.status]), [["app", "cloned"]]);
  const calm = result.devices.find((d) => d.id === "c");
  assert.equal(calm.error, null);
  assert.deepEqual(calm.results.map((r) => [r.rel, r.status, r.detail]), [["app", "skipped", "not chosen for this device"]]);
});


test("sync leaves a local baseline with unpushed commits alone, before stashing anything", async (t) => {
  const { projects, origin, plan } = await fixture(t, 1);
  const repo = path.join(projects, plan[0].rel);
  await git(repo, "config", "user.name", "Sync Test");
  await git(repo, "config", "user.email", "sync-test@example.invalid");
  await git(origin, "checkout", "-b", "development");
  await writeFile(path.join(origin, "remote-development.txt"), "remote development\n");
  await git(origin, "add", ".");
  await git(origin, "commit", "-m", "Remote development");

  // A local "Merge into base" on development that was never pushed.
  await git(repo, "checkout", "-b", "development");
  await writeFile(path.join(repo, "merged-task.txt"), "merged task work\n");
  await git(repo, "add", ".");
  await git(repo, "commit", "-m", "Merge task into development");
  const merged = (await git(repo, "rev-parse", "HEAD")).stdout.trim();
  await writeFile(path.join(repo, "tracked.txt"), "unfinished tracked edit\n");

  for (const current of ["development", "feature"]) {
    if (current === "feature") await git(repo, "checkout", "-q", "-b", "feature");
    const { stdout } = await run("sh", ["-c", syncScript(rootExpr(projects), plan, normalizeOptions())]);
    const [row] = results(stdout);
    assert.equal(row[2], "skipped", current);
    assert.match(row[3], /local development has 1 commit\(s\) not on origin; left alone/);
    assert.equal((await git(repo, "branch", "--show-current")).stdout.trim(), current);
    assert.equal((await git(repo, "rev-parse", "refs/heads/development")).stdout.trim(), merged);
    assert.equal(await readFile(path.join(repo, "tracked.txt"), "utf8"), "unfinished tracked edit\n", "nothing was stashed");
    assert.equal((await git(repo, "stash", "list")).stdout, "");
    assert.equal((await git(repo, "for-each-ref", "refs/pzza-sync")).stdout, "");
  }
});

test("sync parks the checked-out tip before aligning the selected baseline", async (t) => {
  const { projects, origin, plan } = await fixture(t, 1);
  const repo = path.join(projects, plan[0].rel);
  await git(repo, "config", "user.name", "Sync Test");
  await git(repo, "config", "user.email", "sync-test@example.invalid");

  await git(origin, "checkout", "-b", "development");
  await writeFile(path.join(origin, "remote-development.txt"), "remote development\n");
  await git(origin, "add", ".");
  await git(origin, "commit", "-m", "Remote development");
  const remoteTip = (await git(origin, "rev-parse", "HEAD")).stdout.trim();

  await git(repo, "checkout", "-b", "feature", "main");
  await writeFile(path.join(repo, "feature.txt"), "local source\n");
  await git(repo, "add", ".");
  await git(repo, "commit", "-m", "Local feature");
  const sourceTip = (await git(repo, "rev-parse", "HEAD")).stdout.trim();
  await writeFile(path.join(repo, "tracked.txt"), "unfinished tracked edit\n");
  await writeFile(path.join(repo, "untracked.txt"), "unfinished untracked edit\n");

  const first = await run("sh", ["-c", syncScript(rootExpr(projects), plan, normalizeOptions())]);
  const row = results(first.stdout)[0];
  assert.equal(row[2], "stashed");
  assert.match(row[3], /recovery refs: source /);
  assert.match(row[3], new RegExp(`git branch recover-source-${sourceTip} refs/pzza-sync/backups/${sourceTip}`));
  assert.match(row[3], /git stash apply [a-f0-9]+ to restore/);
  assert.equal((await git(repo, "branch", "--show-current")).stdout.trim(), "development");
  assert.equal((await git(repo, "rev-parse", "HEAD")).stdout.trim(), remoteTip);
  assert.equal((await git(repo, "rev-parse", `refs/pzza-sync/backups/${sourceTip}`)).stdout.trim(), sourceTip);
  assert.equal((await git(repo, "rev-parse", "refs/heads/feature")).stdout.trim(), sourceTip, "the feature branch itself stays");
  await assert.rejects(git(repo, "merge-base", "--is-ancestor", sourceTip, "HEAD"));
  assert.match((await git(repo, "stash", "show", "-p")).stdout, /unfinished tracked edit/);
  assert.equal((await git(repo, "show", "stash@{0}^3:untracked.txt")).stdout, "unfinished untracked edit\n");

  const beforeRepeat = (await git(repo, "for-each-ref", "--format=%(refname):%(objectname)", "refs/pzza-sync")).stdout;
  const second = await run("sh", ["-c", syncScript(rootExpr(projects), plan, normalizeOptions())]);
  assert.equal(results(second.stdout)[0][2], "current");
  assert.equal((await git(repo, "for-each-ref", "--format=%(refname):%(objectname)", "refs/pzza-sync")).stdout, beforeRepeat);
});

test("behind-only selected baselines fast-forward without a recovery ref", async (t) => {
  const { projects, origin, plan } = await fixture(t, 1);
  const repo = path.join(projects, plan[0].rel);
  const before = (await git(repo, "rev-parse", "HEAD")).stdout.trim();
  await writeFile(path.join(origin, "remote.txt"), "fast forward\n");
  await git(origin, "add", ".");
  await git(origin, "commit", "-m", "Fast forward");
  const remote = (await git(origin, "rev-parse", "HEAD")).stdout.trim();
  const result = await run("sh", ["-c", syncScript(rootExpr(projects), plan, normalizeOptions())]);
  assert.equal(results(result.stdout)[0][2], "updated");
  assert.equal((await git(repo, "rev-parse", "HEAD")).stdout.trim(), remote);
  await git(repo, "merge-base", "--is-ancestor", before, "HEAD");
  assert.equal((await git(repo, "for-each-ref", "refs/pzza-sync/backups")).stdout, "");
});

test("transferred GitHub origins reconcile only with immutable identity proof and retain exclusions", async () => {
  const makeScan = () => ({ devices: [
    deviceMetadata("a", [repoMetadata("same", "git@github.com:old-owner/app.git")]),
    deviceMetadata("b", [repoMetadata("same", "https://github.com/pzzaworks/app.git")]),
  ] });
  const scan = makeScan();
  const oldId = projectIdFor("a", scan.devices[0].repos[0]);
  await reconcileGithubOrigins(scan, async () => ({ id: 123, fullName: "pzzaworks/app" }));
  assert.equal(scan.devices[0].repos[0].originalProjectId, oldId);
  assert.equal(originKey("git@github.com:PzzaWorks/App.git"), "github.com/pzzaworks/app");
  assert.equal(groupProjects(scan).length, 1);
  assert.ok(planSync(scan).every((device) => device.plan.length === 1 && device.skipped.length === 0));
  const migrated = migrateProjectOptions({ repos: { [oldId]: { enabled: false, env: false } } }, scan);
  assert.deepEqual(migrated.repos[scan.devices[0].repos[0].projectId], { enabled: false, env: false });
  for (const resolver of [
    async (name) => ({ id: name.startsWith("old-owner") ? 123 : 456, fullName: "pzzaworks/app" }),
    async () => null,
    async () => { throw new Error("unavailable"); },
  ]) {
    const unverified = await reconcileGithubOrigins(makeScan(), resolver);
    assert.equal(groupProjects(unverified).length, 2);
    const unverifiedPlans = planSync(unverified);
    assert.ok(unverifiedPlans.every((device) => device.plan.length === 2 && device.skipped.length === 0));
    assert.ok(unverifiedPlans.every((device) => device.plan.some((step) => step.rel === "same-2" && step.action === "clone")));
  }
});


// A sync with "Switch to the latest development or main" turned off.
const syncInPlace = async (projects, plan) => {
  const { stdout } = await run("sh", ["-c", syncScript(rootExpr(projects), plan, normalizeOptions({ switchToDefault: false }))]);
  return new Map(results(stdout).map(([, rel, status, detail]) => [rel, { status, detail }]));
};
const headOf = async (repo) => (await git(repo, "rev-parse", "HEAD")).stdout.trim();
const commitFile = async (repo, name, text) => {
  await git(repo, "config", "user.name", "Sync Test");
  await git(repo, "config", "user.email", "sync-test@example.invalid");
  await writeFile(path.join(repo, name), text);
  await git(repo, "add", "-f", name);
  await git(repo, "commit", "-m", `Write ${name}`);
};

test("with switching off, a checkout on main still moves forward and loses nothing", async t => {
  const { projects, origin, plan } = await fixture(t, 6);
  const [behind, untracked, edited, ahead, colliding, detached] = plan.map(({ rel }) => path.join(projects, rel));
  const old = await headOf(behind);
  await writeFile(path.join(untracked, "notes.txt"), "mine\n");
  await writeFile(path.join(edited, "tracked.txt"), "my edit\n");
  await commitFile(ahead, "local.txt", "unpushed\n");
  const aheadHead = await headOf(ahead);
  await writeFile(path.join(colliding, ".git", "info", "exclude"), "remote.txt\n");
  await writeFile(path.join(colliding, "remote.txt"), "my ignored file\n");
  await git(detached, "checkout", "--quiet", "--detach");
  await commitFile(origin, "remote.txt", "remote update\n");
  const latest = await headOf(origin);

  const rows = await syncInPlace(projects, plan);
  const row = (index) => rows.get(plan[index].rel);
  assert.equal(row(0).status, "updated");
  assert.equal(await headOf(behind), latest);
  assert.equal(row(1).status, "updated", "an untracked file does not hold an update back");
  assert.equal(await headOf(untracked), latest);
  assert.equal(await readFile(path.join(untracked, "notes.txt"), "utf8"), "mine\n");
  assert.equal(row(2).status, "dirty");
  assert.match(row(2).detail, /^1 uncommitted change\(s\) on main, left alone/);
  assert.equal(await headOf(edited), old);
  assert.equal(await readFile(path.join(edited, "tracked.txt"), "utf8"), "my edit\n");
  assert.equal(row(3).status, "skipped");
  assert.match(row(3).detail, /local main has 1 commit\(s\) not on origin/);
  assert.equal(await headOf(ahead), aheadHead);
  assert.equal(row(4).status, "skipped");
  assert.match(row(4).detail, /untracked or ignored files here have the names of incoming ones/);
  assert.equal(await headOf(colliding), old);
  assert.equal(await readFile(path.join(colliding, "remote.txt"), "utf8"), "my ignored file\n");
  assert.deepEqual(row(5), { status: "skipped", detail: "detached HEAD; left alone" });
  assert.equal(await headOf(detached), old);
  for (const repo of [behind, untracked, edited, ahead, colliding]) {
    assert.equal((await git(repo, "branch", "--show-current")).stdout.trim(), "main");
    assert.equal((await git(repo, "stash", "list")).stdout, "");
  }

  const again = await syncInPlace(projects, plan.slice(0, 2));
  assert.deepEqual([...again.values()], [{ status: "current", detail: "main" }, { status: "current", detail: "main" }]);
});

test("with switching off, main follows main even where origin has development", async t => {
  const { projects, origin, plan } = await fixture(t, 3);
  const [onMain, onDevelopment, edited] = plan.map(({ rel }) => path.join(projects, rel));
  await git(origin, "checkout", "--quiet", "-b", "development");
  await git(onDevelopment, "fetch", "--quiet", "origin");
  await git(onDevelopment, "checkout", "--quiet", "development");
  await commitFile(origin, "development.txt", "development\n");
  const development = await headOf(origin);
  await git(origin, "checkout", "--quiet", "main");
  await commitFile(origin, "main.txt", "main\n");
  const main = await headOf(origin);

  const rows = await syncInPlace(projects, plan);
  assert.deepEqual(plan.map(({ rel }) => rows.get(rel).status), ["updated", "updated", "updated"]);
  assert.equal(await headOf(onMain), main);
  assert.equal((await git(onMain, "branch", "--show-current")).stdout.trim(), "main");
  assert.equal(await headOf(onDevelopment), development);
  assert.equal((await git(onDevelopment, "branch", "--show-current")).stdout.trim(), "development");

  // Edits in a checkout that is already on the latest commit are not a problem.
  await writeFile(path.join(edited, "tracked.txt"), "my edit\n");
  assert.deepEqual((await syncInPlace(projects, [plan[2]])).get(plan[2].rel), { status: "current", detail: "main" });

  await git(origin, "branch", "-D", "development");
  assert.deepEqual((await syncInPlace(projects, [plan[1]])).get(plan[1].rel), { status: "skipped", detail: "origin has no development branch; left alone" });
});

test("another repository behind the same address is named, not reported as unpushed commits", async t => {
  const { projects, origin, plan } = await fixture(t, 1);
  const repo = path.join(projects, plan[0].rel);
  const before = await headOf(repo);
  await git(origin, "checkout", "--quiet", "--orphan", "replacement");
  await commitFile(origin, "readme.txt", "another project\n");
  await git(origin, "branch", "-D", "main");
  await git(origin, "branch", "-m", "main");
  for (const switchToDefault of [false, true]) {
    const { stdout } = await run("sh", ["-c", syncScript(rootExpr(projects), plan, normalizeOptions({ switchToDefault }))]);
    assert.equal(results(stdout)[0][2], "skipped");
    assert.match(results(stdout)[0][3], /unrelated history/);
    assert.equal(await headOf(repo), before);
  }
});

test("with switching off, a checkout on another branch is left untouched", async t => {
  const { projects, origin, plan } = await fixture(t, 1);
  const repo = path.join(projects, plan[0].rel);
  await git(repo, "checkout", "-b", "feature");
  await writeFile(path.join(repo, "tracked.txt"), "feature edit\n");
  await writeFile(path.join(origin, "remote.txt"), "remote update\n");
  await git(origin, "add", ".");
  await git(origin, "commit", "-m", "Remote opt-out fixture");
  const { stdout } = await run("sh", ["-c", syncScript(rootExpr(projects), plan, normalizeOptions({ switchToDefault: false }))]);
  assert.equal(results(stdout)[0][2], "skipped");
  assert.match(results(stdout)[0][3], /switching branches is off/);
  assert.equal((await git(repo, "branch", "--show-current")).stdout.trim(), "feature");
  assert.equal(await readFile(path.join(repo, "tracked.txt"), "utf8"), "feature edit\n");
  assert.equal((await git(repo, "stash", "list")).stdout, "");
});

test("sync reports untracked work as unresolved when stashing is disabled", async t => {
  const { projects, plan } = await fixture(t, 1);
  const repo = path.join(projects, plan[0].rel);
  await writeFile(path.join(repo, "draft.txt"), "recoverable draft\n");
  const { stdout } = await run("sh", ["-c", syncScript(rootExpr(projects), plan, normalizeOptions({ stashDirty: false }))]);
  assert.equal(results(stdout)[0][2], "dirty");
  assert.equal(await readFile(path.join(repo, "draft.txt"), "utf8"), "recoverable draft\n");
  assert.equal((await git(repo, "stash", "list")).stdout, "");
});

test("cancellation finishes the active batch and skips remaining work", async () => {
  const operationId = "cancel-test";
  let calls = 0;
  const result = await syncProjects({ root: "~/Projects", devices: [{ id: "local", host: "" }], operationId }, {
    scan: async () => ({ root: "~/Projects", devices: [{ id: "local", host: "", name: "Local", repos: ["a", "b", "c", "d", "e"].map(rel => ({ rel, origin: `https://example.invalid/${rel}.git`, envs: [] })) }] }),
    run: async () => { calls++; cancelProjectSync(operationId); return { ok: true, stdout: ["a", "b", "c", "d"].map(rel => `PZZA_R\t${rel}\tcurrent\t\n`).join(""), stderr: "" }; },
    copy: async () => { throw new Error("No environment writes after cancellation"); },
  });
  assert.equal(calls, 1);
  assert.equal(result.cancelled, true);
  assert.equal(result.devices[0].results.find(item => item.rel === "e").status, "skipped");
  assert.equal(result.devices[0].results.filter(item => item.status === "current").length, 4);
});

test("environment replacement retains a private durable backup", async t => {
  const { projects, plan } = await fixture(t, 1);
  const repo = path.join(projects, plan[0].rel);
  await writeFile(path.join(repo, ".env"), "LOCAL_SETTING=before\n");
  const source = path.join(projects, "source-env");
  await writeFile(source, "LOCAL_SETTING=after\n");
  const script = envWriteScript(rootExpr(projects), plan[0].rel, ".env");
  const child = childProcess.spawn("sh", ["-c", script], { stdio: ["pipe", "ignore", "pipe"] });
  child.stdin.end(await readFile(source));
  const code = await new Promise((resolve, reject) => { child.on("error", reject); child.on("exit", resolve); });
  assert.equal(code, 0);
  assert.equal(await readFile(path.join(repo, ".env"), "utf8"), "LOCAL_SETTING=after\n");
  const backupRoot = path.join(repo, ".git", "pzza-env-backups");
  const backups = await readdir(backupRoot);
  assert.equal(backups.length, 1);
  assert.equal(await readFile(path.join(backupRoot, backups[0]), "utf8"), "LOCAL_SETTING=before\n");
});

test("sync never overwrites ignored local files during integration", async t => {
  const { projects, origin, plan } = await fixture(t, 1);
  const repo = path.join(projects, plan[0].rel);
  await writeFile(path.join(repo, ".git/info/exclude"), "local.config\n");
  await writeFile(path.join(repo, "local.config"), "local settings\n");
  await writeFile(path.join(origin, "local.config"), "remote settings\n");
  await git(origin, "add", "local.config");
  await git(origin, "commit", "-m", "Add configuration fixture");
  const { stdout } = await run("sh", ["-c", syncScript(rootExpr(projects), plan, normalizeOptions())]);
  assert.equal(results(stdout)[0][2], "skipped");
  assert.equal(await readFile(path.join(repo, "local.config"), "utf8"), "local settings\n");
});

test("cancellation arriving before sync request prevents every write", async () => {
  const operationId = "early-cancellation-test";
  cancelProjectSync(operationId);
  const result = await syncProjects({ root: "~/Projects", operationId }, {
    scan: async () => ({ root: "~/Projects", devices: [{ id: "local", host: "", name: "Local", repos: [{ rel: "repo", origin: "https://example.invalid/repo.git", envs: [] }] }] }),
    run: async () => { throw new Error("Cancelled work must not start"); },
    copy: async () => { throw new Error("Cancelled work must not copy files"); },
  });
  assert.equal(result.cancelled, true);
  assert.equal(result.devices[0].results[0].status, "skipped");
});

test("dirty current repositories preserve work before no-op checks and clean ones avoid transfers", async t => {
  const { root, projects, origin, plan } = await fixture(t, 1);
  const repo = path.join(projects, plan[0].rel);
  const bin = path.join(root, "bin");
  const log = path.join(root, "git.log");
  const realGit = (await run("sh", ["-c", "command -v git"])).stdout.trim();
  await mkdir(bin);
  await writeFile(path.join(bin, "git"), `#!/bin/sh
printf '%s\\n' "$3" >> "$PZZA_TEST_LOG"
exec "$PZZA_TEST_GIT" "$@"
`, { mode: 0o700 });
  const environment = { ...process.env, PATH: `${bin}:${process.env.PATH}`, PZZA_TEST_GIT: realGit, PZZA_TEST_LOG: log };
  await writeFile(path.join(repo, "tracked.txt"), "unfinished work\n");
  await writeFile(path.join(repo, "draft.txt"), "unfinished draft\n");
  const first = await run("sh", ["-c", syncScript(rootExpr(projects), plan, normalizeOptions())], { env: environment });
  assert.equal(results(first.stdout)[0][2], "stashed");
  const commands = (await readFile(log, "utf8")).trim().split("\n");
  assert.equal(commands.filter(command => command === "ls-remote").length, 1);
  assert.ok(commands.includes("status"), "dirty work must be checked before the no-op decision");
  assert.ok(commands.includes("stash"), "dirty work must be preserved before the no-op decision");
  for (const command of ["fetch", "checkout", "merge", "push"]) assert.ok(!commands.includes(command), `${command} must not run for an unchanged selected baseline`);
  assert.equal(await readFile(path.join(repo, "tracked.txt"), "utf8"), "initial\n");
  assert.match((await git(repo, "stash", "show", "-p")).stdout, /unfinished work/);

  await writeFile(path.join(origin, "new.txt"), "new upstream file\n");
  await git(origin, "add", "new.txt");
  await git(origin, "commit", "-m", "New upstream fixture");
  const second = await run("sh", ["-c", syncScript(rootExpr(projects), plan, normalizeOptions())], { env: environment });
  assert.equal(results(second.stdout)[0][2], "updated");
  assert.equal(await readFile(path.join(repo, "new.txt"), "utf8"), "new upstream file\n");
  assert.match((await git(repo, "stash", "show", "-p")).stdout, /unfinished work/);
  assert.equal((await git(repo, "show", "stash@{0}^3:draft.txt")).stdout, "unfinished draft\n");

  await writeFile(log, "");
  const third = await run("sh", ["-c", syncScript(rootExpr(projects), plan, normalizeOptions())], { env: environment });
  assert.equal(results(third.stdout)[0][2], "current");
  const cleanCommands = (await readFile(log, "utf8")).trim().split("\n");
  assert.ok(cleanCommands.includes("status"));
  for (const command of ["fetch", "stash", "checkout", "merge"]) assert.ok(!cleanCommands.includes(command), `${command} must not run for a clean current baseline`);
});

test("live checks handle selected development/main branches without origin HEAD", async t => {
  const { projects, origin, plan } = await fixture(t, 1);
  const repo = path.join(projects, plan[0].rel);
  await git(origin, "checkout", "-b", "development");
  await writeFile(path.join(origin, "development.txt"), "development baseline\n");
  await git(origin, "add", "development.txt");
  await git(origin, "commit", "-m", "Development baseline fixture");

  const development = await run("sh", ["-c", syncScript(rootExpr(projects), plan, normalizeOptions())]);
  assert.equal(results(development.stdout)[0][2], "updated");
  assert.equal((await git(repo, "branch", "--show-current")).stdout.trim(), "development");
  assert.equal(await readFile(path.join(repo, "development.txt"), "utf8"), "development baseline\n");

  await git(origin, "checkout", "main");
  await git(origin, "branch", "-D", "development");
  const developmentTip = (await git(repo, "rev-parse", "HEAD")).stdout.trim();
  const main = await run("sh", ["-c", syncScript(rootExpr(projects), plan, normalizeOptions())]);
  assert.equal(results(main.stdout)[0][2], "updated");
  assert.equal((await git(repo, "branch", "--show-current")).stdout.trim(), "main");
  assert.equal((await git(repo, "rev-parse", `refs/pzza-sync/backups/${developmentTip}`)).stdout.trim(), developmentTip);

  await git(origin, "checkout", "-b", "next");
  await git(origin, "branch", "-D", "main");
  const neither = await run("sh", ["-c", syncScript(rootExpr(projects), plan, normalizeOptions())]);
  assert.equal(results(neither.stdout)[0][2], "skipped");
  assert.match(results(neither.stdout)[0][3], /neither development nor main/);
  assert.equal((await git(repo, "branch", "--show-current")).stdout.trim(), "main");
});

test("sync batches independent repositories in the actual service and stops retrying an unavailable device", async () => {
  const repos = Array.from({ length: 10 }, (_, index) => ({ rel: `repo-${index}`, origin: `https://example.invalid/repo-${index}.git`, envs: [] }));
  const scan = async (_body, options) => {
    assert.equal(options.freshOrigins, true, "sync must verify ownership redirects before copying files");
    return { root: "~/Projects", devices: [{ id: "local", host: "", name: "Local", repos }] };
  };
  const batches = [];
  const result = await syncProjects({ root: "~/Projects" }, {
    scan,
    run: async (_host, script, timeout) => {
      const names = [...script.matchAll(/\(pz_start_update '([^']+)'/g)].map(match => match[1]);
      batches.push(names);
      assert.equal(timeout, 15 * 60_000, "background transfers must retain time for larger repositories");
      return { ok: true, stdout: names.map(rel => `PZZA_R\t${rel}\tcurrent\t\n`).join(""), stderr: "" };
    },
  });
  assert.deepEqual(batches.map(batch => batch.length), [4, 4, 2]);
  assert.equal(result.devices[0].results.filter(item => item.status === "current").length, 10);
  let attempts = 0;
  const unavailable = await syncProjects({ root: "~/Projects" }, {
    scan,
    run: async () => { attempts++; return { ok: false, stdout: "PZZA_R\trepo-0\tcurrent\t\n", stderr: "Connection closed" }; },
  });
  assert.equal(attempts, 1);
  assert.equal(unavailable.devices[0].results.find(item => item.rel === "repo-0").status, "current");
  assert.equal(unavailable.devices[0].results.filter(item => item.status === "failed").length, 9);
});

test("unambiguous GitHub projects do not perform speculative identity lookups", async () => {
  let lookups = 0;
  const scan = { devices: [deviceMetadata("local", [repoMetadata("one", "https://github.com/owner/one.git"), repoMetadata("two", "https://github.com/pzzaworks/two.git")])] };
  await reconcileGithubOrigins(scan, async () => { lookups++; return null; });
  assert.equal(lookups, 0);
  assert.equal(groupProjects(scan).length, 2);
});

test("scans report fresh added and removed repositories and use full content hashes", async t => {
  const { projects, origin, plan } = await fixture(t, 1);
  const content = "LOCAL_SETTING=fixture\n";
  await writeFile(path.join(projects, plan[0].rel, ".env"), content);
  const body = { root: projects, devices: [{ id: "local", host: "" }] };
  const before = await scanProjects(body);
  assert.equal(before.devices[0].repos[0].envs[0].hash, createHash("sha256").update(content).digest("hex"));
  await rm(path.join(projects, plan[0].rel), { recursive: true });
  await run("git", ["clone", "--quiet", origin, path.join(projects, "new-repo")]);
  const after = await scanProjects(body);
  assert.deepEqual(after.devices[0].repos.map(repo => repo.rel), ["new-repo"]);
});

test("environment sync skips identical content regardless of timestamps and guards newer destination edits", async t => {
  const same = "a".repeat(64);
  const scan = { devices: [
    deviceMetadata("a", [repoMetadata("app", "https://example.invalid/app.git", [envMetadata(same, 10)])]),
    deviceMetadata("b", [repoMetadata("app", "https://example.invalid/app.git", [envMetadata(same, 100)])]),
  ] };
  assert.deepEqual(planEnvSync(scan, successfulResults(scan)), []);
  const { projects, plan } = await fixture(t, 1);
  const repo = path.join(projects, plan[0].rel);
  const destination = path.join(repo, ".env");
  await writeFile(destination, "LOCAL_SETTING=newer-edit\n");
  const source = "LOCAL_SETTING=planned-copy\n";
  const send = async (expected) => {
    const child = childProcess.spawn("sh", ["-c", envWriteScript(rootExpr(projects), plan[0].rel, ".env", expected)], { stdio: ["pipe", "ignore", "ignore"] });
    child.stdin.end(source);
    return new Promise((resolve, reject) => { child.on("error", reject); child.on("exit", resolve); });
  };
  assert.equal(await send(createHash("sha256").update("LOCAL_SETTING=old\n").digest("hex")), 1);
  assert.equal(await readFile(destination, "utf8"), "LOCAL_SETTING=newer-edit\n");
  assert.equal(await send(null), 1, "a newly created destination must not be overwritten");
  await writeFile(destination, source);
  assert.equal(await send(null), 0, "an identical destination needs no replacement");
  await assert.rejects(readdir(path.join(repo, ".git", "pzza-env-backups")), { code: "ENOENT" });
});

test("GitHub ownership checks share in-flight requests and cache verified identities across scans", async t => {
  let calls = 0;
  let changedOwner = false;
  const probe = t.mock.method(childProcess, "execFile", (command, args, _options, callback) => {
    if (command === "ssh") {
      const rows = ["old-owner", "pzzaworks"].map(owner => [owner, `https://github.com/${owner}/cached-fixture.git`, "main", "main", "1234567", 0, 0, "0 0", 0, 1, ""].join("\t"));
      queueMicrotask(() => callback(null, `PZZA_ROOT\t/home/test/projects\n${rows.join("\n")}\n`, ""));
      return;
    }
    calls++;
    assert.equal(command, "gh");
    assert.ok(args.at(-1).endsWith("/cached-fixture"));
    const replaced = changedOwner && args.at(-1).includes("old-owner/");
    setTimeout(() => callback(null, JSON.stringify({ id: replaced ? 123456 : 987654, full_name: replaced ? "old-owner/cached-fixture" : "pzzaworks/cached-fixture" }), ""), 5);
  });
  syncBuiltinESMExports();
  const makeScan = () => ({ devices: [deviceMetadata("local", [
    repoMetadata("one", "https://github.com/old-owner/cached-fixture.git"),
    repoMetadata("two", "https://github.com/pzzaworks/cached-fixture.git"),
  ])] });
  try {
    const scans = await Promise.all(Array.from({ length: 4 }, () => reconcileGithubOrigins(makeScan())));
    await reconcileGithubOrigins(makeScan());
    assert.equal(calls, 2, "one identity proof per distinct origin, including subsequent refreshes");
    assert.ok(scans.every(scan => groupProjects(scan).length === 1));
    changedOwner = true;
    const fresh = await scanProjects({ root: "~/Projects", devices: [{ id: "remote", host: "cached-origin-device" }] }, { freshOrigins: true });
    assert.equal(calls, 4, "mutation planning must bypass completed identity caches");
    assert.equal(groupProjects(fresh).length, 2, "a changed redirect must not share environment files with the previous repository");
  } finally {
    probe.mock.restore();
    syncBuiltinESMExports();
  }
});

test("env transfer refuses a source edited after its content was scanned", async t => {
  const { projects, plan } = await fixture(t, 2);
  const oldSource = "LOCAL_SETTING=old-source\n";
  const newSource = "LOCAL_SETTING=new-source\n";
  const destination = "LOCAL_SETTING=destination\n";
  await writeFile(path.join(projects, plan[0].rel, ".env"), newSource);
  await writeFile(path.join(projects, plan[1].rel, ".env"), destination);
  const hash = content => createHash("sha256").update(content).digest("hex");
  const result = await syncProjects({ root: projects }, {
    scan: async () => ({ root: projects, devices: [
      { id: "source", name: "Source", host: "", repos: [repoMetadata(plan[0].rel, "https://example.invalid/app.git", [envMetadata(hash(oldSource), 20)])] },
      { id: "destination", name: "Destination", host: "", repos: [repoMetadata(plan[1].rel, "https://example.invalid/app.git", [envMetadata(hash(destination), 10)])] },
    ] }),
    run: async (_host, script) => ({ ok: true, stderr: "", stdout: `PZZA_R\t${script.match(/\(pz_start_update '([^']+)'/)[1]}\tcurrent\t\n` }),
  });
  const transfer = result.devices.find(device => device.id === "destination").envs[0];
  assert.equal(transfer.status, "failed");
  assert.match(transfer.detail, /source changed since scan/);
  assert.equal(await readFile(path.join(projects, plan[1].rel, ".env"), "utf8"), destination);
});

test("sync leaves checkouts a terminal session is working in alone and reports why", async (t) => {
  const { projects, origin, plan } = await fixture(t, 3);
  const [agentRepo, dirtyRepo, idleRepo] = plan.map(step => path.join(projects, step.rel));
  await mkdir(path.join(agentRepo, "src"));
  await writeFile(path.join(agentRepo, "tracked.txt"), "agent edit in progress\n");
  await writeFile(path.join(dirtyRepo, "tracked.txt"), "edit next to an idle shell\n");
  await writeFile(path.join(origin, "remote.txt"), "advanced\n");
  await git(origin, "add", ".");
  await git(origin, "commit", "-m", "Advance origin");
  const remote = (await git(origin, "rev-parse", "HEAD")).stdout.trim();
  // An agent in a subfolder of one checkout, idle shells in the other two.
  const probe = `printf '%s\\t%s\\n' claude ${shQuote(path.join(agentRepo, "src"))} -zsh ${shQuote(dirtyRepo)} zsh ${shQuote(idleRepo)} bash ${shQuote(`${idleRepo}-other`)}`;
  const { stdout } = await run("sh", ["-c", syncScript(rootExpr(projects), plan, normalizeOptions(), { paneProbe: probe })]);
  const rows = new Map(results(stdout).map(([, rel, status, detail]) => [rel, { status, detail }]));
  assert.deepEqual(rows.get(plan[0].rel), { status: "skipped", detail: "a terminal session is running claude in this folder; left alone" });
  assert.deepEqual(rows.get(plan[1].rel), { status: "skipped", detail: "uncommitted changes with a terminal session open in this folder; left alone" });
  assert.equal(rows.get(plan[2].rel).status, "updated");
  assert.equal(await readFile(path.join(agentRepo, "tracked.txt"), "utf8"), "agent edit in progress\n");
  assert.equal(await readFile(path.join(dirtyRepo, "tracked.txt"), "utf8"), "edit next to an idle shell\n");
  for (const repo of [agentRepo, dirtyRepo]) assert.equal((await git(repo, "stash", "list")).stdout, "");
  assert.equal((await git(idleRepo, "rev-parse", "HEAD")).stdout.trim(), remote);
});

test("sync reads live panes from an isolated tmux server to find a working session", { timeout: 20_000 }, async (t) => {
  const { projects, plan } = await fixture(t, 2);
  const [busy, free] = plan.map(step => path.join(projects, step.rel));
  const socketRoot = await mkdtemp(path.join(os.tmpdir(), "pzza-sync-tmux-"));
  const socket = path.join(socketRoot, "s");
  t.after(async () => {
    await run("tmux", ["-S", socket, "kill-server"]).catch(() => {});
    await rm(socketRoot, { recursive: true, force: true });
  });
  await run("tmux", ["-f", "/dev/null", "-S", socket, "new-session", "-d", "-s", "work", "-c", busy, "sleep 60"], { env: { ...process.env, TMUX: "" } });
  const probe = `tmux -S ${shQuote(socket)} -u list-panes -a -F ${shQuote("#{pane_current_command}\t#{pane_current_path}")}`;
  // tmux answers before the pane has started its program, so wait for it.
  for (let attempt = 0; attempt < 100 && !(await run("sh", ["-c", probe])).stdout.startsWith("sleep\t"); attempt++) await new Promise(resolve => setTimeout(resolve, 20));
  const { stdout } = await run("sh", ["-c", syncScript(rootExpr(projects), plan, normalizeOptions(), { paneProbe: probe })]);
  const rows = new Map(results(stdout).map(([, rel, status, detail]) => [rel, { status, detail }]));
  assert.deepEqual(rows.get(plan[0].rel), { status: "skipped", detail: "a terminal session is running sleep in this folder; left alone" });
  assert.equal(rows.get(plan[1].rel).status, "current");
  assert.ok(free);
});

test("the pane probe reads the app's own server and the default one, and only the device's own server remotely", (t) => {
  const previous = process.env.PZZA_TMUX_SOCKET;
  t.after(() => {
    if (previous === undefined) delete process.env.PZZA_TMUX_SOCKET;
    else process.env.PZZA_TMUX_SOCKET = previous;
  });
  process.env.PZZA_TMUX_SOCKET = "/tmp/pzza-managed/socket";
  const local = paneProbe("");
  assert.match(local, /^tmux -N -S '\/tmp\/pzza-managed\/socket' -u list-panes -a -F /);
  assert.match(local, /; tmux -u list-panes -a -F /);
  assert.ok(!/new-session|start-server|kill/.test(local));
  assert.equal(paneProbe("devbox"), `tmux -u list-panes -a -F ${shQuote("#{pane_current_command}\t#{pane_current_path}")} 2>/dev/null`);
});

test("null and non-object sync requests are refused without running anything", async () => {
  for (const body of [null, [], "x", 1]) {
    assert.deepEqual(await syncProjects(body, { scan: async () => { throw new Error("must not scan"); } }), { error: "invalid request" });
    assert.deepEqual(await scanProjects(body), { error: "invalid request" });
  }
});

// A git that fails every ls-remote with the given output and passes every
// other command to the real git, first on PATH for the sync script.
async function fakeLsRemote(t, output) {
  const bin = await mkdtemp(path.join(os.tmpdir(), "pzza-fake-git-"));
  t.after(() => rm(bin, { recursive: true, force: true }));
  const real = (await run("sh", ["-c", "command -v git"])).stdout.trim();
  await writeFile(path.join(bin, "git"), `#!/bin/sh\nfor arg in "$@"; do if [ "$arg" = ls-remote ]; then printf '%s\\n' "$PZZA_FAKE_LS_REMOTE" >&2; exit 128; fi; done\nexec ${shQuote(real)} "$@"\n`, { mode: 0o755 });
  return { ...process.env, PATH: `${bin}:${process.env.PATH}`, PZZA_FAKE_LS_REMOTE: output };
}

test("clone failures tell a device without credentials apart from a missing repository", async (t) => {
  const { projects } = await fixture(t, 0);
  const https = "https://github.com/example-org/private.git";
  const cases = [
    [https, "fatal: could not read Username for 'https://github.com': terminal prompts disabled", ["failed", "GitHub sign-in needed on this device; nothing cloned", "sign-in"]],
    [https, "remote: Invalid username or token. Password authentication is not supported for Git operations.\nfatal: Authentication failed for 'https://github.com/example-org/private.git/'", ["failed", "GitHub sign-in needed on this device; nothing cloned", "sign-in"]],
    // ssh prints the reason above three closing lines a tail would keep instead.
    ["git@github.com:example-org/private.git", "git@github.com: Permission denied (publickey).\nfatal: Could not read from remote repository.\n\nPlease make sure you have the correct access rights\nand the repository exists.", ["failed", "GitHub SSH key needed on this device; nothing cloned", "ssh-key"]],
    ["https://git.example.com/team/private.git", "fatal: could not read Username for 'https://git.example.com': terminal prompts disabled", ["failed", "Git host sign-in needed on this device; nothing cloned", "sign-in"]],
    // With working credentials GitHub answers "not found" for a missing or inaccessible repository.
    [https, "remote: Repository not found.\nfatal: repository 'https://github.com/example-org/private.git/' not found", ["skipped", "origin not found: deleted, renamed or no access; nothing cloned"]],
    ["git@github.com:example-org/private.git", "ERROR: Repository not found.\nfatal: Could not read from remote repository.\n\nPlease make sure you have the correct access rights\nand the repository exists.", ["skipped", "origin not found: deleted, renamed or no access; nothing cloned"]],
    // A device that is offline says nothing about the repository.
    ["git@github.com:example-org/private.git", "ssh: Could not resolve hostname github.com: nodename nor servname provided, or not known\nfatal: Could not read from remote repository.\n\nPlease make sure you have the correct access rights\nand the repository exists.", ["skipped", "cannot reach origin (ssh: Could not resolve hostname github.com: nodename nor servname provided, or not known fatal: Could not read from remote repository.); nothing cloned"]],
    ["git@github.com:example-org/private.git", "Host key verification failed.\nfatal: Could not read from remote repository.\n\nPlease make sure you have the correct access rights\nand the repository exists.", ["skipped", "cannot reach origin (Host key verification failed. fatal: Could not read from remote repository.); nothing cloned"]],
  ];
  for (const [origin, output, expected] of cases) {
    const env = await fakeLsRemote(t, output);
    const { stdout } = await run("sh", ["-c", syncScript(rootExpr(projects), [{ rel: "private", action: "clone", origin }], normalizeOptions())], { env });
    assert.deepEqual(results(stdout), [["PZZA_R", "private", ...expected]], output);
  }
  await assert.rejects(readdir(path.join(projects, "private")), { code: "ENOENT" });
});

test("a failed Git step is explained by its reason, not by ssh's closing line", () => {
  const closing = "\nfatal: Could not read from remote repository.";
  const cases = [
    ["git@github.com: Permission denied (publickey).", /^no git access from this device/],
    ["ssh: Could not resolve hostname github.com: nodename nor servname provided", /^no network access/],
    ["ssh: connect to host github.com port 22: Operation timed out", /^no network access/],
    ["Host key verification failed.", /^this device does not know the remote's host key/],
    ["ERROR: Repository not found.", /^origin not found/],
  ];
  for (const [line, expected] of cases) assert.match(explainGit(line + closing), expected);
  assert.equal(explainGit("something else"), "something else");
});

test("an existing checkout without credentials for its origin fails as a sign-in and stays untouched", async (t) => {
  const { projects, plan } = await fixture(t, 1);
  const repo = path.join(projects, plan[0].rel);
  const origin = "https://github.com/example-org/private.git";
  await git(repo, "remote", "set-url", "origin", origin);
  await writeFile(path.join(repo, "tracked.txt"), "local edit\n");
  const env = await fakeLsRemote(t, "fatal: could not read Username for 'https://github.com': terminal prompts disabled");
  const { stdout } = await run("sh", ["-c", syncScript(rootExpr(projects), [{ ...plan[0], origin }], normalizeOptions())], { env });
  assert.deepEqual(results(stdout), [["PZZA_R", plan[0].rel, "failed", "GitHub sign-in needed on this device; left alone", "sign-in"]]);
  assert.equal(await readFile(path.join(repo, "tracked.txt"), "utf8"), "local edit\n");
  assert.equal((await git(repo, "stash", "list")).stdout, "");
});

test("sync results carry the sign-in cause and keep its detail", async () => {
  const scan = { root: "~/Projects", devices: [
    deviceMetadata("mac", [repoMetadata("team/private", "https://github.com/example-org/private.git")]),
    deviceMetadata("devbox", []),
  ] };
  const result = await syncProjects({ root: "~/Projects", devices: [{ id: "mac", host: "" }, { id: "devbox", host: "devbox" }] }, {
    scan: async () => structuredClone(scan),
    probe: () => "",
    run: async (host) => ({ ok: true, stderr: "", stdout: host === "devbox"
      ? "PZZA_R\tteam/private\tfailed\tGitHub sign-in needed on this device; nothing cloned\tsign-in\n"
      : "PZZA_R\tteam/private\tcurrent\tmain\tunknown-cause\n" }),
    copy: async () => null,
  });
  const devbox = result.devices.find((d) => d.id === "devbox");
  assert.deepEqual(devbox.results.map(({ status, detail, cause }) => ({ status, detail, cause })), [
    { status: "failed", detail: "GitHub sign-in needed on this device; nothing cloned", cause: "sign-in" },
  ]);
  assert.equal("cause" in result.devices.find((d) => d.id === "mac").results[0], false, "only known causes pass through");
});

test("the access probe line is parsed strictly and never hides the scan markers", () => {
  assert.deepEqual(parseAccess("PZZA_ACCESS\t1\tsigned-out\tapt\t0\t0\nPZZA_NOROOT\n"), {
    access: { git: true, gh: "signed-out", packageManager: "apt", passwordlessSudo: false, credentialHelper: false },
    stdout: "PZZA_NOROOT\n",
  });
  assert.deepEqual(parseAccess("PZZA_NOGIT\nPZZA_ACCESS\t0\tmissing\tdnf\t1\t0").access, { git: false, gh: "missing", packageManager: "dnf", passwordlessSudo: true, credentialHelper: false });
  for (const line of ["PZZA_ACCESS\t1\tunknown\tapt\t0\t0", "PZZA_ACCESS\t1\tready\tpacman\t0\t0", "PZZA_ACCESS\tyes\tready\tbrew\t0\t0", "PZZA_ACCESS\t1\tready\tbrew\t0"]) {
    assert.equal(parseAccess(line).access, null, line);
  }
});

test("scans report the device's git and GitHub CLI access, even without a projects folder", async (t) => {
  const { root, projects } = await fixture(t, 1);
  const bin = path.join(root, "bin");
  await mkdir(bin);
  await writeFile(path.join(bin, "gh"), `#!/bin/sh\ncase "$1 $2" in "auth status") exit "$PZZA_FAKE_GH_STATUS";; esac\nexit 2\n`, { mode: 0o755 });
  const saved = { PATH: process.env.PATH, PZZA_FAKE_GH_STATUS: process.env.PZZA_FAKE_GH_STATUS };
  t.after(() => { for (const [key, value] of Object.entries(saved)) if (value === undefined) delete process.env[key]; else process.env[key] = value; });
  process.env.PATH = `${bin}:${process.env.PATH}`;
  process.env.PZZA_FAKE_GH_STATUS = "0";
  const ready = await scanProjects({ root: projects, devices: [{ id: "local", host: "" }] });
  assert.equal(ready.devices[0].repos.length, 1);
  assert.equal(ready.devices[0].access.git, true);
  assert.equal(ready.devices[0].access.gh, "ready");
  assert.ok(["apt", "dnf", "brew", "none"].includes(ready.devices[0].access.packageManager));
  process.env.PZZA_FAKE_GH_STATUS = "1";
  const fresh = await scanProjects({ root: path.join(root, "missing"), devices: [{ id: "local", host: "" }] });
  assert.equal(fresh.devices[0].rootMissing, true);
  assert.equal(fresh.devices[0].error, null);
  assert.equal(fresh.devices[0].access.gh, "signed-out");
});
