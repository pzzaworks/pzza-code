import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, readdir, readFile, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { SessionMoveError, busyProgram, moveSessionWork, validateMoveRequest } from "../lib/session-move.js";
import { claudeProjectSlug } from "../lib/session-carry.js";
import {
  ID, checkoutState, clone, exists, files, makeLocalRepo, makeOrigin, pzzaRefs, rejectsMove, setup, statusLines,
} from "./fixtures/devices.js";

// ------------------------------------------------------------------ request

test("validateMoveRequest checks every field", () => {
  const ok = { from: "alpha", to: "beta", folder: "/home/dev/app/" };
  assert.deepEqual(validateMoveRequest(ok), { from: "alpha", to: "beta", folder: "/home/dev/app" });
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
    [{ ...ok, conversation: "7f3c2a10-4b5d-4e6f-8a9b-0c1d2e3f4a5b" }, /Unknown field conversation/],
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
    folder: dest, top: dest, branch: "feature", head, changes: 3, skipped: 0, cloned: true, backup: null, replaced: null,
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
  const modes = async (folder) => Promise.all([folder, path.join(folder, "keep.txt")].map(async (file) => (await stat(file)).mode & 0o777));
  assert.deepEqual(await modes(dest), await modes(src), "the folder and its files open to whoever a clone opens them to");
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
