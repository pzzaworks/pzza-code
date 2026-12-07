import test from "node:test";
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { lstat, mkdir, mkdtemp, readdir, readFile, readlink, realpath, rm, symlink, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  SessionMoveError, busyProgram, claudeProjectSlug, moveSessionWork, validateMoveRequest,
} from "../lib/session-move.js";

const run = promisify(execFile);
const ID = "0123456789abcdef";
const UUID = "7f3c2a10-4b5d-4e6f-8a9b-0c1d2e3f4a5b";

const quote = (value) => `'${String(value).replace(/'/g, "'\\''")}'`;
const exists = (file) => lstat(file).then(() => true, () => false);

async function tempRoot(t) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "pzza-move-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

// The environment a device's commands run with: its own HOME (so its own
// ~/.gitconfig and ~/.claude) and none of the caller's Git config overrides.
function deviceEnvironment(home, base = process.env) {
  const env = { ...base, HOME: home };
  for (const key of ["GIT_CONFIG_GLOBAL", "XDG_CONFIG_HOME", "GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE"]) delete env[key];
  return env;
}

// One simulated device: a private HOME folder on this machine and a git
// helper that runs as that device.
async function makeDevice(root, name) {
  const home = path.join(root, name);
  await mkdir(home, { recursive: true });
  await writeFile(path.join(home, ".gitconfig"), "[user]\n\tname = Test\n\temail = test@example.test\n[commit]\n\tgpgsign = false\n[init]\n\tdefaultBranch = main\n");
  const env = deviceEnvironment(home);
  const git = async (dir, ...args) => (await run("git", ["-C", dir, ...args], { env, timeout: 20000, maxBuffer: 8 * 1024 * 1024 })).stdout.trim();
  const gitOk = (dir, ...args) => run("git", ["-C", dir, ...args], { env, timeout: 20000 }).then(() => true, () => false);
  return { name, home, env, git, gitOk };
}

// Stands in for ssh: the host is the argument before the remote command,
// which runs with a local shell as that device. `panes` per host feeds the
// busy check; every remote command is recorded.
function network(devices) {
  const homes = new Map(devices.map((device) => [device.name, device.home]));
  const calls = [];
  const panes = new Map();
  const resolve = (cmd, args) => {
    assert.equal(cmd, "ssh", "both devices are remote");
    const host = args.at(-2);
    assert.ok(homes.has(host), `unknown host ${host}`);
    calls.push({ host, command: args.at(-1) });
    return [host, args.at(-1)];
  };
  const exec = (cmd, args, options, callback) => {
    const [host, remote] = resolve(cmd, args);
    return execFile("/bin/sh", ["-c", remote], { ...options, env: deviceEnvironment(homes.get(host), options.env) }, callback);
  };
  const spawnImpl = (cmd, args, options) => {
    const [host, remote] = resolve(cmd, args);
    return spawn("/bin/sh", ["-c", remote], { ...options, env: deviceEnvironment(homes.get(host), options.env) });
  };
  const probe = (host) => (panes.has(host) ? `printf '%s\\n' ${quote(panes.get(host))}` : "true");
  return { calls, panes, options: { exec, spawnImpl, probe, id: ID } };
}

async function setup(t) {
  const root = await tempRoot(t);
  const alpha = await makeDevice(root, "alpha");
  const beta = await makeDevice(root, "beta");
  return { root, alpha, beta, net: network([alpha, beta]) };
}

// A bare origin both devices can reach, seeded with one commit on main.
async function makeOrigin(root, device, files = { "README.md": "hello\n", "keep.txt": "keep\n", "gone.txt": "gone\n", ".gitignore": "*.log\n" }) {
  const origin = path.join(root, "origin.git");
  await run("git", ["init", "-q", "--bare", "-b", "main", origin], { env: device.env });
  const seed = path.join(root, "seed");
  await mkdir(seed, { recursive: true });
  await device.git(seed, "init", "-q", "-b", "main");
  for (const [file, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(seed, file)), { recursive: true });
    await writeFile(path.join(seed, file), content);
  }
  await device.git(seed, "add", "-A");
  await device.git(seed, "commit", "-qm", "init");
  await device.git(seed, "remote", "add", "origin", origin);
  await device.git(seed, "push", "-q", "origin", "main");
  return { origin, seed };
}

async function clone(device, origin, dir) {
  await mkdir(path.dirname(dir), { recursive: true });
  await run("git", ["clone", "-q", origin, dir], { env: device.env, timeout: 20000 });
  return dir;
}

// A repository without a remote, one commit on main.
async function makeLocalRepo(device, dir, files = { "a.txt": "a\n", ".gitignore": "*.log\n" }) {
  await mkdir(dir, { recursive: true });
  await device.git(dir, "init", "-q", "-b", "main");
  for (const [file, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(dir, file)), { recursive: true });
    await writeFile(path.join(dir, file), content);
  }
  await device.git(dir, "add", "-A");
  await device.git(dir, "commit", "-qm", "init");
  return dir;
}

// Every file under a folder (not .git) with its content.
async function files(dir) {
  const out = {};
  const walk = async (folder, prefix) => {
    for (const entry of await readdir(folder, { withFileTypes: true })) {
      if (!prefix && entry.name === ".git") continue;
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const full = path.join(folder, entry.name);
      if (entry.isDirectory()) await walk(full, rel);
      else if (entry.isSymbolicLink()) out[rel] = `-> ${await readlink(full)}`;
      else out[rel] = await readFile(full, "utf8");
    }
  };
  await walk(dir, "");
  return out;
}

// Everything the source checkout must keep: index, status, branch, HEAD,
// branches and the files themselves.
async function checkoutState(device, dir) {
  return {
    index: await device.git(dir, "ls-files", "-s"),
    status: await device.git(dir, "status", "--porcelain=v1", "--untracked-files=all", "--ignored"),
    branch: await device.git(dir, "symbolic-ref", "-q", "HEAD").catch(() => "(detached)"),
    head: await device.git(dir, "rev-parse", "HEAD"),
    refs: await device.git(dir, "for-each-ref", "--format=%(refname) %(objectname)", "refs/heads", "refs/tags", "refs/remotes"),
    files: await files(dir),
  };
}

// Untrimmed: the first column (staged) is a space for unstaged changes.
const statusLines = async (device, dir) => (await run("git", ["-C", dir, "status", "--porcelain=v1", "--untracked-files=all"], { env: device.env, timeout: 20000 })).stdout
  .split("\n").filter(Boolean).sort();
const pzzaRefs = (device, dir, prefix = "refs/pzzacode") => device.git(dir, "for-each-ref", "--format=%(refname)", prefix);

async function writeConversation(config, slug, id) {
  const project = path.join(config, "projects", slug);
  await mkdir(path.join(project, id, "subagents"), { recursive: true });
  await writeFile(path.join(project, `${id}.jsonl`), `{"sessionId":"${id}"}\n`);
  await writeFile(path.join(project, id, "subagents", "agent-1.jsonl"), "{\"agent\":1}\n");
  await mkdir(path.join(config, "file-history", id), { recursive: true });
  await writeFile(path.join(config, "file-history", id, "x"), "history\n");
  await mkdir(path.join(config, "todos"), { recursive: true });
  await writeFile(path.join(config, "todos", `${id}-agent-${id}.json`), "[]\n");
}

async function assertConversationAt(config, slug, id) {
  assert.equal(await readFile(path.join(config, "projects", slug, `${id}.jsonl`), "utf8"), `{"sessionId":"${id}"}\n`);
  assert.equal(await readFile(path.join(config, "projects", slug, id, "subagents", "agent-1.jsonl"), "utf8"), "{\"agent\":1}\n");
  assert.equal(await readFile(path.join(config, "file-history", id, "x"), "utf8"), "history\n");
  assert.equal(await readFile(path.join(config, "todos", `${id}-agent-${id}.json`), "utf8"), "[]\n");
  const leftovers = (await readdir(config)).filter((name) => name.startsWith(".pzza-move"));
  assert.deepEqual(leftovers, [], "the private unpack folder is removed");
}

const rejectsMove = (promise, pattern) => assert.rejects(promise, (error) => {
  assert.ok(error instanceof SessionMoveError, `expected a SessionMoveError, got ${error}`);
  assert.match(error.message, pattern);
  return true;
});

// ------------------------------------------------------------------ request

test("validateMoveRequest checks every field", () => {
  const ok = { from: "alpha", to: "beta", folder: "/home/dev/app/" };
  assert.deepEqual(validateMoveRequest(ok), { from: "alpha", to: "beta", folder: "/home/dev/app", conversation: null, account: null });
  assert.deepEqual(validateMoveRequest({ ...ok, conversation: UUID.toUpperCase(), account: "/home/dev/.claude-work" }),
    { from: "alpha", to: "beta", folder: "/home/dev/app", conversation: UUID, account: "/home/dev/.claude-work" });
  assert.equal(validateMoveRequest({ ...ok, from: "" }).from, "", "this device is the empty host");
  const bad = [
    [null, /Invalid move request/],
    [[], /Invalid move request/],
    [{ ...ok, folder: "home/dev/app" }, /absolute session folder/],
    [{ ...ok, folder: "" }, /absolute session folder/],
    [{ ...ok, folder: 42 }, /absolute session folder/],
    [{ ...ok, folder: "/home/dev/../root" }, /absolute session folder/],
    [{ ...ok, folder: "/home/dev/a\nb" }, /absolute session folder/],
    [{ ...ok, folder: "/home/dev/a\u007fb" }, /absolute session folder/],
    [{ ...ok, folder: `/${"a".repeat(4100)}` }, /absolute session folder/],
    [{ ...ok, to: "alpha" }, /another device/],
    [{ ...ok, from: "", to: "" }, /another device/],
    [{ ...ok, from: undefined, to: undefined }, /another device/],
    [{ ...ok, conversation: "not-a-uuid" }, /conversation id/],
    [{ ...ok, conversation: `${UUID}x` }, /conversation id/],
    [{ ...ok, conversation: 7 }, /conversation id/],
    [{ ...ok, account: "/home/dev/.claude-work" }, /only goes with a conversation/],
    [{ ...ok, conversation: UUID, account: "/home/dev/.codex" }, /account folder/],
    [{ ...ok, conversation: UUID, account: ".claude-work" }, /account folder/],
    [{ ...ok, conversation: UUID, account: "/home/../.claude" }, /account folder/],
    [{ ...ok, extra: 1 }, /Unknown field extra/],
    [{ ...ok, from: "-oProxyCommand=touch /tmp/x" }, /Invalid source device/],
    [{ ...ok, to: "beta host" }, /Invalid target device/],
    [{ ...ok, to: 5 }, /Invalid target device/],
  ];
  for (const [body, pattern] of bad) {
    assert.throws(() => validateMoveRequest(body), (error) => error instanceof SessionMoveError && error.status === 400 && pattern.test(error.message), JSON.stringify(body));
  }
});

test("busyProgram ignores shells and other folders, and names the program", () => {
  const panes = ["-zsh\t/home/dev/app", "node\t/home/dev/app-other", "bash\t/home/dev/app/src", "vim\t/home/dev"].join("\n");
  assert.equal(busyProgram(panes, "/home/dev/app"), null);
  assert.equal(busyProgram(`${panes}\nnode\t/home/dev/app/web`, "/home/dev/app"), "node");
  assert.equal(busyProgram("claude;rm\t/home/dev/app", "/home/dev/app"), "clauderm");
  assert.equal(busyProgram("\t/home/dev/app", "/home/dev/app"), "a program");
  assert.equal(claudeProjectSlug("/Users/dev/my.app_1"), "-Users-dev-my-app-1");
});

// ------------------------------------------------------------------ moves

test("a branch with unpushed commits and uncommitted files moves to a device without the checkout", { timeout: 45000 }, async (t) => {
  const { root, alpha, beta, net } = await setup(t);
  const { origin } = await makeOrigin(root, alpha);
  const src = await clone(alpha, origin, path.join(alpha.home, "work", "app"));
  await alpha.git(src, "checkout", "-q", "-b", "feature");
  await writeFile(path.join(src, "feature.txt"), "unpushed\n");
  await alpha.git(src, "add", "feature.txt");
  await alpha.git(src, "commit", "-qm", "local only");
  await writeFile(path.join(src, "keep.txt"), "keep\nstaged edit\n");
  await alpha.git(src, "add", "keep.txt");
  await writeFile(path.join(src, "keep.txt"), "keep\nstaged edit\nunstaged edit\n");
  await unlink(path.join(src, "gone.txt"));
  await mkdir(path.join(src, "notes"));
  await writeFile(path.join(src, "notes", "new.txt"), "untracked\n");
  await writeFile(path.join(src, "debug.log"), "ignored, stays here\n");
  const before = await checkoutState(alpha, src);
  const head = await alpha.git(src, "rev-parse", "HEAD");

  const result = await moveSessionWork({ from: "alpha", to: "beta", folder: src }, net.options);

  const dest = path.join(beta.home, "work", "app");
  assert.deepEqual(result, {
    folder: dest, top: dest, branch: "feature", head, changes: 3, skipped: 0, cloned: true, backup: null, replaced: null, conversation: null,
  });
  assert.equal(await beta.git(dest, "symbolic-ref", "--short", "HEAD"), "feature");
  assert.equal(await beta.git(dest, "rev-parse", "HEAD"), head);
  assert.equal(await beta.git(dest, "remote", "get-url", "origin"), origin);
  const expected = { ...before.files };
  delete expected["debug.log"];
  assert.deepEqual(await files(dest), expected, "the working tree is the source's, without ignored files");
  assert.equal(await beta.gitOk(dest, "diff", "--cached", "--quiet"), true, "the index follows HEAD");
  assert.deepEqual(await statusLines(beta, dest), [" D gone.txt", " M keep.txt", "?? notes/new.txt"]);
  assert.equal(await pzzaRefs(beta, dest), "", "no move refs are left on the target");
  assert.deepEqual(await checkoutState(alpha, src), before, "the source checkout is untouched");
  assert.equal(await pzzaRefs(alpha, src), "", "the move ref is removed on the source");
  assert.ok(!net.calls.some((call) => call.command.includes("'full'")), "the thin bundle was enough");
});

test("a session in a subfolder of a detached checkout without origin lands in the same subfolder", { timeout: 30000 }, async (t) => {
  const { alpha, beta, net } = await setup(t);
  const repo = await makeLocalRepo(alpha, path.join(alpha.home, "code", "mono"), { "packages/web/index.js": "v1\n", "README.md": "mono\n" });
  await writeFile(path.join(repo, "README.md"), "mono\nsecond\n");
  await alpha.git(repo, "commit", "-qam", "second");
  await alpha.git(repo, "checkout", "-q", "--detach");
  await writeFile(path.join(repo, "packages", "web", "index.js"), "v2\n");
  const head = await alpha.git(repo, "rev-parse", "HEAD");

  const result = await moveSessionWork({ from: "alpha", to: "beta", folder: path.join(repo, "packages", "web") }, net.options);

  const top = path.join(beta.home, "code", "mono");
  assert.equal(result.folder, path.join(top, "packages", "web"));
  assert.equal(result.top, top);
  assert.equal(result.branch, null);
  assert.equal(result.head, head);
  assert.equal(result.changes, 1);
  assert.equal(result.cloned, true);
  assert.equal(await beta.gitOk(top, "symbolic-ref", "-q", "HEAD"), false, "HEAD stays detached");
  assert.equal(await beta.git(top, "rev-parse", "HEAD"), head);
  assert.equal(await beta.gitOk(top, "remote", "get-url", "origin"), false, "no origin is invented");
  assert.deepEqual(await files(top), await files(repo));
  assert.deepEqual(await statusLines(beta, top), [" M packages/web/index.js"]);
});

test("an existing checkout's own work is saved as a backup and a diverged branch is kept aside", { timeout: 45000 }, async (t) => {
  const { root, alpha, beta, net } = await setup(t);
  const { origin } = await makeOrigin(root, alpha);
  const src = await clone(alpha, origin, path.join(alpha.home, "work", "app"));
  await alpha.git(src, "checkout", "-q", "-b", "feature");
  await writeFile(path.join(src, "feature.txt"), "alpha\n");
  await alpha.git(src, "add", "feature.txt");
  await alpha.git(src, "commit", "-qm", "alpha work");
  await writeFile(path.join(src, "README.md"), "hello from alpha\n");
  const head = await alpha.git(src, "rev-parse", "HEAD");

  const dest = await clone(beta, origin, path.join(beta.home, "work", "app"));
  await beta.git(dest, "checkout", "-q", "-b", "feature");
  await writeFile(path.join(dest, "beta.txt"), "beta commit\n");
  await beta.git(dest, "add", "beta.txt");
  await beta.git(dest, "commit", "-qm", "beta work");
  const betaFeature = await beta.git(dest, "rev-parse", "HEAD");
  await writeFile(path.join(dest, "keep.txt"), "beta's edit\n");
  await writeFile(path.join(dest, "beta-notes.txt"), "beta untracked\n");

  const result = await moveSessionWork({ from: "alpha", to: "beta", folder: src }, net.options);

  assert.equal(result.cloned, false);
  assert.equal(typeof result.backup, "number");
  assert.ok(result.backup > 0);
  assert.equal(result.replaced, betaFeature);
  assert.equal(await beta.git(dest, "rev-parse", `refs/pzzacode/move-replaced/${ID}`), betaFeature);
  const checkpoints = (await pzzaRefs(beta, dest, "refs/pzzacode/checkpoints/")).split("\n").filter(Boolean);
  assert.equal(checkpoints.length, 1);
  assert.match(checkpoints[0], new RegExp(`/0*${result.backup}$`));
  assert.equal(await beta.git(dest, "show", `${checkpoints[0]}:beta-notes.txt`), "beta untracked");
  assert.equal(await beta.git(dest, "show", `${checkpoints[0]}:keep.txt`), "beta's edit");
  assert.equal(await beta.git(dest, "rev-parse", `${checkpoints[0]}^`), betaFeature, "the backup sits on the old HEAD");

  assert.equal(await beta.git(dest, "symbolic-ref", "--short", "HEAD"), "feature");
  assert.equal(await beta.git(dest, "rev-parse", "HEAD"), head);
  assert.deepEqual(await files(dest), await files(src), "the target's files are replaced by the source's");
  assert.deepEqual(await statusLines(beta, dest), [" M README.md"]);
  assert.equal(await pzzaRefs(beta, dest, "refs/pzzacode/move/"), "");
  assert.equal(await pzzaRefs(beta, dest, "refs/pzzacode/move-in/"), "");
  assert.equal(await pzzaRefs(alpha, src), "");
});

test("the whole history is sent when origin no longer has the commits the thin bundle builds on", { timeout: 45000 }, async (t) => {
  const { root, alpha, beta, net } = await setup(t);
  const { origin, seed } = await makeOrigin(root, alpha);
  const src = await clone(alpha, origin, path.join(alpha.home, "work", "app"));
  await alpha.git(src, "checkout", "-q", "-b", "feature");
  await writeFile(path.join(src, "feature.txt"), "on the old history\n");
  await alpha.git(src, "add", "feature.txt");
  await alpha.git(src, "commit", "-qm", "feature");
  await writeFile(path.join(src, "wip.txt"), "uncommitted\n");
  const head = await alpha.git(src, "rev-parse", "HEAD");
  // origin's main is rewritten; alpha's origin/main still names the old commit.
  await alpha.git(seed, "checkout", "-q", "--orphan", "rewritten");
  await writeFile(path.join(seed, "README.md"), "rewritten\n");
  await alpha.git(seed, "add", "-A");
  await alpha.git(seed, "commit", "-qm", "rewritten");
  await alpha.git(seed, "push", "-q", "-f", "origin", "rewritten:main");
  // A local clone copies the whole object store: drop the old commits for real.
  await alpha.git(origin, "gc", "-q", "--prune=now");
  assert.equal(await alpha.gitOk(origin, "cat-file", "-e", `${await alpha.git(src, "rev-parse", "origin/main")}^{commit}`), false);

  const result = await moveSessionWork({ from: "alpha", to: "beta", folder: src }, net.options);

  const dest = path.join(beta.home, "work", "app");
  assert.ok(net.calls.some((call) => call.host === "alpha" && call.command.includes("'thin'")));
  assert.ok(net.calls.some((call) => call.host === "alpha" && call.command.includes("'full'")), "the full bundle was sent after the thin one");
  assert.equal(result.cloned, true, "the checkout cloned by the thin attempt counts as cloned");
  assert.equal(result.backup, null, "a checkout this move cloned gets no backup");
  assert.equal(await pzzaRefs(beta, dest), "");
  assert.equal(await beta.git(dest, "rev-parse", "HEAD"), head);
  assert.equal(await beta.git(dest, "symbolic-ref", "--short", "HEAD"), "feature");
  assert.deepEqual(await files(dest), await files(src));
  assert.deepEqual(await statusLines(beta, dest), ["?? wip.txt"]);
  assert.equal(await pzzaRefs(alpha, src), "");
});

// ------------------------------------------------------------------ refusals

test("a program running in the target folder stops the move before anything is written", { timeout: 30000 }, async (t) => {
  const { alpha, beta, net } = await setup(t);
  const repo = await makeLocalRepo(alpha, path.join(alpha.home, "app"));
  await writeFile(path.join(repo, "a.txt"), "changed\n");
  const before = await checkoutState(alpha, repo);
  const targetTop = path.join(beta.home, "app");
  net.panes.set("beta", `-zsh\t${targetTop}\nnode\t${targetTop}/server`);

  await rejectsMove(moveSessionWork({ from: "alpha", to: "beta", folder: repo }, net.options), new RegExp(`running node in ${targetTop.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));

  assert.equal(await exists(targetTop), false);
  assert.deepEqual(await checkoutState(alpha, repo), before);
  assert.equal(await pzzaRefs(alpha, repo), "", "the move ref is removed after a refusal");
});

test("a target checkout with another origin is refused and left as it was", { timeout: 30000 }, async (t) => {
  const { root, alpha, beta, net } = await setup(t);
  const { origin } = await makeOrigin(root, alpha);
  const src = await clone(alpha, origin, path.join(alpha.home, "work", "app"));
  await writeFile(path.join(src, "keep.txt"), "alpha edit\n");
  const dest = await clone(beta, origin, path.join(beta.home, "work", "app"));
  await beta.git(dest, "remote", "set-url", "origin", path.join(root, "elsewhere.git"));
  await writeFile(path.join(dest, "beta.txt"), "beta's own\n");
  const before = await checkoutState(beta, dest);
  const config = await beta.git(dest, "config", "--list", "--local");

  // The receiver refuses before reading the bundle; its reason must win over
  // the stopped sender's exit.
  await rejectsMove(moveSessionWork({ from: "alpha", to: "beta", folder: src }, net.options), /different origin/);

  assert.deepEqual(await checkoutState(beta, dest), before);
  assert.equal(await beta.git(dest, "config", "--list", "--local"), config);
  assert.equal(await pzzaRefs(beta, dest), "");
  assert.equal(await pzzaRefs(alpha, src), "");
});

test("the source must be a Git checkout with a commit and no merge in progress", { timeout: 30000 }, async (t) => {
  const { alpha, beta, net } = await setup(t);
  const plain = path.join(alpha.home, "plain");
  await mkdir(plain);
  await writeFile(path.join(plain, "file.txt"), "x\n");
  await rejectsMove(moveSessionWork({ from: "alpha", to: "beta", folder: plain }, net.options), /not inside a Git repository/);

  const fresh = path.join(alpha.home, "fresh");
  await mkdir(fresh);
  await alpha.git(fresh, "init", "-q");
  await writeFile(path.join(fresh, "file.txt"), "x\n");
  await rejectsMove(moveSessionWork({ from: "alpha", to: "beta", folder: fresh }, net.options), /no commits yet/);

  const merging = await makeLocalRepo(alpha, path.join(alpha.home, "merging"));
  await alpha.git(merging, "checkout", "-q", "-b", "other");
  await writeFile(path.join(merging, "a.txt"), "other\n");
  await alpha.git(merging, "commit", "-qam", "other");
  await alpha.git(merging, "checkout", "-q", "main");
  await writeFile(path.join(merging, "a.txt"), "main\n");
  await alpha.git(merging, "commit", "-qam", "main");
  assert.equal(await alpha.gitOk(merging, "merge", "-q", "other"), false, "the merge conflicts");
  await rejectsMove(moveSessionWork({ from: "alpha", to: "beta", folder: merging }, net.options), /middle of a merge/);
  assert.equal(await pzzaRefs(alpha, merging), "");

  assert.deepEqual((await readdir(beta.home)).sort(), [".gitconfig"], "nothing reached the target");
  assert.ok(!net.calls.some((call) => call.host === "beta"), "the target was never contacted");
});

// ------------------------------------------------------------------ Claude Code

test("the Claude Code conversation moves into the target's ~/.claude under the target folder's name", { timeout: 30000 }, async (t) => {
  const { alpha, beta, net } = await setup(t);
  const repo = await makeLocalRepo(alpha, path.join(alpha.home, "app"));
  await writeConversation(path.join(alpha.home, ".claude"), claudeProjectSlug(repo), UUID);

  const result = await moveSessionWork({ from: "alpha", to: "beta", folder: repo, conversation: UUID.toUpperCase() }, net.options);

  assert.deepEqual(result.conversation, { id: UUID, account: null, accountMissing: false });
  await assertConversationAt(path.join(beta.home, ".claude"), claudeProjectSlug(result.folder), UUID);
  assert.equal(await readFile(path.join(result.folder, "a.txt"), "utf8"), "a\n");
  assert.ok(await exists(path.join(alpha.home, ".claude", "projects", claudeProjectSlug(repo), `${UUID}.jsonl`)), "the source keeps its copy");
});

test("an account folder the target lacks falls back to its ~/.claude; one it has receives the conversation", { timeout: 45000 }, async (t) => {
  const { alpha, beta, net } = await setup(t);
  const account = path.join(alpha.home, ".claude-work");
  const repo = await makeLocalRepo(alpha, path.join(alpha.home, "app"));
  await writeConversation(account, claudeProjectSlug(repo), UUID);

  const missing = await moveSessionWork({ from: "alpha", to: "beta", folder: repo, conversation: UUID, account }, net.options);
  assert.deepEqual(missing.conversation, { id: UUID, account: null, accountMissing: true });
  await assertConversationAt(path.join(beta.home, ".claude"), claudeProjectSlug(missing.folder), UUID);
  assert.equal(await exists(path.join(beta.home, ".claude-work")), false, "no account folder is created on the target");

  await mkdir(path.join(beta.home, ".claude-work"));
  const present = await moveSessionWork({ from: "alpha", to: "beta", folder: repo, conversation: UUID, account }, net.options);
  assert.deepEqual(present.conversation, { id: UUID, account: path.join(beta.home, ".claude-work"), accountMissing: false });
  await assertConversationAt(path.join(beta.home, ".claude-work"), claudeProjectSlug(present.folder), UUID);
  assert.equal(present.cloned, false, "the second move reuses the checkout");
});

test("a conversation that is not on the source is refused before the target is touched", { timeout: 30000 }, async (t) => {
  const { alpha, beta, net } = await setup(t);
  const repo = await makeLocalRepo(alpha, path.join(alpha.home, "app"));
  await writeConversation(path.join(alpha.home, ".claude"), claudeProjectSlug(repo), UUID);
  const other = "11111111-2222-4333-8444-555555555555";

  await rejectsMove(moveSessionWork({ from: "alpha", to: "beta", folder: repo, conversation: other }, net.options), /conversation was not found/);
  await rejectsMove(moveSessionWork({ from: "alpha", to: "beta", folder: repo, conversation: UUID, account: path.join(alpha.home, ".claude-work") }, net.options), /conversation was not found/);

  assert.ok(!net.calls.some((call) => call.host === "beta"), "the target was never contacted");
  assert.deepEqual((await readdir(beta.home)).sort(), [".gitconfig"]);
  assert.equal(await pzzaRefs(alpha, repo), "");
});

test("a link inside the conversation folder is refused and the target checkout stays as it was", { timeout: 30000 }, async (t) => {
  const { root, alpha, beta, net } = await setup(t);
  const repo = await makeLocalRepo(alpha, path.join(alpha.home, "app"));
  const config = path.join(alpha.home, ".claude");
  await writeConversation(config, claudeProjectSlug(repo), UUID);
  await writeFile(path.join(root, "secret.txt"), "outside\n");
  await symlink(path.join(root, "secret.txt"), path.join(config, "projects", claudeProjectSlug(repo), UUID, "subagents", "link.jsonl"));
  const dest = await makeLocalRepo(beta, path.join(beta.home, "app"), { "a.txt": "beta\n" });
  await writeFile(path.join(dest, "a.txt"), "beta's edit\n");
  const before = await checkoutState(beta, dest);

  await rejectsMove(moveSessionWork({ from: "alpha", to: "beta", folder: repo, conversation: UUID }, net.options), /links or special files/);

  assert.deepEqual(await checkoutState(beta, dest), before);
  assert.equal(await pzzaRefs(beta, dest), "");
  const betaConfig = path.join(beta.home, ".claude");
  const leftovers = (await exists(betaConfig)) ? await readdir(betaConfig) : [];
  assert.ok(!leftovers.some((name) => name.startsWith(".pzza-move")), "the private unpack folder is removed");
  assert.equal(await exists(path.join(betaConfig, "projects", claudeProjectSlug(dest), `${UUID}.jsonl`)), false, "nothing was copied");
  assert.equal(await pzzaRefs(alpha, repo), "");
});

test("a checkout cloned for a move that then fails is removed, and an existing one never is", { timeout: 45000 }, async (t) => {
  const { root, alpha, beta, net } = await setup(t);
  const { origin } = await makeOrigin(root, alpha);
  const src = await clone(alpha, origin, path.join(alpha.home, "work", "app"));
  await writeFile(path.join(src, "keep.txt"), "keep\nedited\n");
  // The apply step fails on the target after the clone (a merge appeared, exit 48).
  const failingApply = {
    ...net.options,
    exec: (cmd, args, options, callback) => (String(args.at(-1)).includes("Before a session moved here")
      ? execFile("/bin/sh", ["-c", "exit 48"], options, callback)
      : net.options.exec(cmd, args, options, callback)),
  };
  const dest = path.join(beta.home, "work", "app");
  await rejectsMove(moveSessionWork({ from: "alpha", to: "beta", folder: src }, failingApply), /middle of a merge/);
  assert.equal(await exists(dest), false, "the empty clone is gone");
  assert.equal(await pzzaRefs(alpha, src), "", "the move ref is removed on the source");

  // A checkout that was already there keeps everything, however the move ends.
  await clone(beta, origin, dest);
  await writeFile(path.join(dest, "mine.txt"), "beta's own\n");
  const before = await checkoutState(beta, dest);
  await rejectsMove(moveSessionWork({ from: "alpha", to: "beta", folder: src }, failingApply), /middle of a merge/);
  assert.deepEqual(await checkoutState(beta, dest), before);
});
