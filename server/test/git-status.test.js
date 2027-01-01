import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, mkdir, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { remoteShell } from "../lib/remote-shell.js";
import { shQuote } from "../lib/shell.js";
import {
  GIT_STATUS_LIMITS, gitStatus, localGitStatus, parseRemoteGitStatus, parseShortstat, parseStatusHeaders,
  remoteGitStatusCommand, remoteGitStatusScript, validateGitStatusRequest,
} from "../lib/git-status.js";

const run = promisify(execFile);

test("git status requests accept only bounded absolute folder paths and safe hosts", () => {
  assert.deepEqual(validateGitStatusRequest({ paths: ["/a", "/a", "/b c"] }), { host: "", paths: ["/a", "/b c"] });
  assert.equal(validateGitStatusRequest({ host: "devbox", paths: ["/a"] }).host, "devbox");
  for (const body of [
    null, [], "x", {}, { paths: [] }, { paths: "/a" }, { paths: ["relative"] }, { paths: ["/a\nb"] }, { paths: ["/a\u0000"] },
    { paths: [42] }, { paths: ["/" + "a".repeat(GIT_STATUS_LIMITS.pathLength)] },
    { paths: Array.from({ length: GIT_STATUS_LIMITS.paths + 1 }, (_, index) => `/p${index}`) },
    { host: "-oProxyCommand=x", paths: ["/a"] }, { host: "a b", paths: ["/a"] }, { host: 7, paths: ["/a"] },
  ]) assert.throws(() => validateGitStatusRequest(body), undefined, JSON.stringify(body));
});

test("porcelain headers become branch, dirty and upstream counts", () => {
  assert.deepEqual(parseStatusHeaders(["# branch.oid abcdef1234", "# branch.head main", "# branch.upstream origin/main", "# branch.ab +2 -1"]),
    { branch: "main", detached: false, dirty: false, ahead: 2, behind: 1, edits: null });
  assert.deepEqual(parseStatusHeaders(["# branch.oid abcdef1234", "# branch.head (detached)", "1 .M N... 100644 100644 100644 a b file", "? new"]),
    { branch: "abcdef1", detached: true, dirty: true, ahead: null, behind: null, edits: { changed: 1, fresh: 1, more: false, added: null, removed: null } });
  assert.equal(parseStatusHeaders([]), null);
});

test("git's short summary becomes line counts", () => {
  assert.deepEqual(parseShortstat(" 3 files changed, 53 insertions(+), 6 deletions(-)\n"), { added: 53, removed: 6 });
  assert.deepEqual(parseShortstat(" 1 file changed, 1 insertion(+)"), { added: 1, removed: 0 });
  assert.deepEqual(parseShortstat(" 1 file changed, 1 deletion(-)"), { added: 0, removed: 1 });
  assert.equal(parseShortstat(""), null);
});

test("remote status runs one fixed script with every path single-quoted", () => {
  const hostile = "/tmp/x'; touch /tmp/pwned; '";
  const script = remoteGitStatusScript(["/a", hostile]);
  assert.ok(script.includes(`for d in '/a' ${shQuote(hostile)}; do`));
  const [cmd, args] = remoteGitStatusCommand("devbox", ["/a"]);
  assert.equal(cmd, "ssh");
  assert.deepEqual(args.slice(0, 6), ["-o", "BatchMode=yes", "-o", "ConnectTimeout=8", "-o", "StrictHostKeyChecking=yes"]);
  assert.ok(args.includes("ControlPath=~/.ssh/pzza-mux-%C"), "a poll opens no connection of its own");
  assert.deepEqual(args.slice(-2), ["devbox", remoteShell(remoteGitStatusScript(["/a"]))]);
  const output = `\u001e/a\n# branch.oid 1\n# branch.head dev\nedits 2 1 0\nlines  2 files changed, 9 insertions(+)\n\u001e${hostile}\n`;
  assert.deepEqual(parseRemoteGitStatus(output, ["/a", hostile, "/missing"]), {
    "/a": { branch: "dev", detached: false, dirty: true, ahead: null, behind: null, edits: { changed: 2, fresh: 1, more: false, added: 9, removed: 0 } }, [hostile]: null, "/missing": null,
  });
});

test("the remote script quotes hostile paths literally when a shell runs it", async (t) => {
  const root = await mkdtemp("/tmp/pzza-git-script-");
  t.after(() => rm(root, { recursive: true, force: true }));
  // A stand-in git prints the folder it was asked about as a branch name.
  await writeFile(path.join(root, "git"), "#!/bin/sh\nprintf '# branch.oid 1\\n# branch.head %s\\n' \"$(basename \"$2\")\"\n", { mode: 0o700 });
  const hostile = path.join(root, "x'; touch injected; '");
  const { stdout } = await run("sh", ["-c", remoteGitStatusScript([hostile])], { cwd: root, env: { ...process.env, PATH: `${root}:${process.env.PATH}` }, timeout: 5000 });
  assert.equal(parseRemoteGitStatus(stdout, [hostile])[hostile].branch, path.basename(hostile));
  await assert.rejects(stat(path.join(root, "injected")), { code: "ENOENT" });
});

test("a remote device is reached with one bounded ssh call", async () => {
  const calls = [];
  const execImpl = (cmd, args, options, callback) => { calls.push({ cmd, args, options }); callback(null, "\u001e/w\n# branch.oid 1\n# branch.head main\n"); };
  assert.deepEqual(await gitStatus({ host: "devbox", paths: ["/w"] }, { execImpl }), { "/w": { branch: "main", detached: false, dirty: false, ahead: null, behind: null, edits: null } });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].options.timeout, GIT_STATUS_LIMITS.remoteMs);
  assert.equal(calls[0].options.maxBuffer, GIT_STATUS_LIMITS.buffer);
  const failing = (_cmd, _args, _options, callback) => callback(new Error("unreachable"));
  await assert.rejects(gitStatus({ host: "devbox", paths: ["/w"] }, { execImpl: failing }), /Could not read Git status/);
});

test("local folders report a real branch and its changes, and a device's script the same", { timeout: 20000 }, async (t) => {
  const root = await mkdtemp("/tmp/pzza-git-local-");
  t.after(() => rm(root, { recursive: true, force: true }));
  const repo = path.join(root, "repo");
  await mkdir(repo);
  const git = (...args) => run("git", ["-C", repo, "-c", "user.name=Test", "-c", "user.email=test@example.test", ...args], { timeout: 5000 });
  await git("init", "-q", "-b", "feature/footer");
  await writeFile(path.join(repo, "a.txt"), "one\n");
  await git("add", "a.txt");
  await git("commit", "-qm", "init");
  // Both ways of reading a folder give one answer.
  const both = async (folder) => {
    const local = await localGitStatus(folder);
    const { stdout } = await run("sh", ["-c", remoteGitStatusScript([folder])], { timeout: 8000 });
    assert.deepEqual(parseRemoteGitStatus(stdout, [folder])[folder], local);
    return local;
  };
  const clean = { branch: "feature/footer", detached: false, dirty: false, ahead: null, behind: null, edits: null };
  assert.deepEqual(await both(repo), clean);
  await writeFile(path.join(repo, "b.txt"), "new\n");
  assert.deepEqual(await both(repo), { ...clean, dirty: true, edits: { changed: 0, fresh: 1, more: false, added: null, removed: null } });
  await writeFile(path.join(repo, "a.txt"), "two\nthree\n");
  await git("add", "b.txt");
  assert.deepEqual((await both(repo)).edits, { changed: 2, fresh: 0, more: false, added: 3, removed: 1 }, "staged and unstaged lines count once");
  await mkdir(path.join(repo, "many"));
  for (let index = 0; index < GIT_STATUS_LIMITS.diffFiles + 1; index += 1) await writeFile(path.join(repo, "many", `${index}`), "x\n");
  await git("add", "many");
  assert.deepEqual((await both(repo)).edits, { changed: GIT_STATUS_LIMITS.diffFiles + 3, fresh: 0, more: false, added: null, removed: null }, "a very wide change is not diffed on every poll");
  for (let index = 0; index < GIT_STATUS_LIMITS.entries; index += 1) await writeFile(path.join(repo, `n${index}`), "x\n");
  const wide = (await both(repo)).edits;
  assert.equal(wide.more, true);
  assert.equal(wide.changed + wide.fresh, GIT_STATUS_LIMITS.entries);
  const empty = path.join(root, "empty");
  await mkdir(empty);
  await run("git", ["-C", empty, "init", "-q", "-b", "main"]);
  await writeFile(path.join(empty, "a"), "x\n");
  await run("git", ["-C", empty, "add", "a"]);
  assert.deepEqual((await both(empty)).edits, { changed: 1, fresh: 0, more: false, added: null, removed: null }, "a repository without a commit has nothing to compare with");
  assert.equal(await localGitStatus(path.join(root)), null, "a plain folder is not a repo");
  assert.equal(await localGitStatus(path.join(root, "missing")), null);
  // git receives the path as its own argument, never through a shell.
  const seen = [];
  const spawnImpl = (cmd, args) => { seen.push([cmd, args]); throw new Error("stop"); };
  assert.equal(await localGitStatus("/x; rm -rf /", { spawnImpl }), null);
  assert.deepEqual(seen[0].slice(0, 1), ["git"]);
  assert.deepEqual(seen[0][1].slice(0, 2), ["-C", "/x; rm -rf /"]);
});
