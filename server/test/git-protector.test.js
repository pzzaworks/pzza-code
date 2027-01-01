import test from "node:test";
import { writeIsolatedSh } from "./fixtures/remote-script.js";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { access, copyFile, link, mkdtemp, writeFile, readFile, mkdir, rm, symlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { gitProtectionWorker, repairGitProtectionInstalls, runGitProtection } from "../lib/git-protector.js";
import { toolResult } from "../../mcp/lib/results.js";

const execute = promisify(execFile);
const git = async (cwd, ...args) => (await execute("git", args, { cwd, timeout: 15000 })).stdout.trim();

async function repository(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "pzza-git-protection-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await git(root, "init", "-q", "-b", "main");
  await git(root, "config", "user.name", "Protection Test");
  await git(root, "config", "user.email", "test@example.invalid");
  await writeFile(path.join(root, "readme.txt"), "A safe repository.\n");
  await git(root, "add", "readme.txt");
  await git(root, "commit", "-qm", "Create test repository");
  return root;
}

async function stage(root, filename, content = "private configuration\n") {
  await mkdir(path.dirname(path.join(root, filename)), { recursive: true });
  await writeFile(path.join(root, filename), content);
  await git(root, "add", "--", filename);
}

async function bareRepository(t, prefix = "pzza-git-remote-") {
  const root = await mkdtemp(path.join(os.tmpdir(), prefix));
  t.after(() => rm(root, { recursive: true, force: true }));
  await git(root, "init", "--bare", "-q", "-b", "main");
  return root;
}

async function protectedRemote(t) {
  const root = await repository(t);
  const remote = await bareRepository(t);
  await git(root, "remote", "add", "origin", remote);
  await git(root, "push", "-qu", "origin", "main");
  const base = await git(root, "rev-parse", "HEAD");
  const result = await runGitProtection({ path: root, operation: "commit" });
  assert.equal(result.approved, true);
  return { root, remote, base };
}

async function unpublishedRemovedHistory(root, base) {
  await stage(root, ".env.production");
  const unsafeTree = await git(root, "write-tree");
  const unsafe = await git(root, "commit-tree", unsafeTree, "-p", base, "-m", "Imported sensitive history");
  await git(root, "rm", "--cached", ".env.production");
  const removedTree = await git(root, "write-tree");
  const head = await git(root, "commit-tree", removedTree, "-p", unsafe, "-m", "Remove sensitive history");
  await git(root, "update-ref", "refs/heads/main", head);
  await git(root, "reset", "--hard", "-q", "main");
  return { unsafe, head };
}

async function protectedRemoteWithPublishedSensitiveHistory(t) {
  const root = await repository(t);
  const remote = await bareRepository(t, "pzza-published-history-");
  await git(root, "remote", "add", "origin", remote);
  await stage(root, ".env.production");
  await git(root, "commit", "-qm", "Publish configuration before protection");
  await git(root, "rm", ".env.production");
  await git(root, "commit", "-qm", "Remove published configuration before protection");
  const base = await git(root, "rev-parse", "HEAD");
  await git(root, "push", "-qu", "origin", "main");
  assert.equal((await runGitProtection({ path: root, operation: "commit" })).approved, true);
  return { root, remote, base };
}

async function rejectedGit(root, args, env = process.env) {
  const error = await new Promise((resolve) => {
    const child = execFile("git", args, { cwd: root, env, timeout: 30000 }, (failure, stdout, stderr) => {
      if (failure) Object.assign(failure, { stdout, stderr });
      resolve(failure || null);
    });
    child.stdin?.on("error", () => {});
    child.stdin?.end();
  });
  assert.ok(error, `git ${args.join(" ")} should be rejected`);
  return error;
}

async function hookPushWorker(root, remoteUrl, updates, env) {
  const module = new URL("../lib/git-protector.js", import.meta.url).href;
  const source = `import { gitProtectionWorker } from ${JSON.stringify(module)};
let input = "";
for await (const chunk of process.stdin) input += chunk;
try { process.stdout.write(JSON.stringify(await gitProtectionWorker(JSON.parse(input)))); }
catch (error) { process.stderr.write(error.message); process.exitCode = 1; }`;
  return new Promise((resolve, reject) => {
    const child = execFile(process.execPath, ["--input-type=module", "-e", source], { cwd: root, env, timeout: 30000 }, (error, stdout, stderr) => {
      if (error) return reject(new Error(`Hook worker failed: ${stderr || error.message}`));
      try { resolve(JSON.parse(stdout)); } catch { reject(new Error("Hook worker returned an invalid response")); }
    });
    child.stdin?.on("error", () => {});
    child.stdin?.end(JSON.stringify({ path: root, operation: "hook_push", remote: "origin", remoteUrl, updates }));
  });
}

function gitErrorOutput(error) {
  return `${error.stdout || ""}${error.stderr || ""}${error.message || ""}`;
}

function generatedToken() {
  return "ghp_" + crypto.randomBytes(27).toString("hex").slice(0, 36);
}

async function gitLookupBoundary(t, mode, output = "") {
  const directory = await mkdtemp(path.join(os.tmpdir(), "pzza-git-ls-remote-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const stateFile = path.join(directory, "state.json");
  const realGit = (await execute("/bin/sh", ["-c", "command -v git"], { timeout: 5000 })).stdout.trim();
  await writeFile(stateFile, JSON.stringify({ mode, output, calls: 0, urlCalls: 0, arguments: [] }));
  await writeFile(path.join(directory, "git"), `#!${process.execPath}
const fs = require("node:fs");
const { spawnSync } = require("node:child_process");
const args = process.argv.slice(2);
if (args.includes("ls-remote") && args.includes("--get-url") && process.env.PZZA_GIT_LOOKUP_MODE === "rewrite") {
  const state = JSON.parse(fs.readFileSync(process.env.PZZA_GIT_LOOKUP_STATE, "utf8"));
  state.urlCalls += 1;
  fs.writeFileSync(process.env.PZZA_GIT_LOOKUP_STATE, JSON.stringify(state));
  process.stdout.write(state.output);
  return;
}
if (args.includes("ls-remote") && !args.includes("--get-url")) {
  const state = JSON.parse(fs.readFileSync(process.env.PZZA_GIT_LOOKUP_STATE, "utf8"));
  state.calls += 1;
  state.arguments.push(args);
  fs.writeFileSync(process.env.PZZA_GIT_LOOKUP_STATE, JSON.stringify(state));
  if (state.mode === "error") { process.stderr.write("controlled ls-remote failure\\n"); process.exit(72); }
  if (state.mode === "timeout") { setTimeout(() => process.exit(0), 15000); }
  else process.stdout.write(state.output);
  return;
}
const result = spawnSync(process.env.PZZA_GIT_TEST_REAL_GIT, args, {
  env: process.env,
  input: fs.readFileSync(0), encoding: "buffer", maxBuffer: 32 * 1024 * 1024,
});
process.stdout.write(result.stdout || "");
process.stderr.write(result.stderr || "");
process.exitCode = result.status ?? 1;
`, { mode: 0o700 });
  return {
    env: {
      ...process.env,
      PATH: `${directory}${path.delimiter}${process.env.PATH}`,
      PZZA_GIT_LOOKUP_STATE: stateFile,
      PZZA_GIT_LOOKUP_MODE: mode,
      PZZA_GIT_TEST_REAL_GIT: realGit,
    },
    state: async () => JSON.parse(await readFile(stateFile, "utf8")),
  };
}

test("protection rejects internal operations and invalid device/repository input", async () => {
  await assert.rejects(runGitProtection({ operation: "hook_push", path: "/tmp" }), /Invalid/);
  await assert.rejects(runGitProtection({ operation: "commit", path: "/tmp", host: "-oProxyCommand=anything" }), /Invalid/);
  assert.equal((await runGitProtection({ operation: "commit", path: "relative" })).approved, false);
  assert.equal(toolResult("git_protect", { approved: false, findings: [] }).isError, true);
});

async function remoteLaunch(t, runtime) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "pzza-protection-runtime-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const home = path.join(directory, "home with 'quoted' spaces");
  const bin = path.join(directory, "bin");
  const remoteBin = path.join(directory, "remote-bin");
  for (const folder of [home, bin, remoteBin]) await mkdir(folder);
  const node = runtime === "managed" ? path.join(home, ".local/bin/node")
    : runtime === "nvm" ? path.join(home, ".nvm/versions/node/v24.15.0/bin/node")
      : runtime === "path" ? path.join(remoteBin, "node") : null;
  if (node) {
    await mkdir(path.dirname(node), { recursive: true });
    await symlink(process.execPath, node);
  }
  const profileMarker = path.join(home, "profile-ran");
  for (const filename of [".profile", ".bashrc", ".zshrc"]) await writeFile(path.join(home, filename), 'printf sourced > "$HOME/profile-ran"\n');
  const captured = path.join(directory, "ssh-args.json");
  // Hide host-system runtimes at the executable-check boundary so this fixture
  // exercises NVM even on a development machine with a system-wide Node install.
  await writeIsolatedSh(remoteBin);
  await writeFile(path.join(bin, "ssh"), `#!${process.execPath}
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const args = process.argv.slice(2);
fs.writeFileSync(${JSON.stringify(captured)}, JSON.stringify(args.slice(0, -1)));
const result = spawnSync('/bin/sh', ['-c', args.at(-1)], {
  env: { ...process.env, HOME: ${JSON.stringify(home)}, PATH: ${JSON.stringify(remoteBin)} },
  input: fs.readFileSync(0), encoding: 'utf8', timeout: 5000
});
process.stdout.write(result.stdout || '');
process.exitCode = result.status ?? 1;
`, { mode: 0o700 });
  const module = new URL("../lib/git-protector.js", import.meta.url).href;
  const script = `import { runGitProtection } from ${JSON.stringify(module)};
    runGitProtection({ host: 'fixture-device', path: 'relative', operation: 'commit' })
      .then(result => process.stdout.write(JSON.stringify(result)))
      .catch(() => { process.stderr.write('Protection could not verify this device'); process.exitCode = 1; });`;
  const check = async () => {
    const { stdout } = await execute(process.execPath, ["--input-type=module", "-e", script], {
      env: { ...process.env, HOME: home, XDG_CONFIG_HOME: home, PATH: bin }, timeout: 10000,
    });
    return JSON.parse(stdout);
  };
  return { check, captured, profileMarker };
}

for (const runtime of ["path", "managed", "nvm"]) {
  test(`remote protection launches its real worker with the ${runtime} runtime and a minimal SSH PATH`, async t => {
    const boundary = await remoteLaunch(t, runtime);
    const result = await boundary.check();
    assert.equal(result.approved, false);
    assert.match(result.error, /absolute repository path is required/);
    assert.deepEqual(await readFile(boundary.captured, "utf8").then(JSON.parse), [
      "-T", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes", "-o", "ConnectTimeout=5",
      "-o", "ForwardAgent=no", "-o", "PermitLocalCommand=no", "--", "fixture-device",
    ]);
    await assert.rejects(readFile(boundary.profileMarker), /ENOENT/);
  });
}

test("a long non-English commit message reaches the commit unchanged", async t => {
  const root = await repository(t);
  await stage(root, "notes.txt", "safe\n");
  // Three-byte letters never line up with every read, whose sizes are powers of two.
  const message = "\u20ac".repeat(80_000);
  assert.equal((await runGitProtection({ path: root, operation: "commit_create", message })).approved, true);
  assert.equal(await git(root, "log", "-1", "--format=%B") === message, true);
});

test("remote protection fails closed when no runtime can be found", async t => {
  const boundary = await remoteLaunch(t, "none");
  await assert.rejects(boundary.check(), /Protection could not verify this device/);
  await assert.rejects(readFile(boundary.profileMarker), /ENOENT/);
});

test("staged environment variants, credentials, and private-key paths block without returning contents", async (t) => {
  const root = await repository(t);
  const content = `private-content-${crypto.randomUUID()}`;
  for (const filename of [".env", "nested/.env.production", "credentials.json", ".credentials", "keys/private.pem", "service-account-production.json", "nested/auth.json"]) await stage(root, filename, content);
  const result = await runGitProtection({ path: root, operation: "commit" });
  assert.equal(result.approved, false);
  assert.equal(result.findings.filter((finding) => finding.rule === "sensitive-file").length, 7);
  assert.equal(JSON.stringify(result).includes(content), false);
});

test("real scanner detects a generated token despite repository allowlists and comments", async (t) => {
  const root = await repository(t);
  const token = "ghp_" + crypto.randomBytes(27).toString("hex").slice(0, 36);
  await writeFile(path.join(root, ".gitleaks.toml"), '[allowlist]\nregexes = [".*"]\n');
  await writeFile(path.join(root, ".gitleaksignore"), "settings.txt:github-pat:1\n");
  await stage(root, "settings.txt", `access_token = "${token}" # gitleaks:allow\n`);
  const result = await runGitProtection({ path: root, operation: "commit" });
  assert.equal(result.approved, false);
  assert.ok(result.findings.some((finding) => finding.path === "settings.txt"));
  assert.equal(JSON.stringify(result).includes(token), false);
});

test("clean commits preserve existing hooks and subsequently block manual unsafe commits", async (t) => {
  const root = await repository(t);
  const original = path.join(root, ".git", "hooks", "pre-commit");
  await writeFile(original, "#!/bin/sh\nprintf ran > .git/existing-hook-ran\n", { mode: 0o700 });
  await stage(root, "safe.txt", "Another safe change.\n");
  const result = await runGitProtection({ path: root, operation: "commit_create", message: "Add safe change\n\n- Keep existing hooks active" });
  assert.equal(result.approved, true);
  assert.match(result.commit, /^[a-f0-9]{40}$/);
  assert.equal(await readFile(path.join(root, ".git", "existing-hook-ran"), "utf8"), "ran");
  assert.equal(await readFile(original, "utf8"), "#!/bin/sh\nprintf ran > .git/existing-hook-ran\n");
  await stage(root, ".env.local");
  await assert.rejects(git(root, "commit", "-qm", "Attempt blocked change"));
  assert.equal(await git(root, "rev-parse", "HEAD"), result.commit);
  assert.equal((await runGitProtection({ path: root, operation: "commit" })).approved, false);
});

test("partial commits scan Git's temporary index and leave unrelated staged files untouched", async (t) => {
  const root = await repository(t);
  await stage(root, "safe.txt", "Initial safe file.\n");
  assert.equal((await runGitProtection({ path: root, operation: "commit_create", message: "Add safe file" })).approved, true);
  await stage(root, ".env.local");
  await writeFile(path.join(root, "safe.txt"), "Updated safe file.\n");
  await git(root, "commit", "-qm", "Commit only the safe file", "--only", "--", "safe.txt");
  assert.equal(await git(root, "show", "HEAD:safe.txt"), "Updated safe file.");
  assert.equal(await git(root, "diff", "--cached", "--name-only"), ".env.local");
});

test("branch checks catch sensitive files removed by a later commit", async (t) => {
  const root = await repository(t);
  const base = await git(root, "rev-parse", "HEAD");
  await stage(root, ".env.production");
  await git(root, "commit", "-qm", "Add configuration");
  await git(root, "rm", ".env.production");
  await git(root, "commit", "-qm", "Remove configuration");
  const result = await runGitProtection({ path: root, operation: "pull_request", base });
  assert.equal(result.approved, false);
  assert.ok(result.findings.some((finding) => finding.path === ".env.production"));
});

test("pre-push blocks unpublished sensitive history, including a new remote branch", async (t) => {
  const root = await repository(t);
  const remote = await mkdtemp(path.join(os.tmpdir(), "pzza-git-remote-"));
  t.after(() => rm(remote, { recursive: true, force: true }));
  await git(remote, "init", "--bare", "-q");
  await git(root, "remote", "add", "origin", remote);
  assert.equal((await runGitProtection({ path: root, operation: "commit" })).approved, true);
  await git(root, "push", "-qu", "origin", "main");
  const approved = await git(root, "rev-parse", "HEAD");
  await stage(root, "credentials.json");
  // Construct previously unprotected history without invoking a commit hook.
  const tree = await git(root, "write-tree");
  const commit = await git(root, "commit-tree", tree, "-p", approved, "-m", "Imported history");
  await git(root, "update-ref", "refs/heads/main", commit);
  await assert.rejects(git(root, "push", "origin", "main"));
  assert.equal(await git(remote, "rev-parse", "refs/heads/main"), approved);
  await assert.rejects(git(root, "push", "origin", "HEAD:refs/heads/new-branch"));
});

test("pre-push trusts only the actual destination HEAD for an atomic branch and annotated tag", async t => {
  const root = await repository(t);
  const remote = await bareRepository(t, "pzza-published-history-");
  await git(root, "remote", "add", "origin", remote);
  await stage(root, ".env.production");
  await git(root, "commit", "-qm", "Publish then remove configuration");
  await git(root, "rm", ".env.production");
  await git(root, "commit", "-qm", "Remove published configuration");
  const published = await git(root, "rev-parse", "HEAD");
  await git(root, "push", "-qu", "origin", "main");
  assert.equal(await git(remote, "rev-parse", "HEAD"), published);

  const previousHook = path.join(root, ".git", "hooks", "pre-push");
  const invocation = path.join(root, ".git", "pre-push-invocation");
  await writeFile(previousHook, `#!/bin/sh
printf '%s\\n%s\\n' "$1" "$2" > ${JSON.stringify(invocation)}
`, { mode: 0o700 });
  assert.equal((await runGitProtection({ path: root, operation: "commit" })).approved, true);
  const hooks = await git(root, "config", "--path", "--get", "core.hooksPath");
  assert.match(await readFile(path.join(hooks, "pre-push"), "utf8"), /^#!\/bin\/sh\n/);
  assert.match(await readFile(path.join(path.dirname(hooks), "hook-scripts", "pre-push.cjs"), "utf8"), /remoteUrl: process\.argv\[3\] \|\| ''/);

  await stage(root, "release.txt", "Safe release contents.\n");
  await git(root, "commit", "-qm", "Prepare safe release");
  const head = await git(root, "rev-parse", "HEAD");
  await git(root, "tag", "-a", "release-v1", "-m", "Release v1");
  const tag = await git(root, "rev-parse", "refs/tags/release-v1^{tag}");
  await git(root, "push", "-q", "--atomic", "origin", "main", "refs/tags/release-v1");

  assert.equal(await git(remote, "rev-parse", "HEAD"), head);
  assert.equal(await git(remote, "rev-parse", "refs/tags/release-v1^{tag}"), tag);
  assert.equal(await git(remote, "rev-parse", "refs/tags/release-v1^{commit}"), head);
  assert.equal(await readFile(invocation, "utf8"), `origin\n${remote}\n`);
});

test("pre-push blocks unpublished removed contents and direct or nested secret tag annotations", async t => {
  {
    const { root, remote, base } = await protectedRemote(t);
    await unpublishedRemovedHistory(root, base);
    const error = await rejectedGit(root, ["push", "origin", "main"]);
    assert.match(gitErrorOutput(error), /\.env\.production/);
    assert.equal(await git(remote, "rev-parse", "refs/heads/main"), base);
    const featureError = await rejectedGit(root, ["push", "origin", "HEAD:refs/heads/feature"]);
    assert.match(gitErrorOutput(featureError), /\.env\.production/);
    await assert.rejects(git(remote, "rev-parse", "--verify", "refs/heads/feature"));
  }

  {
    const { root, remote, base } = await protectedRemote(t);
    const directToken = generatedToken();
    await git(root, "tag", "-a", "direct-secret-tag", "-m", `Direct annotation ${directToken}`);
    const directError = await rejectedGit(root, ["push", "origin", "refs/tags/direct-secret-tag"]);
    assert.match(gitErrorOutput(directError), /tag annotation/);
    assert.equal(gitErrorOutput(directError).includes(directToken), false);
    await assert.rejects(git(remote, "rev-parse", "--verify", "refs/tags/direct-secret-tag"));

    const nestedToken = generatedToken();
    await git(root, "tag", "-a", "nested-secret-inner", "-m", `Nested annotation ${nestedToken}`);
    const inner = await git(root, "rev-parse", "refs/tags/nested-secret-inner^{tag}");
    await git(root, "tag", "-a", "nested-secret-tag", "-m", "Safe outer annotation", inner);
    const nestedError = await rejectedGit(root, ["push", "origin", "refs/tags/nested-secret-tag"]);
    assert.match(gitErrorOutput(nestedError), /tag annotation/);
    assert.equal(gitErrorOutput(nestedError).includes(nestedToken), false);
    await assert.rejects(git(remote, "rev-parse", "--verify", "refs/tags/nested-secret-tag"));

    const blob = await git(root, "hash-object", "-w", "readme.txt");
    await git(root, "tag", "-a", "blob-target-tag", "-m", "Invalid tag target", blob);
    await rejectedGit(root, ["push", "origin", "refs/tags/blob-target-tag"]);
    await assert.rejects(git(remote, "rev-parse", "--verify", "refs/tags/blob-target-tag"));
    assert.equal(await git(remote, "rev-parse", "refs/heads/main"), base);
  }
});

test("untrusted destination advertisements fall back to a sensitive full-history scan", async t => {
  const { root, remote, base } = await protectedRemoteWithPublishedSensitiveHistory(t);

  await git(root, "push", "-q", "origin", "HEAD:refs/heads/trusted-feature");
  assert.equal(await git(remote, "rev-parse", "refs/heads/trusted-feature"), base);

  const advertisements = [
    ["invalid", "not an ls-remote record\n"],
    ["duplicate", `${base}\tHEAD\n${base}\tHEAD\n`],
    ["oversized", "x".repeat(128 * 1024)],
    ["mismatched", `${base}\tHEAD\n${base}\trefs/heads/feature\n`],
    ["unknown", `${"f".repeat(40)}\tHEAD\n`],
    ["error", ""],
    ["timeout", ""],
  ];
  const updates = `refs/heads/main ${base} refs/heads/feature ${"0".repeat(40)}\n`;
  for (const [mode, output] of advertisements) {
    const boundary = await gitLookupBoundary(t, mode, output);
    const result = await hookPushWorker(root, remote, updates, boundary.env);
    assert.equal(result.approved, false, mode);
    assert.ok(result.findings.some(finding => finding.path === ".env.production"), mode);
    const state = await boundary.state();
    assert.equal(state.calls, 1, mode);
    assert.deepEqual(state.arguments[0].slice(state.arguments[0].indexOf("ls-remote") + 1), ["--", remote, "HEAD", "refs/heads/feature"], mode);
    assert.equal(await git(remote, "rev-parse", "refs/heads/main"), base, mode);
    await assert.rejects(git(remote, "rev-parse", "--verify", "refs/heads/feature"));
  }

  const rewritten = await gitLookupBoundary(t, "rewrite", `${remote}-rewritten\n`);
  const result = await hookPushWorker(root, remote, updates, rewritten.env);
  assert.equal(result.approved, false);
  assert.ok(result.findings.some(finding => finding.path === ".env.production"));
  const rewriteState = await rewritten.state();
  assert.equal(rewriteState.urlCalls, 1);
  assert.equal(rewriteState.calls, 0);
  await assert.rejects(git(remote, "rev-parse", "--verify", "refs/heads/feature"));
});

test("history the destination's default branch holds is skipped, while content new to it is still blocked", async t => {
  const { root, remote } = await protectedRemoteWithPublishedSensitiveHistory(t);
  // A branch started before the configuration was published, then synced
  // with main: the merge brings main's published history along.
  const first = await git(root, "rev-list", "--max-parents=0", "HEAD");
  await git(root, "switch", "-qc", "feature", first);
  await stage(root, "feature.txt", "Feature work.\n");
  await git(root, "commit", "-qm", "Start feature");
  await git(root, "push", "-qu", "origin", "feature");
  await git(root, "merge", "-q", "--no-edit", "main");
  const merged = await git(root, "rev-parse", "HEAD");

  assert.equal((await runGitProtection({ path: root, operation: "push" })).approved, true);
  assert.equal((await runGitProtection({ path: root, operation: "pull_request", base: "refs/remotes/origin/feature" })).approved, true);
  await git(root, "push", "-q", "origin", "feature");
  assert.equal(await git(remote, "rev-parse", "refs/heads/feature"), merged);
  // A new branch from published history needs no full-history rescan either.
  await git(root, "push", "-q", "origin", `${first}:refs/heads/from-first`, "main:refs/heads/from-main");
  assert.equal(await git(remote, "rev-parse", "refs/heads/from-main"), await git(root, "rev-parse", "main"));

  await stage(root, ".env.local");
  const unsafe = await git(root, "commit-tree", await git(root, "write-tree"), "-p", merged, "-m", "Unpublished configuration");
  await git(root, "update-ref", "refs/heads/feature", unsafe);
  const tool = await runGitProtection({ path: root, operation: "push" });
  assert.equal(tool.approved, false);
  assert.deepEqual([...new Set(tool.findings.map(finding => finding.path))], [".env.local"]);
  const error = await rejectedGit(root, ["push", "origin", "feature"]);
  assert.match(gitErrorOutput(error), /\.env\.local/);
  assert.doesNotMatch(gitErrorOutput(error), /\.env\.production/);
  assert.equal(await git(remote, "rev-parse", "refs/heads/feature"), merged);
});

test("history only another destination branch holds is still scanned, since its readers may differ", async t => {
  const { root, remote, base } = await protectedRemote(t);
  await stage(root, ".env.production");
  const added = await git(root, "commit-tree", await git(root, "write-tree"), "-p", base, "-m", "Configuration on develop");
  await git(root, "rm", "-q", "--cached", ".env.production");
  const develop = await git(root, "commit-tree", await git(root, "rev-parse", `${base}^{tree}`), "-p", added, "-m", "Remove configuration");
  await git(root, "-c", "core.hooksPath=/dev/null", "push", "-q", "origin", `${develop}:refs/heads/develop`);
  const feature = await git(root, "commit-tree", await git(root, "rev-parse", `${base}^{tree}`), "-p", base, "-m", "Feature");
  await git(root, "-c", "core.hooksPath=/dev/null", "push", "-q", "origin", `${feature}:refs/heads/feature`);
  const merged = await git(root, "commit-tree", await git(root, "rev-parse", `${base}^{tree}`), "-p", feature, "-p", develop, "-m", "Merge develop");

  const error = await rejectedGit(root, ["push", "origin", `${merged}:refs/heads/feature`]);
  assert.match(gitErrorOutput(error), /\.env\.production/);
  assert.equal(await git(remote, "rev-parse", "refs/heads/feature"), feature);
});

test("history a destination dropped is scanned again even while local tracking refs still show it", async t => {
  const { root, remote, base } = await protectedRemote(t);
  await stage(root, ".env.production");
  const unsafe = await git(root, "commit-tree", await git(root, "write-tree"), "-p", base, "-m", "Configuration published by mistake");
  await git(root, "update-ref", "refs/heads/main", unsafe);
  // Published past protection, then removed from the destination elsewhere.
  await git(root, "-c", "core.hooksPath=/dev/null", "push", "-q", "origin", "main");
  await git(remote, "update-ref", "refs/heads/main", base);
  assert.equal(await git(root, "rev-parse", "refs/remotes/origin/main"), unsafe);

  const error = await rejectedGit(root, ["push", "origin", "main:refs/heads/restored"]);
  assert.match(gitErrorOutput(error), /\.env\.production/);
  await assert.rejects(git(remote, "rev-parse", "--verify", "refs/heads/restored"));

  // The explicit check uses the stale tracking ref only to limit its walk,
  // never as published content: merging it still reports the dropped file.
  const feature = await git(root, "commit-tree", await git(root, "rev-parse", `${base}^{tree}`), "-p", base, "-m", "Feature");
  const merged = await git(root, "commit-tree", await git(root, "rev-parse", `${unsafe}^{tree}`), "-p", feature, "-p", unsafe, "-m", "Merge stale main");
  await git(root, "update-ref", "refs/heads/feature", merged);
  await git(root, "symbolic-ref", "HEAD", "refs/heads/feature");
  const tool = await runGitProtection({ path: root, operation: "push", base: "refs/remotes/origin/main" });
  assert.equal(tool.approved, false);
  assert.ok(tool.findings.some(finding => finding.path === ".env.production"));
});

test("a user's log configuration cannot hide root or merge changes from the push scan", async t => {
  const { root, remote, base } = await protectedRemote(t);
  await git(root, "config", "log.showRoot", "false");
  await git(root, "config", "log.diffMerges", "combined");
  await stage(root, ".env.production");
  const unsafeTree = await git(root, "write-tree");
  await git(root, "rm", "-q", "--cached", ".env.production");
  const orphan = await git(root, "commit-tree", unsafeTree, "-m", "Unrelated history");
  const rootError = await rejectedGit(root, ["push", "origin", `${orphan}:refs/heads/imported`]);
  assert.match(gitErrorOutput(rootError), /\.env\.production/);
  await assert.rejects(git(remote, "rev-parse", "--verify", "refs/heads/imported"));

  const clean = await git(root, "rev-parse", `${base}^{tree}`);
  const left = await git(root, "commit-tree", clean, "-p", base, "-m", "Left branch");
  const right = await git(root, "commit-tree", clean, "-p", base, "-m", "Right branch");
  const merged = await git(root, "commit-tree", unsafeTree, "-p", left, "-p", right, "-m", "Resolve merge");
  await git(root, "update-ref", "refs/heads/main", merged);
  const mergeError = await rejectedGit(root, ["push", "origin", "main"]);
  assert.match(gitErrorOutput(mergeError), /\.env\.production/);
  assert.equal(await git(remote, "rev-parse", "refs/heads/main"), base);
});

test("an LFS pointer the destination holds still has its local content scanned", async t => {
  const { root, remote, base } = await protectedRemote(t);
  const token = generatedToken();
  const content = Buffer.from(`access_token = "${token}"\n`);
  const hash = crypto.createHash("sha256").update(content).digest("hex");
  await stage(root, "payload.bin", `version https://git-lfs.github.com/spec/v1\noid sha256:${hash}\nsize ${content.length}\n`);
  const published = await git(root, "commit-tree", await git(root, "write-tree"), "-p", base, "-m", "Publish a pointer");
  await git(root, "update-ref", "refs/heads/main", published);
  // The pointer reached the Git server, its content never reached the LFS server.
  await git(root, "-c", "core.hooksPath=/dev/null", "push", "-q", "origin", "main");
  const feature = await git(root, "commit-tree", await git(root, "rev-parse", `${base}^{tree}`), "-p", base, "-m", "Feature");
  await git(root, "-c", "core.hooksPath=/dev/null", "push", "-q", "origin", `${feature}:refs/heads/feature`);
  const merged = await git(root, "commit-tree", await git(root, "rev-parse", `${published}^{tree}`), "-p", feature, "-p", published, "-m", "Merge main");

  // Without local LFS content there is nothing to upload: the merge passes.
  await mkdir(path.join(root, ".git/lfs"), { recursive: true });
  await git(root, "push", "-q", "origin", `${merged}:refs/heads/feature`);
  assert.equal(await git(remote, "rev-parse", "refs/heads/feature"), merged);

  const object = path.join(root, ".git/lfs/objects", hash.slice(0, 2), hash.slice(2, 4), hash);
  await mkdir(path.dirname(object), { recursive: true });
  await writeFile(object, content);
  const second = await git(root, "commit-tree", await git(root, "rev-parse", `${base}^{tree}`), "-p", base, "-m", "Second feature");
  await git(root, "-c", "core.hooksPath=/dev/null", "push", "-q", "origin", `${second}:refs/heads/second`);
  const secondMerged = await git(root, "commit-tree", await git(root, "rev-parse", `${published}^{tree}`), "-p", second, "-p", published, "-m", "Merge main");
  const error = await rejectedGit(root, ["push", "origin", `${secondMerged}:refs/heads/second`]);
  assert.match(gitErrorOutput(error), /payload\.bin/);
  assert.equal(gitErrorOutput(error).includes(token), false);
  assert.equal(await git(remote, "rev-parse", "refs/heads/second"), second);
});

test("pre-push ignores replacement objects while scanning unpublished history", async t => {
  const { root, remote, base } = await protectedRemote(t);
  const { unsafe, head } = await unpublishedRemovedHistory(root, base);
  const replacement = await git(root, "commit-tree", await git(root, "rev-parse", `${base}^{tree}`), "-p", base, "-m", "Replacement");
  await git(root, "replace", unsafe, replacement);
  assert.doesNotMatch(await git(root, "log", "--raw", "--format=", `${base}..${head}`), /\.env\.production/);

  const error = await rejectedGit(root, ["push", "origin", "main"]);
  assert.match(gitErrorOutput(error), /\.env\.production/);
  assert.equal(await git(remote, "rev-parse", "refs/heads/main"), base);
});

test("protection rejects symbolic-link hook directories without overwriting their target", async (t) => {
  const root = await repository(t);
  const outside = await mkdtemp(path.join(os.tmpdir(), "pzza-hook-target-"));
  t.after(() => rm(outside, { recursive: true, force: true }));
  const storage = path.join(root, ".git", "pzzacode-protection");
  await mkdir(storage);
  await symlink(outside, path.join(storage, "hooks"));
  const result = await runGitProtection({ path: root, operation: "commit" });
  assert.equal(result.approved, false);
  await assert.rejects(readFile(path.join(outside, "pre-commit")), /ENOENT/);
});

test("full staged blobs remain protected when binary attributes suppress Git patches", async t => {
  const root = await repository(t);
  const token = "ghp_" + crypto.randomBytes(27).toString("hex").slice(0, 36);
  await stage(root, ".gitattributes", "settings.txt -diff\n");
  await stage(root, "settings.txt", `access_token = "${token}"\n`);
  const result = await runGitProtection({ path: root, operation: "commit" });
  assert.equal(result.approved, false);
  assert.ok(result.findings.some(finding => finding.path === "settings.txt"));
  assert.equal(JSON.stringify(result).includes(token), false);
});

test("symlink-to-file type changes scan the newly staged blob", async t => {
  const root = await repository(t);
  await symlink("readme.txt", path.join(root, "settings.txt"));
  await git(root, "add", "settings.txt");
  await git(root, "commit", "-qm", "Add linked settings");
  await rm(path.join(root, "settings.txt"));
  const token = "ghp_" + crypto.randomBytes(27).toString("hex").slice(0, 36);
  await stage(root, "settings.txt", `access_token = "${token}"\n`);
  assert.match(await git(root, "diff", "--cached", "--name-status"), /^T\s/);
  const result = await runGitProtection({ path: root, operation: "commit" });
  assert.equal(result.approved, false);
  assert.ok(result.findings.some(finding => finding.path === "settings.txt"));
  assert.equal(JSON.stringify(result).includes(token), false);
});

test("merge-resolution changes are inspected even when neither parent contains them", async t => {
  const root = await repository(t);
  const base = await git(root, "rev-parse", "HEAD");
  const clean = await git(root, "write-tree");
  const left = await git(root, "commit-tree", clean, "-p", base, "-m", "Left branch");
  const right = await git(root, "commit-tree", clean, "-p", base, "-m", "Right branch");
  await stage(root, ".env.production");
  const tree = await git(root, "write-tree");
  const merged = await git(root, "commit-tree", tree, "-p", left, "-p", right, "-m", "Resolve merge");
  await git(root, "update-ref", "refs/heads/main", merged);
  const result = await runGitProtection({ path: root, operation: "pull_request", base });
  assert.equal(result.approved, false);
  assert.ok(result.findings.some(finding => finding.path === ".env.production"));
});

test("new push destinations cannot use tracking refs from a different fetch URL to skip history", async t => {
  const root = await repository(t);
  const directory = await mkdtemp(path.join(os.tmpdir(), "pzza-push-targets-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const original = path.join(directory, "original.git");
  const destination = path.join(directory, "destination.git");
  for (const remote of [original, destination]) { await mkdir(remote); await git(remote, "init", "--bare", "-q"); }
  await stage(root, ".env.production");
  await git(root, "commit", "-qm", "Previously private configuration");
  await git(root, "rm", ".env.production");
  await git(root, "commit", "-qm", "Remove configuration from tip");
  await git(root, "remote", "add", "origin", original);
  await git(root, "push", "-qu", "origin", "main");
  assert.equal((await runGitProtection({ path: root, operation: "commit" })).approved, true);
  await git(root, "remote", "set-url", "--push", "origin", destination);
  const error = await rejectedGit(root, ["push", "origin", "main"]);
  assert.match(gitErrorOutput(error), /\.env\.production/);
  assert.doesNotMatch(gitErrorOutput(error), /could not verify this operation/i);
  assert.equal(await git(destination, "for-each-ref", "--format=%(objectname)"), "");
});

test("worktree-specific hooks configuration enables the effective guard and preserves existing hooks", async t => {
  const root = await repository(t);
  const previous = path.join(root, ".custom-hooks");
  await mkdir(previous);
  await writeFile(path.join(previous, "pre-commit"), "#!/bin/sh\nprintf preserved > .git/worktree-hook-ran\n", { mode: 0o700 });
  await git(root, "config", "extensions.worktreeConfig", "true");
  await git(root, "config", "--worktree", "core.hooksPath", ".custom-hooks");
  const result = await runGitProtection({ path: root, operation: "commit" });
  assert.equal(result.approved, true);
  assert.equal(result.hooksInstalled, true);
  assert.notEqual(await git(root, "config", "--path", "--get", "core.hooksPath"), ".custom-hooks");
  await stage(root, "safe.txt", "Safe worktree change.\n");
  await git(root, "commit", "-qm", "Preserve worktree hooks");
  assert.equal(await readFile(path.join(root, ".git/worktree-hook-ran"), "utf8"), "preserved");
  await stage(root, ".env.local");
  await assert.rejects(git(root, "commit", "-qm", "Block unsafe worktree change"));
});

test("linked worktrees protect their own partial-commit index", async t => {
  const root = await repository(t);
  await stage(root, "safe.txt", "Initial safe contents.\n");
  await git(root, "commit", "-qm", "Add tracked file");
  const linked = await mkdtemp(path.join(os.tmpdir(), "pzza-linked-worktree-"));
  t.after(() => rm(linked, { recursive: true, force: true }));
  await git(root, "worktree", "add", "-qb", "linked", linked);
  assert.equal((await runGitProtection({ path: linked, operation: "commit" })).approved, true);
  await stage(linked, ".env.local");
  await writeFile(path.join(linked, "safe.txt"), "Updated safe contents.\n");
  await git(linked, "commit", "-qm", "Commit the linked worktree file", "--only", "--", "safe.txt");
  assert.equal(await git(linked, "show", "HEAD:safe.txt"), "Updated safe contents.");
  assert.equal(await git(linked, "diff", "--cached", "--name-only"), ".env.local");
  await assert.rejects(git(linked, "commit", "-qm", "Block remaining staged configuration"));
  assert.equal(await git(root, "diff", "--cached", "--name-only"), "");
});

test("prepare-message and post-commit hooks continue running after protection is installed", async t => {
  const root = await repository(t);
  await writeFile(path.join(root, ".git/hooks/prepare-commit-msg"), '#!/bin/sh\nprintf "\\nPrepared by existing hook\\n" >> "$1"\n', { mode: 0o700 });
  await writeFile(path.join(root, ".git/hooks/post-commit"), "#!/bin/sh\nprintf completed > .git/post-commit-ran\n", { mode: 0o700 });
  await stage(root, "safe.txt", "Safe change.\n");
  const result = await runGitProtection({ path: root, operation: "commit_create", message: "Commit with existing hooks" });
  assert.equal(result.approved, true);
  assert.match(await git(root, "log", "-1", "--format=%B"), /Prepared by existing hook/);
  assert.equal(await readFile(path.join(root, ".git/post-commit-ran"), "utf8"), "completed");
});

test("a commit the repository's own hook refuses says so", async t => {
  const root = await repository(t);
  await writeFile(path.join(root, ".git/hooks/pre-commit"), "#!/bin/sh\nexit 1\n", { mode: 0o700 });
  await stage(root, "safe.txt", "Safe change.\n");
  await assert.rejects(runGitProtection({ path: root, operation: "commit_create", message: "Add safe change" }).then(result => { if (result.error) throw new Error(result.error); }), /A hook of this repository refused it/);
});

test("protected commits work inside repositories using ESM package metadata", async t => {
  const root = await repository(t);
  await stage(root, "package.json", JSON.stringify({ name: "protection-fixture", type: "module", private: true }));
  const result = await runGitProtection({ path: root, operation: "commit_create", message: "Configure module package" });
  assert.equal(result.approved, true);
  assert.match(result.commit, /^[a-f0-9]{40}$/);
  await stage(root, "safe.txt", "A later safe change.\n");
  await git(root, "commit", "-qm", "Run installed hooks inside module package");
  assert.equal(await git(root, "show", "HEAD:safe.txt"), "A later safe change.");
  await stage(root, ".env.local");
  await assert.rejects(git(root, "commit", "-qm", "Block unsafe module-package change"));
});

test("blocked pushes never call an existing upload hook", async t => {
  const root = await repository(t);
  const remote = await mkdtemp(path.join(os.tmpdir(), "pzza-upload-order-"));
  t.after(() => rm(remote, { recursive: true, force: true }));
  await git(remote, "init", "--bare", "-q");
  await git(root, "remote", "add", "origin", remote);
  await writeFile(path.join(root, ".git/hooks/pre-push"), "#!/bin/sh\nprintf uploaded > .git/upload-hook-ran\n", { mode: 0o700 });
  assert.equal((await runGitProtection({ path: root, operation: "commit" })).approved, true);
  await git(root, "push", "-q", "origin", "main");
  assert.equal(await readFile(path.join(root, ".git/upload-hook-ran"), "utf8"), "uploaded");
  await rm(path.join(root, ".git/upload-hook-ran"));
  const previous = await git(root, "rev-parse", "HEAD");
  await stage(root, "credentials.json");
  const tree = await git(root, "write-tree");
  const commit = await git(root, "commit-tree", tree, "-p", previous, "-m", "Imported unsafe history");
  await git(root, "update-ref", "refs/heads/main", commit);
  await assert.rejects(git(root, "push", "origin", "main"));
  await assert.rejects(readFile(path.join(root, ".git/upload-hook-ran")), /ENOENT/);
  assert.equal(await git(remote, "rev-parse", "refs/heads/main"), previous);
});

test("LFS pointers require verified local content and that content receives the real secret scan", async t => {
  const root = await repository(t);
  const token = "ghp_" + crypto.randomBytes(27).toString("hex").slice(0, 36);
  const content = Buffer.from(`access_token = "${token}"\n`);
  const hash = crypto.createHash("sha256").update(content).digest("hex");
  const pointer = `version https://git-lfs.github.com/spec/v1\noid sha256:${hash}\nsize ${content.length}\n`;
  await stage(root, "payload.txt", pointer);
  let result = await runGitProtection({ path: root, operation: "commit" });
  assert.equal(result.approved, false);
  assert.ok(result.findings.some(finding => finding.rule === "unverified-lfs-content"));
  const object = path.join(root, ".git/lfs/objects", hash.slice(0, 2), hash.slice(2, 4), hash);
  await mkdir(path.dirname(object), { recursive: true });
  await writeFile(object, content);
  result = await runGitProtection({ path: root, operation: "commit" });
  assert.equal(result.approved, false);
  assert.ok(result.findings.some(finding => finding.path === "payload.txt" && finding.rule !== "unverified-lfs-content"));
  assert.equal(JSON.stringify(result).includes(token), false);
  await writeFile(object, Buffer.alloc(content.length, 65));
  result = await runGitProtection({ path: root, operation: "commit" });
  assert.equal(result.approved, false);
  assert.ok(result.findings.some(finding => finding.rule === "unverified-lfs-content"));
});

async function githubBoundary(root, state) {
  const directory = path.join(root, ".git/github-boundary");
  await mkdir(directory, { recursive: true });
  const stateFile = path.join(directory, "state.json");
  await writeFile(stateFile, JSON.stringify({ ...state, headReads: 0, created: false }));
  await writeFile(path.join(directory, "gh"), `#!${process.execPath}
const fs = require('node:fs');
const file = process.env.PZZA_GITHUB_TEST_STATE;
const state = JSON.parse(fs.readFileSync(file, 'utf8'));
const args = process.argv.slice(2);
if (process.env.GH_REPO) process.exit(91);
if (args[0] === 'repo' && args[1] === 'view') process.stdout.write('example/project');
else if (args[0] === 'api') {
  const branch = decodeURIComponent(args[1].split('/').at(-1));
  if (branch === 'feature') {
    state.headReads++;
    process.stdout.write(state.changeAfterFirstRead && state.headReads > 1 ? state.base : state.head);
  } else if (branch === 'main') process.stdout.write(state.base);
  else process.exit(92);
} else if (args[0] === 'pr' && args[1] === 'create') {
  state.created = true;
  state.draft = args.includes('--draft');
  process.stdout.write('https://github.com/example/project/pull/123');
} else process.exit(93);
fs.writeFileSync(file, JSON.stringify(state));
`, { mode: 0o700 });
  return {
    state: async () => JSON.parse(await readFile(stateFile, "utf8")),
    async protect(payload) {
      const module = new URL("../lib/git-protector.js", import.meta.url).href;
      const script = `import { runGitProtection } from ${JSON.stringify(module)}; let input = ''; for await (const chunk of process.stdin) input += chunk; process.stdout.write(JSON.stringify(await runGitProtection(JSON.parse(input))));`;
      return new Promise((resolve, reject) => {
        const child = execFile(process.execPath, ["--input-type=module", "-e", script], {
          cwd: root, timeout: 30000,
          env: { ...process.env, PATH: `${directory}${path.delimiter}${process.env.PATH}`, GH_REPO: "unrelated/repository", PZZA_GITHUB_TEST_STATE: stateFile },
        }, (error, stdout) => {
          if (error) return reject(new Error("Protected PR boundary check failed"));
          try { resolve(JSON.parse(stdout)); } catch { reject(new Error("Invalid protected PR response")); }
        });
        child.stdin.end(JSON.stringify(payload));
      });
    },
  };
}

test("protected PR creation checks the published head, scans its body, and rechecks remote revisions", async t => {
  const root = await repository(t);
  const base = await git(root, "rev-parse", "HEAD");
  await git(root, "switch", "-qc", "feature");
  await stage(root, "safe.txt", "Safe branch change.\n");
  await git(root, "commit", "-qm", "Add safe branch content");
  const head = await git(root, "rev-parse", "HEAD");
  const input = { path: root, operation: "pull_request_create", base: "main", title: "Review safe branch", body: "Review the change." };
  let boundary = await githubBoundary(root, { head: base, base });
  let result = await boundary.protect(input);
  assert.equal(result.approved, false);
  assert.match(result.error, /Push the reviewed local branch/);
  assert.equal((await boundary.state()).created, false);

  boundary = await githubBoundary(root, { head, base });
  const token = "ghp_" + crypto.randomBytes(27).toString("hex").slice(0, 36);
  result = await boundary.protect({ ...input, body: `access_token = "${token}"` });
  assert.equal(result.approved, false);
  assert.ok(result.findings.length > 0);
  assert.equal(JSON.stringify(result).includes(token), false);
  assert.equal((await boundary.state()).created, false);

  boundary = await githubBoundary(root, { head, base, changeAfterFirstRead: true });
  result = await boundary.protect(input);
  assert.equal(result.approved, false);
  assert.match(result.error, /remote branch changed/);
  assert.equal((await boundary.state()).created, false);

  boundary = await githubBoundary(root, { head, base });
  result = await boundary.protect(input);
  assert.equal(result.approved, true);
  assert.equal(result.url, "https://github.com/example/project/pull/123");
  assert.equal((await boundary.state()).draft, true);
});

test("hooks survive removal of the Node.js that installed them and fail closed with repair steps when no Node.js is left", { timeout: 120000 }, async t => {
  const root = await repository(t);
  // A private hard link stands in for a version-managed Node.js (nvm, Homebrew)
  // that a later upgrade removes; the real runtime is never touched.
  const runtimeDirectory = await mkdtemp(path.join(os.tmpdir(), "pzza-node-runtime-"));
  t.after(() => rm(runtimeDirectory, { recursive: true, force: true }));
  const installer = path.join(runtimeDirectory, "node");
  try { await link(process.execPath, installer); } catch { await copyFile(process.execPath, installer); }
  const module = new URL("../lib/git-protector.js", import.meta.url).href;
  const installed = await execute(installer, ["--input-type=module", "-e",
    `import { runGitProtection } from ${JSON.stringify(module)}; process.stdout.write(JSON.stringify(await runGitProtection({ path: ${JSON.stringify(root)}, operation: "commit" })));`],
  { timeout: 90000 });
  assert.equal(JSON.parse(installed.stdout).approved, true);
  const hooks = await git(root, "config", "--path", "--get", "core.hooksPath");
  assert.ok((await readFile(path.join(hooks, "pre-commit"), "utf8")).includes(installer));
  for (const hook of ["reference-transaction", "post-index-change", "post-checkout"]) {
    const script = await readFile(path.join(hooks, hook), "utf8");
    assert.match(script, /^#!\/bin\/sh\n/);
    assert.ok(!script.includes("node"), `${hook} never needs Node.js`);
  }
  await rm(installer);

  // A newer Node.js on PATH runs the protection; ref updates never depend on it.
  await git(root, "branch", "after-upgrade");
  await stage(root, "safe.txt", "Safe after the upgrade.\n");
  await git(root, "commit", "-qm", "Commit after the Node.js upgrade");
  await stage(root, ".env.local");
  const blocked = await rejectedGit(root, ["commit", "-qm", "Blocked after the upgrade"]);
  assert.match(gitErrorOutput(blocked), /Git protection blocked sensitive content/);
  await git(root, "rm", "-q", "--cached", ".env.local");
  await rm(path.join(root, ".env.local"));

  // No Node.js anywhere: branches and checkouts still work, commits stop with the way out.
  const bare = await mkdtemp(path.join(os.tmpdir(), "pzza-no-node-home-"));
  t.after(() => rm(bare, { recursive: true, force: true }));
  const noNode = { ...process.env, PATH: "/usr/bin:/bin", HOME: bare };
  await execute("git", ["branch", "without-node"], { cwd: root, env: noNode, timeout: 15000 });
  await execute("git", ["checkout", "-q", "without-node"], { cwd: root, env: noNode, timeout: 15000 });
  const systemNode = ["/opt/homebrew/bin/node", "/usr/local/bin/node", "/usr/bin/node"];
  const available = await Promise.all(systemNode.map(file => access(file).then(() => true, () => false)));
  if (!available.includes(true)) {
    await stage(root, "later.txt", "A later safe change.\n");
    const stopped = await rejectedGit(root, ["commit", "-qm", "Commit without Node.js"], noNode);
    const output = gitErrorOutput(stopped);
    assert.match(output, /no Node\.js runtime was found/);
    assert.match(output, /git_protect/);
    assert.match(output, /git config --unset --local core\.hooksPath/);
  }
});

async function legacyInstall(root) {
  // Recreate what older releases left behind: wrappers whose shebang names a
  // Node.js binary that no longer exists, and settings without a format.
  const protection = path.join(root, ".git", "pzzacode-protection");
  await writeFile(path.join(protection, "hooks", "reference-transaction"), "#!/nonexistent/pzza-node\n", { mode: 0o700 });
  await writeFile(path.join(protection, "hooks.json"), JSON.stringify({ previous: path.join(root, ".git", "hooks") }), { mode: 0o600 });
}

test("repair regenerates hooks from an older release so ref updates work again", async t => {
  const root = await repository(t);
  assert.equal((await runGitProtection({ path: root, operation: "commit" })).approved, true);
  await legacyInstall(root);
  await assert.rejects(git(root, "branch", "legacy-broken"));
  assert.equal((await gitProtectionWorker({ path: root, operation: "repair" })).repaired, true);
  await git(root, "branch", "legacy-fixed");
  assert.equal(await git(root, "branch", "--list", "legacy-fixed"), "legacy-fixed");
  assert.equal((await gitProtectionWorker({ path: root, operation: "repair" })).reason, "current");
  // Protection itself is still enforced after the repair.
  await stage(root, ".env.local");
  await assert.rejects(git(root, "commit", "-qm", "Attempt blocked change"));
});

test("repair never enables protection in an unprotected repository", async t => {
  const root = await repository(t);
  assert.deepEqual(await gitProtectionWorker({ path: root, operation: "repair" }), { repaired: false, operation: "repair", reason: "not-protected" });
  await assert.rejects(access(path.join(root, ".git", "pzzacode-protection")));
  await assert.rejects(git(root, "config", "--get", "core.hooksPath"));
});

test("the startup sweep repairs registered repositories and drops deleted ones", async t => {
  const root = await repository(t);
  const deleted = await repository(t);
  assert.equal((await runGitProtection({ path: root, operation: "commit" })).approved, true);
  assert.equal((await runGitProtection({ path: deleted, operation: "commit" })).approved, true);
  const realRoot = await git(root, "rev-parse", "--show-toplevel");
  const realDeleted = await git(deleted, "rev-parse", "--show-toplevel");
  await legacyInstall(root);
  await rm(deleted, { recursive: true, force: true });
  const registry = path.join(os.homedir(), ".cache", "pzzacode", "git-protection", "repositories");
  const entry = (value) => path.join(registry, crypto.createHash("sha256").update(value).digest("hex"));
  assert.equal(await readFile(entry(realRoot), "utf8"), realRoot);
  assert.equal(await readFile(entry(realDeleted), "utf8"), realDeleted);
  assert.ok((await repairGitProtectionInstalls()).some((item) => item.path === realRoot));
  await git(root, "branch", "swept");
  assert.equal(await readFile(entry(realRoot), "utf8"), realRoot);
  await assert.rejects(access(entry(realDeleted)));
});

test("the startup sweep repairs a moved repository found through an open folder", async t => {
  const original = await repository(t);
  const parent = await mkdtemp(path.join(os.tmpdir(), "pzza-git-swept-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  assert.equal((await runGitProtection({ path: original, operation: "commit" })).approved, true);
  const moved = path.join(parent, "moved");
  await execute("mv", [original, moved]);
  await mkdir(path.join(moved, "src"));
  const repaired = await repairGitProtectionInstalls([path.join(moved, "src"), moved]);
  const root = await git(moved, "rev-parse", "--show-toplevel");
  assert.deepEqual(repaired, [{ path: root }]);
  await stage(moved, ".env.local");
  await assert.rejects(git(moved, "commit", "-qm", "Blocked after the sweep"));
});

test("a move rebases chained hooks in the old working tree and reports ones that are gone", async t => {
  const original = await repository(t);
  const parent = await mkdtemp(path.join(os.tmpdir(), "pzza-git-chain-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const originalRoot = await git(original, "rev-parse", "--show-toplevel");
  await mkdir(path.join(original, ".husky"));
  await writeFile(path.join(original, ".husky", "post-commit"), "#!/bin/sh\nprintf ran > .git/husky-ran\n", { mode: 0o700 });
  await git(original, "config", "core.hooksPath", path.join(originalRoot, ".husky"));
  assert.equal((await runGitProtection({ path: original, operation: "commit" })).approved, true);
  const moved = path.join(parent, "moved");
  await execute("mv", [original, moved]);
  const result = await gitProtectionWorker({ path: moved, operation: "repair" });
  const root = await git(moved, "rev-parse", "--show-toplevel");
  assert.deepEqual(result, { repaired: true, operation: "repair", path: root });
  await stage(moved, "safe.txt", "Safe.\n");
  await git(moved, "commit", "-qm", "Husky still runs");
  assert.equal(await readFile(path.join(root, ".git", "husky-ran"), "utf8"), "ran");
  // A chained directory that really is gone is reported, not hidden.
  await rm(path.join(root, ".husky"), { recursive: true, force: true });
  await writeFile(path.join(root, ".git", "pzzacode-protection", "hooks.json"), JSON.stringify({ previous: path.join(root, ".husky") }), { mode: 0o600 });
  assert.equal((await gitProtectionWorker({ path: moved, operation: "repair" })).missingPrevious, path.join(root, ".husky"));
});

test("repair re-enables protection in a repository moved after it was protected", async t => {
  const original = await repository(t);
  const parent = await mkdtemp(path.join(os.tmpdir(), "pzza-git-moved-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  await writeFile(path.join(original, ".git", "hooks", "post-commit"), "#!/bin/sh\nprintf ran > .git/chained-hook-ran\n", { mode: 0o700 });
  assert.equal((await runGitProtection({ path: original, operation: "commit" })).approved, true);
  const moved = path.join(parent, "moved");
  await execute("mv", [original, moved]);
  // Git skips the vanished hooks directory, so the moved repository is unguarded.
  await stage(moved, ".env.local");
  await git(moved, "commit", "-qm", "Unguarded after the move");
  assert.equal((await gitProtectionWorker({ path: moved, operation: "repair" })).repaired, true);
  const root = await git(moved, "rev-parse", "--show-toplevel");
  assert.equal(await git(moved, "config", "--get", "core.hooksPath"), path.join(root, ".git", "pzzacode-protection", "hooks"));
  const settings = JSON.parse(await readFile(path.join(root, ".git", "pzzacode-protection", "hooks.json"), "utf8"));
  assert.equal(settings.previous, path.join(root, ".git", "hooks"));
  await stage(moved, "secrets.json", "{}\n");
  await assert.rejects(git(moved, "commit", "-qm", "Blocked again after repair"));
  await git(moved, "rm", "-q", "--cached", "secrets.json");
  await stage(moved, "safe.txt", "Safe.\n");
  await git(moved, "commit", "-qm", "Chained hooks still run");
  assert.equal(await readFile(path.join(root, ".git", "chained-hook-ran"), "utf8"), "ran");
});

test("repair heals a chain into a vanished protection directory from an older release", async t => {
  const root = await repository(t);
  await writeFile(path.join(root, ".git", "hooks", "post-commit"), "#!/bin/sh\nprintf ran > .git/own-hook-ran\n", { mode: 0o700 });
  assert.equal((await runGitProtection({ path: root, operation: "commit" })).approved, true);
  const top = await git(root, "rev-parse", "--show-toplevel");
  await writeFile(path.join(top, ".git", "pzzacode-protection", "hooks.json"), JSON.stringify({ previous: "/nonexistent/old/.git/pzzacode-protection/hooks" }), { mode: 0o600 });
  const result = await gitProtectionWorker({ path: root, operation: "repair" });
  assert.deepEqual(result, { repaired: true, operation: "repair", path: top });
  assert.equal(JSON.parse(await readFile(path.join(top, ".git", "pzzacode-protection", "hooks.json"), "utf8")).previous, path.join(top, ".git", "hooks"));
  await stage(root, "safe.txt", "Safe.\n");
  await git(root, "commit", "-qm", "Own hooks run again");
  assert.equal(await readFile(path.join(top, ".git", "own-hook-ran"), "utf8"), "ran");
});

test("environment templates are scanned by content instead of refused by name", async t => {
  const root = await repository(t);
  await stage(root, ".env.example", "# Get yours at https://example.com\nPROJECT_ID=\nAPI_URL=https://api.example.com\n");
  await stage(root, "config/.env.sample", "DATABASE_URL=postgres://localhost/app\n");
  assert.equal((await runGitProtection({ path: root, operation: "commit" })).approved, true);
  // A real key left in a template is still caught by its content.
  const token = "ghp_" + crypto.randomBytes(27).toString("hex").slice(0, 36);
  await stage(root, ".env.template", `GITHUB_TOKEN=${token}\n`);
  const result = await runGitProtection({ path: root, operation: "commit" });
  assert.equal(result.approved, false);
  assert.ok(result.findings.some(finding => finding.path === ".env.template" && finding.rule !== "sensitive-file"));
  assert.equal(JSON.stringify(result).includes(token), false);
});

test("a key the tree publishes as its own file is public, an unpublished one is not", async t => {
  const root = await repository(t);
  // Mixed letters and digits, like many IndexNow keys. A letter and a digit in
  // turn never spell one of the words the scanner lets pass, and no letter
  // comes twice, so the unpublished case is always a real finding.
  const letters = [..."abcdefghijklmnopqrstuvwxyz"].sort(() => crypto.randomInt(3) - 1).slice(0, 16);
  const key = letters.map(letter => `${letter}${crypto.randomInt(10)}`).join("");
  const script = `const INDEXNOW_KEY = "${key}";\nconst KEY_LOCATION = \`https://example.com/\${INDEXNOW_KEY}.txt\`;\n`;
  await stage(root, "scripts/indexnow.mjs", script);
  const unpublished = await runGitProtection({ path: root, operation: "commit" });
  assert.equal(unpublished.approved, false, "the scanner flags the key on its own");
  assert.equal(JSON.stringify(unpublished).includes(key), false);
  await stage(root, `public/${key}.txt`, `${key}\n`);
  assert.equal((await runGitProtection({ path: root, operation: "commit" })).approved, true);
  // A file named after the key that holds anything else publishes nothing.
  await stage(root, `public/${key}.txt`, `${key} and more\n`);
  assert.equal((await runGitProtection({ path: root, operation: "commit" })).approved, false);
});

test("public EVM addresses pass while private keys are still caught", async t => {
  const root = await repository(t);
  const address = "0x" + crypto.randomBytes(20).toString("hex");
  await stage(root, "src/config.ts", `// A deployed contract.\nexport const CONTRACT_TOKEN_ADDRESS = "${address}";\nexport const api_key = "${address}";\n`);
  assert.equal((await runGitProtection({ path: root, operation: "commit" })).approved, true);
  const privateKey = "0x" + crypto.randomBytes(32).toString("hex");
  await stage(root, "src/wallet.ts", `export const PRIVATE_KEY = "${privateKey}";\n`);
  const result = await runGitProtection({ path: root, operation: "commit" });
  assert.equal(result.approved, false);
  assert.equal(JSON.stringify(result).includes(privateKey), false);
});

test("a long history is scanned whole in batches instead of refused", { timeout: 120000 }, async t => {
  const root = await repository(t);
  // More files than one batch holds, with the secret in the last one.
  for (let index = 0; index < 2100; index++) await writeFile(path.join(root, `file-${String(index).padStart(4, "0")}.txt`), `note ${index} ${crypto.randomUUID()}\n`);
  await git(root, "add", "-A");
  assert.equal((await runGitProtection({ path: root, operation: "commit" })).approved, true);
  const token = "ghp_" + crypto.randomBytes(27).toString("hex").slice(0, 36);
  await writeFile(path.join(root, "zz-last.txt"), `token = "${token}"\n`);
  await git(root, "add", "-A");
  const result = await runGitProtection({ path: root, operation: "commit" });
  assert.equal(result.approved, false);
  assert.ok(result.findings.some(finding => finding.path === "zz-last.txt"));
});

test("placeholders and word-only names pass while a random key beside them is caught", async t => {
  const root = await repository(t);
  await stage(root, "config/settings.ts", [
    'export const API_KEY = "your-api-key-here";',
    'export const ENCRYPTION_MASTER_KEY = "change-me-to-a-long-random-value";',
    'export const client_secret = "<client-secret>";',
    'const key = "app.notifications.v1";',
    "",
  ].join("\n"));
  assert.equal((await runGitProtection({ path: root, operation: "commit" })).approved, true);
  const secret = crypto.randomBytes(24).toString("base64url");
  await stage(root, "config/live.ts", `export const api_key = "${secret}";\n`);
  const result = await runGitProtection({ path: root, operation: "commit" });
  assert.equal(result.approved, false);
  assert.ok(result.findings.some(finding => finding.path === "config/live.ts"));
  assert.equal(JSON.stringify(result).includes(secret), false);
});
