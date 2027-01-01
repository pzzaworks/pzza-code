import assert from "node:assert/strict";
import test from "node:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { discoverAccounts, listAccounts, maskApiKey, readOpencodeKeysFile } from "../lib/accounts.js";

test("api key fingerprints keep head and tail while hiding the middle", () => {
  assert.equal(maskApiKey("sk-ant-abcdefghijklmnop123456"), "sk-a…3456");
  assert.equal(maskApiKey("abcdefghij123"), "abcd…j123");
  assert.equal(maskApiKey("abcde"), "ab…de");
  assert.equal(maskApiKey("abcd"), "••••");
  assert.equal(maskApiKey(""), "••••");
  assert.equal(maskApiKey(null), "••••");
});

test("fingerprints never contain the full key", () => {
  for (const key of ["sk-ant-abcdefghijklmnop123456", "op_0123456789abcdef", "short-key-1"]) {
    const hint = maskApiKey(key);
    assert.ok(hint.length < key.length, `${hint} must be shorter than the key`);
    assert.ok(!hint.includes(key.slice(4, -4)), `${hint} must hide the key middle`);
  }
});

test("shell key files parse quoted and bare exports, skipping comments and short values", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pzza-keysfile-"));
  const file = path.join(root, ".opencode-keys");
  await writeFile(file, [
    "# comment line",
    'export OP_KEY_A="filekey-AAAAAAAAAAAAAAAAAAAAAAAA"',
    "export OP_KEY_B='filekey-BBBBBBBBBBBBBBBBBBBBBBBB'",
    "export OP_KEY_C=filekey-CCCCCCCCCCCCCCCCCCCCCCCC # trailing comment",
    "export SHORT=abc",
    "export EMPTY=\"\"",
    "not an export",
    "",
  ].join("\n"));
  assert.deepEqual(readOpencodeKeysFile(file), [
    "filekey-AAAAAAAAAAAAAAAAAAAAAAAA",
    "filekey-BBBBBBBBBBBBBBBBBBBBBBBB",
    "filekey-CCCCCCCCCCCCCCCCCCCCCCCC",
  ]);
  assert.deepEqual(readOpencodeKeysFile(path.join(root, "missing")), []);
});

test("an account folder that is a link is found once, and offered for a session only as the default one", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "pzza-accounts-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  t.mock.method(os, "homedir", () => home);
  const link = (target, name) => symlink(path.join(home, target), path.join(home, name));
  await mkdir(path.join(home, "dotfiles", "claude", "projects"), { recursive: true });
  await mkdir(path.join(home, "dotfiles", "work", "projects"), { recursive: true });
  await link("dotfiles/claude", ".claude");
  await link("dotfiles/work", ".claude-work");
  // The same accounts under a second name, a dead link and a link to a file.
  await link(".claude", ".claude-again");
  await mkdir(path.join(home, ".codex"));
  await writeFile(path.join(home, ".codex", "auth.json"), "{}");
  await link(".codex", ".codex-again");
  await link("missing", ".claude-gone");
  await link(".codex/auth.json", ".claude-file");
  const names = (accounts) => accounts.filter((account) => account.provider !== "opencode").map((account) => path.basename(account.dir)).sort();
  assert.deepEqual(names(discoverAccounts()), [".claude", ".claude-work", ".codex"]);
  // A session never starts with a linked account folder (session-create.js); the default one is not passed on.
  assert.deepEqual(names(listAccounts()), [".claude", ".codex"]);
});
