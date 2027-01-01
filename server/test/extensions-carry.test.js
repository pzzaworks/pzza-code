import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { carryExtensions, holdsKey } from "../lib/extensions-carry.js";
import { probeScript } from "../lib/device-remote.js";
import { files, setup } from "./fixtures/devices.js";

// The probes run as they do on another device, under that device's home folder.
async function devices(t) {
  const { alpha, beta, net } = await setup(t);
  const byName = { alpha, beta };
  const put = async (device, entries) => { for (const [name, value] of Object.entries(entries)) { const file = path.join(device.home, name); await mkdir(path.dirname(file), { recursive: true }); await writeFile(file, typeof value === "string" ? value : JSON.stringify(value)); } };
  // An agent's command that only notes what it was asked; "broken" is refused.
  for (const agent of ["claude", "codex"]) {
    await put(beta, { [`.local/bin/${agent}`]: '#!/bin/sh\nprintf "%s\\n" "$*" >> "$HOME/asked"\ncase $* in *broken*) exit 1 ;; esac\n' });
    await chmod(path.join(beta.home, ".local/bin", agent), 0o755);
  }
  const probe = (host, run, options, helpers) => new Promise((resolve, reject) => {
    const { home } = byName[host];
    execFile(process.execPath, ["-e", probeScript(run, options, helpers)], { env: { PATH: `${home}/.local/bin:/usr/bin:/bin`, HOME: home } }, (error, out) => {
      const answer = error ? null : JSON.parse(out);
      if (answer?.ok) resolve(answer.result); else reject(error ?? new Error("The probe failed."));
    });
  });
  const carry = (agent) => carryExtensions({ from: { host: "alpha", agent: { id: agent } }, to: { host: "beta", agent: { id: agent } } }, { probe, spawnImpl: net.options.spawnImpl });
  const asked = async () => (await readFile(path.join(beta.home, "asked"), "utf8").catch(() => "")).split("\n").filter(Boolean);
  const read = (name) => readFile(path.join(beta.home, name), "utf8");
  return { alpha, beta, put, carry, asked, read };
}

test("a key in the settings of a server is seen, and nothing else is taken for one", () => {
  const SECRET = "not-a-real-key-1234567890";
  for (const config of [
    { command: "x", env: { API_KEY: SECRET } }, { command: "x", env: { PASSWORD: "short" } }, { command: "x", env: { ANYTHING: SECRET } }, { url: "https://example.com", headers: { Authorization: `Bearer ${SECRET}` } },
    { command: "x", args: ["--api-key", "short"] }, { command: "x", args: [`--token=${SECRET}`] }, { url: `https://example.com/mcp?id=${SECRET}` }, { url: "https://dev:word@example.com" }, { bearer_token: SECRET },
    { command: "x", args: ["postgres://dev:word@localhost/app"] },
  ]) assert.equal(holdsKey(config), true, JSON.stringify(config));
  for (const config of [
    { command: "npx", args: ["-y", "@example/notes-server@1.2.3", "{HOME}/notes"] }, { url: "https://example.com/mcp" }, { command: "x", env: { API_KEY: "${API_KEY}", NODE_ENV: "production", PORT: "4000", DIR: "{HOME}/notes" } },
    { url: "https://example.com", headers: { Authorization: "Bearer ${TOKEN}" } }, { url: "https://example.com", bearer_token_env_var: "NOTES_TOKEN" }, { command: "uvx", args: ["--from", "notes-mcp", "notes"] },
  ]) assert.equal(holdsKey(config), false, JSON.stringify(config));
});

test("skills, plugins and servers that are missing are added, the rest stays as it is", async (t) => {
  const { alpha, beta, put, carry, asked, read } = await devices(t);
  await put(alpha, {
    ".claude/skills/deploy/SKILL.md": "deploy", ".claude/skills/deploy/.env": "KEY=x", ".claude/skills/review/SKILL.md": "new", ".claude/agents/helper.md": "helper", ".agents/skills/shared/SKILL.md": "shared",
    ".claude/settings.json": { enabledPlugins: { "off@shop": false } },
    ".claude/plugins/installed_plugins.json": { plugins: { "a@shop": [{ scope: "user" }], "broken@shop": [{ scope: "user" }], "off@shop": [{ scope: "user" }], "b@known": [{ scope: "user" }], "c@shop": [{ scope: "project" }] } },
    ".claude/plugins/known_marketplaces.json": { shop: { source: { source: "github", repo: "example-org/shop" } }, known: { source: { source: "github", repo: "example-org/known" } } },
    ".claude.json": { mcpServers: {
      notes: { command: "sh", args: [path.join(alpha.home, "notes/run.sh")] }, here: { command: "sh" }, gone: { command: "no-such-program" }, keyed: { command: "sh", env: { TOKEN: "hidden" } }, "pzzacode-mcp": { command: "node" },
    } },
  });
  await put(beta, { ".claude/skills/review/SKILL.md": "old", ".claude.json": { mcpServers: { here: { command: "other" } } }, ".claude/plugins/known_marketplaces.json": { known: { source: { source: "github", repo: "example-org/known" } } } });
  const left = await carry("claude");
  assert.deepEqual(left, { keyed: ["keyed"], failed: ["gone", "broken@shop"] });
  const there = await files(path.join(beta.home, ".claude"));
  assert.deepEqual([there["skills/deploy/SKILL.md"], there["skills/review/SKILL.md"], there["agents/helper.md"], "skills/deploy/.env" in there], ["deploy", "old", "helper", false]);
  assert.equal(await read(".agents/skills/shared/SKILL.md"), "shared");
  assert.deepEqual(await asked(), [
    `mcp add-json --scope user notes {"command":"sh","args":["${beta.home}/notes/run.sh"]}`, "plugin marketplace add example-org/shop",
    "plugin install a@shop --scope user", "plugin install broken@shop --scope user", "plugin install b@known --scope user",
  ]);
});

test("the tables of a TOML file go along as they are written, those with a key do not", async (t) => {
  const { alpha, beta, put, carry, asked, read } = await devices(t);
  await put(alpha, { ".codex/config.toml": [
    'model = "x"', "", "[mcp_servers.notes]", 'command = "sh"', `args = ["${alpha.home}/run.sh"]`, "", "[mcp_servers.notes.env]", 'MODE = "fast"', "", "[mcp_servers.keyed]", 'command = "sh"', 'env = { TOKEN = "hidden" }', "",
    "[mcp_servers.there]", 'command = "sh"', "", "[marketplaces.shop]", 'source_type = "git"', 'source = "https://example.com/shop.git"', "", '[plugins."a@shop"]', "enabled = true", "", '[plugins."off@shop"]', "enabled = false", "",
  ].join("\n") });
  await put(beta, { ".codex/config.toml": 'model = "y"\n\n[mcp_servers.there]\ncommand = "other"\n' });
  assert.deepEqual(await carry("codex"), { keyed: ["keyed"], failed: [] });
  assert.equal(await read(".codex/config.toml"), `model = "y"\n\n[mcp_servers.there]\ncommand = "other"\n\n[mcp_servers.notes]\ncommand = "sh"\nargs = ["${beta.home}/run.sh"]\n\n[mcp_servers.notes.env]\nMODE = "fast"\n`);
  assert.deepEqual(await asked(), ["plugin marketplace add https://example.com/shop.git", "plugin add a@shop"]);
  await carry("codex");
  assert.equal((await read(".codex/config.toml")).match(/mcp_servers\.notes\]/g).length, 1, "doing it again adds nothing twice");
});

test("servers and packages kept in a JSON file are merged into it, one with comments is left alone", async (t) => {
  const { alpha, beta, put, carry, read } = await devices(t);
  await put(alpha, { ".config/opencode/opencode.json": { theme: "x", plugin: ["one", "two"], mcp: { notes: { type: "local", command: ["sh", "run.sh"] }, same: { type: "local", command: ["sh"] } } } });
  await put(beta, { ".config/opencode/opencode.json": { theme: "y", plugin: ["two"], mcp: { same: { type: "remote", url: "https://example.com" } } } });
  assert.deepEqual(await carry("opencode"), { keyed: [], failed: [] });
  assert.deepEqual(JSON.parse(await read(".config/opencode/opencode.json")), { theme: "y", plugin: ["two", "one"], mcp: { notes: { type: "local", command: ["sh", "run.sh"] }, same: { type: "remote", url: "https://example.com" } } });
  await put(beta, { ".config/opencode/opencode.json": "{ // mine\n}" });
  assert.deepEqual((await carry("opencode")).failed, ["notes", "same", "one", "two"]);
  assert.equal(await read(".config/opencode/opencode.json"), "{ // mine\n}");
});
