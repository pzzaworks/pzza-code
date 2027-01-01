// Simulated devices for the session move and handoff tests: each device is a
// private HOME folder on this machine, and "ssh" to it runs the remote
// command with a local shell as that device.
import assert from "node:assert/strict";
import { remoteScript } from "./remote-script.js";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { lstat, mkdir, mkdtemp, readdir, readFile, readlink, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { SessionMoveError } from "../../lib/session-scripts.js";

export const run = promisify(execFile);
export const ID = "0123456789abcdef";
export const UUID = "7f3c2a10-4b5d-4e6f-8a9b-0c1d2e3f4a5b";

const quote = (value) => `'${String(value).replace(/'/g, "'\\''")}'`;
export const exists = (file) => lstat(file).then(() => true, () => false);

export async function tempRoot(t) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "pzza-move-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

// The environment a device's commands run with: its own HOME (so its own
// ~/.gitconfig and ~/.claude) and none of the caller's Git config overrides.
function deviceEnvironment(home, base = process.env) {
  const env = { ...base, HOME: home };
  for (const key of ["GIT_CONFIG_GLOBAL", "XDG_CONFIG_HOME", "XDG_STATE_HOME", "GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE"]) delete env[key];
  return env;
}

// One simulated device: a private HOME folder on this machine and a git
// helper that runs as that device.
export async function makeDevice(root, name) {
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
export function network(devices) {
  const homes = new Map(devices.map((device) => [device.name, device.home]));
  const calls = [];
  const panes = new Map();
  const resolve = (cmd, args) => {
    assert.equal(cmd, "ssh", "both devices are remote");
    const host = args.at(-2);
    assert.ok(homes.has(host), `unknown host ${host}`);
    calls.push({ host, command: remoteScript(args.at(-1)) });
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

export async function setup(t) {
  const root = await tempRoot(t);
  const alpha = await makeDevice(root, "alpha");
  const beta = await makeDevice(root, "beta");
  return { root, alpha, beta, net: network([alpha, beta]) };
}

// A bare origin both devices can reach, seeded with one commit on main.
export async function makeOrigin(root, device, files = { "README.md": "hello\n", "keep.txt": "keep\n", "gone.txt": "gone\n", ".gitignore": "*.log\n" }) {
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

export async function clone(device, origin, dir) {
  await mkdir(path.dirname(dir), { recursive: true });
  await run("git", ["clone", "-q", origin, dir], { env: device.env, timeout: 20000 });
  return dir;
}

// A repository without a remote, one commit on main.
export async function makeLocalRepo(device, dir, files = { "a.txt": "a\n", ".gitignore": "*.log\n" }) {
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
export async function files(dir) {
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
export async function checkoutState(device, dir) {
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
export const statusLines = async (device, dir) => (await run("git", ["-C", dir, "status", "--porcelain=v1", "--untracked-files=all"], { env: device.env, timeout: 20000 })).stdout
  .split("\n").filter(Boolean).sort();
export const pzzaRefs = (device, dir, prefix = "refs/pzzacode") => device.git(dir, "for-each-ref", "--format=%(refname)", prefix);

export async function writeConversation(config, slug, id) {
  const project = path.join(config, "projects", slug);
  await mkdir(path.join(project, id, "subagents"), { recursive: true });
  await writeFile(path.join(project, `${id}.jsonl`), `{"sessionId":"${id}"}\n`);
  await writeFile(path.join(project, id, "subagents", "agent-1.jsonl"), "{\"agent\":1}\n");
  await mkdir(path.join(config, "file-history", id), { recursive: true });
  await writeFile(path.join(config, "file-history", id, "x"), "history\n");
  await mkdir(path.join(config, "todos"), { recursive: true });
  await writeFile(path.join(config, "todos", `${id}-agent-${id}.json`), "[]\n");
}

export async function assertConversationAt(config, slug, id) {
  assert.equal(await readFile(path.join(config, "projects", slug, `${id}.jsonl`), "utf8"), `{"sessionId":"${id}"}\n`);
  assert.equal(await readFile(path.join(config, "projects", slug, id, "subagents", "agent-1.jsonl"), "utf8"), "{\"agent\":1}\n");
  assert.equal(await readFile(path.join(config, "file-history", id, "x"), "utf8"), "history\n");
  assert.equal(await readFile(path.join(config, "todos", `${id}-agent-${id}.json`), "utf8"), "[]\n");
  const leftovers = (await readdir(config)).filter((name) => name.startsWith(".pzza-move"));
  assert.deepEqual(leftovers, [], "the private unpack folder is removed");
}

export const rejectsMove = (promise, pattern) => assert.rejects(promise, (error) => {
  assert.ok(error instanceof SessionMoveError, `expected a SessionMoveError, got ${error}`);
  assert.match(error.message, pattern);
  return true;
});

