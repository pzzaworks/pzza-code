import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

// The git_status summary as the app bundles it (it has no runtime imports).
let gitFactsSentence;
let dir;
before(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "pzza-git-facts-test-"));
  const outfile = path.join(dir, "git-facts.mjs");
  await build({ entryPoints: [fileURLToPath(new URL("../../src/gitFacts.ts", import.meta.url))], outfile, bundle: true, format: "esm", platform: "node", logLevel: "silent" });
  ({ gitFactsSentence } = await import(pathToFileURL(outfile).href));
});
after(() => rm(dir, { recursive: true, force: true }));

// A clean branch that is pushed and has no pull request lookup.
const facts = (extra = {}) => ({ branch: "feature/x", detached: false, dirty: false, ahead: 0, behind: 0, ...extra });
const pr = (extra = {}) => ({ number: 42, state: "OPEN", draft: false, checks: "none", merge: null, ...extra });

test("counted files use the count, the singular and the truncated form", () => {
  assert.equal(gitFactsSentence(facts({ files: 0, dirty: true })), "You're on feature/x, no uncommitted changes, pushed.");
  assert.equal(gitFactsSentence(facts({ files: 1, dirty: true })), "You're on feature/x, 1 file changed, pushed.");
  assert.equal(gitFactsSentence(facts({ files: 3, dirty: true })), "You're on feature/x, 3 files changed, pushed.");
  assert.equal(gitFactsSentence(facts({ files: 3, truncated: true, dirty: true })), "You're on feature/x, 3+ files changed, pushed.");
});

test("without a file count the dirty flag decides the phrase", () => {
  assert.equal(gitFactsSentence(facts({ dirty: true })), "You're on feature/x, uncommitted changes, pushed.");
  assert.equal(gitFactsSentence(facts({ dirty: false })), "You're on feature/x, no uncommitted changes, pushed.");
});

test("push state covers no upstream, pushed and unpushed commits", () => {
  assert.equal(gitFactsSentence(facts({ ahead: null, behind: null })), "You're on feature/x, no uncommitted changes, not pushed.");
  assert.equal(gitFactsSentence(facts({ ahead: 0 })), "You're on feature/x, no uncommitted changes, pushed.");
  assert.equal(gitFactsSentence(facts({ ahead: 1 })), "You're on feature/x, no uncommitted changes, 1 commit not pushed.");
  assert.equal(gitFactsSentence(facts({ ahead: 2 })), "You're on feature/x, no uncommitted changes, 2 commits not pushed.");
});

test("behind is shown only when it is not zero", () => {
  assert.equal(gitFactsSentence(facts({ behind: 3 })), "You're on feature/x, no uncommitted changes, pushed, 3 behind.");
  assert.equal(gitFactsSentence(facts({ ahead: 2, behind: 0 })), "You're on feature/x, no uncommitted changes, 2 commits not pushed.");
});

test("a detached HEAD has no push or behind phrases", () => {
  assert.equal(gitFactsSentence(facts({ branch: "a1b2c3d", detached: true, ahead: 2, behind: 4 })), "Detached at a1b2c3d, no uncommitted changes.");
  assert.equal(gitFactsSentence(facts({ branch: "a1b2c3d", detached: true, ahead: null, behind: null, files: 2, pullRequest: null })), "Detached at a1b2c3d, 2 files changed, no PR.");
});

test("pull request states read as open, draft, merged and closed", () => {
  assert.equal(gitFactsSentence(facts({ pullRequest: pr() })), "You're on feature/x, no uncommitted changes, pushed, PR 42 open.");
  assert.equal(gitFactsSentence(facts({ pullRequest: pr({ draft: true }) })), "You're on feature/x, no uncommitted changes, pushed, PR 42 draft.");
  assert.equal(gitFactsSentence(facts({ pullRequest: pr({ state: "MERGED" }) })), "You're on feature/x, no uncommitted changes, pushed, PR 42 merged.");
  assert.equal(gitFactsSentence(facts({ pullRequest: pr({ state: "CLOSED" }) })), "You're on feature/x, no uncommitted changes, pushed, PR 42 closed.");
  // Draft only applies to an open pull request.
  assert.equal(gitFactsSentence(facts({ pullRequest: pr({ state: "MERGED", draft: true }) })), "You're on feature/x, no uncommitted changes, pushed, PR 42 merged.");
});

test("check states read as passing, failing and running, and none is left out", () => {
  assert.equal(gitFactsSentence(facts({ pullRequest: pr({ checks: "none" }) })), "You're on feature/x, no uncommitted changes, pushed, PR 42 open.");
  assert.equal(gitFactsSentence(facts({ pullRequest: pr({ checks: "passing" }) })), "You're on feature/x, no uncommitted changes, pushed, PR 42 open, checks passing.");
  assert.equal(gitFactsSentence(facts({ pullRequest: pr({ checks: "failing" }) })), "You're on feature/x, no uncommitted changes, pushed, PR 42 open, checks failing.");
  assert.equal(gitFactsSentence(facts({ pullRequest: pr({ checks: "pending" }) })), "You're on feature/x, no uncommitted changes, pushed, PR 42 open, checks running.");
});

test("what GitHub says about the merge comes last", () => {
  assert.equal(gitFactsSentence(facts({ pullRequest: pr({ checks: "passing", merge: "ready" }) })), "You're on feature/x, no uncommitted changes, pushed, PR 42 open, checks passing, ready to merge.");
  assert.equal(gitFactsSentence(facts({ pullRequest: pr({ merge: "conflicts" }) })), "You're on feature/x, no uncommitted changes, pushed, PR 42 open, has conflicts.");
});

test("no pull request says so, and an unknown one is left out", () => {
  assert.equal(gitFactsSentence(facts({ pullRequest: null })), "You're on feature/x, no uncommitted changes, pushed, no PR.");
  assert.equal(gitFactsSentence(facts({ pullRequest: undefined })), "You're on feature/x, no uncommitted changes, pushed.");
});

test("the documented example sentence", () => {
  assert.equal(
    gitFactsSentence(facts({ dirty: true, files: 3, ahead: 2, pullRequest: pr({ checks: "failing" }) })),
    "You're on feature/x, 3 files changed, 2 commits not pushed, PR 42 open, checks failing.",
  );
});
