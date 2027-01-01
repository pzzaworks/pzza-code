import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { APP_COMMANDS } from "../lib/app-control-schema.js";
import { installFileEntry, mcpConfigs, mcpInstall, resolveCli } from "../lib/mcp.js";

test("MCP configurations start the server against this device's own agent", () => {
  const configs = mcpConfigs('/home/user/a"b/mcp/server.js');
  const entry = JSON.parse(configs.frameworks.claude.config).mcpServers["pzzacode-mcp"];
  assert.deepEqual(entry, { command: "node", args: ['/home/user/a"b/mcp/server.js'] });
  assert.equal(configs.frameworks.codex.config, '[mcp_servers.pzzacode-mcp]\ncommand = "node"\nargs = ["/home/user/a\\"b/mcp/server.js"]');
  assert.deepEqual(JSON.parse(configs.frameworks.zed.config).context_servers["pzzacode-mcp"], { command: "node", args: ['/home/user/a"b/mcp/server.js'] });
  for (const { config } of Object.values(configs.frameworks)) assert.ok(!config.includes("PZZA_AGENT_HOST"));
});

test("app control offers exactly the clients the server can set up", () => {
  const offered = Object.keys(mcpConfigs("/opt/mcp/server.js").frameworks).sort();
  for (const action of ["install_integration", "copy_integration_config"]) assert.deepEqual([...APP_COMMANDS[action].properties.framework.enum].sort(), offered);
});

test("OpenCode snippet matches the local server shape", () => {
  const local = mcpConfigs("/opt/mcp/server.js");
  assert.deepEqual(JSON.parse(local.frameworks.opencode.config).mcp["pzzacode-mcp"], {
    type: "local",
    command: ["node", "/opt/mcp/server.js"],
  });
});

test("file-based installs merge JSON configs with backups and stay idempotent", async (t) => {
  const home = await fs.promises.mkdtemp(path.join(os.tmpdir(), "pzza-mcp-install-"));
  t.after(() => fs.promises.rm(home, { recursive: true, force: true }));
  const read = (rel) => JSON.parse(fs.readFileSync(path.join(home, rel), "utf8"));

  const created = installFileEntry("cursor", "/opt/mcp/server.js", home);
  assert.equal(created.ok, true);
  assert.deepEqual(read(path.join(".cursor", "mcp.json")).mcpServers["pzzacode-mcp"], { command: "node", args: ["/opt/mcp/server.js"] });

  const repeated = installFileEntry("cursor", "/opt/mcp/server.js", home);
  assert.deepEqual(repeated, { framework: "cursor", ok: true, via: path.join(".cursor", "mcp.json"), unchanged: true });

  const windsurf = installFileEntry("windsurf", "/opt/mcp/server.js", home);
  assert.equal(windsurf.ok, true);
  assert.deepEqual(read(path.join(".codeium", "windsurf", "mcp_config.json")).mcpServers["pzzacode-mcp"], { command: "node", args: ["/opt/mcp/server.js"] });

  const zed = installFileEntry("zed", "/opt/mcp/server.js", home);
  assert.equal(zed.ok, true);
  assert.deepEqual(read(path.join(".config", "zed", "settings.json")).context_servers["pzzacode-mcp"], { command: "node", args: ["/opt/mcp/server.js"] });

  for (const [framework, rel, extra] of [
    ["gemini", ".gemini/settings.json", {}],
    ["qwen", ".qwen/settings.json", {}],
    ["copilot", ".copilot/mcp-config.json", { type: "local", tools: ["*"] }],
    ["droid", ".factory/mcp.json", { type: "stdio" }],
    ["kimi", ".kimi-code/mcp.json", {}],
    ["kiro", ".kiro/settings/mcp.json", {}],
    ["cline", ".cline/data/settings/cline_mcp_settings.json", {}],
    ["auggie", ".augment/settings.json", {}],
  ]) {
    assert.equal(installFileEntry(framework, "/opt/mcp/server.js", home).ok, true);
    const entry = { command: "node", args: ["/opt/mcp/server.js"], ...extra };
    assert.deepEqual(read(rel).mcpServers["pzzacode-mcp"], entry);
    // The snippet to copy is the same entry.
    assert.deepEqual(JSON.parse(mcpConfigs("/opt/mcp/server.js").frameworks[framework].config).mcpServers["pzzacode-mcp"], entry);
  }

  // Existing settings survive, and the original is backed up exactly once.
  const cursorFile = path.join(home, ".cursor", "mcp.json");
  const withOther = { mcpServers: { other: { command: "other" } } };
  fs.writeFileSync(cursorFile, `${JSON.stringify(withOther)}\n`);
  const merged = installFileEntry("cursor", "/opt/mcp/server.js", home);
  assert.equal(merged.ok, true);
  const after = read(path.join(".cursor", "mcp.json"));
  assert.deepEqual(after.mcpServers.other, { command: "other" });
  assert.deepEqual(after.mcpServers["pzzacode-mcp"], { command: "node", args: ["/opt/mcp/server.js"] });
  const backups = fs.readdirSync(path.join(home, ".cursor")).filter((name) => name.startsWith("mcp.json.pzza-backup-"));
  assert.equal(backups.length, 1);
  assert.equal(fs.readFileSync(path.join(home, ".cursor", backups[0]), "utf8"), `${JSON.stringify(withOther)}\n`);

  fs.writeFileSync(cursorFile, "{ not json");
  const invalid = installFileEntry("cursor", "/opt/mcp/server.js", home);
  assert.equal(invalid.ok, false);
  assert.match(invalid.error, /not valid JSON/);

  assert.equal(installFileEntry("unknown", "/opt/mcp/server.js", home).ok, false);
  assert.equal(installFileEntry("cursor", "", home).ok, false);
});

// A fake agent CLI on a private PATH plus a scripted `run` that mimics the real
// CLIs: claude refuses duplicate names, codex/opencode overwrite in place.
async function cliFixture(t, names) {
  const home = await fs.promises.mkdtemp(path.join(os.tmpdir(), "pzza-mcp-cli-"));
  t.after(() => fs.promises.rm(home, { recursive: true, force: true }));
  const bin = path.join(home, "bin");
  fs.mkdirSync(bin);
  for (const name of names) fs.writeFileSync(path.join(bin, name), "#!/bin/sh\n", { mode: 0o755 });
  const calls = [];
  const servers = new Map();
  const exec = async (cmd, args) => {
    calls.push([path.basename(cmd), ...args]);
    const name = args.includes("-s") ? args[4] : args[2];
    if (args[1] === "remove") return servers.delete(name) ? { ok: true, output: "Removed", error: null } : { ok: false, output: `No MCP server named "${name}"`, error: "Command failed" };
    if (path.basename(cmd) === "claude" && servers.has(name)) return { ok: false, output: `MCP server ${name} already exists in user config`, error: `Command failed: claude ${args.join(" ")}` };
    servers.set(name, args.slice(args.indexOf("--") + 1));
    return { ok: true, output: "Added", error: null };
  };
  return { home, env: { PATH: bin }, exec, calls, servers };
}

test("CLI installs are idempotent, replace stale paths, and report a missing CLI plainly", async (t) => {
  const fx = await cliFixture(t, ["claude", "codex", "opencode"]);
  const options = { exec: fx.exec, home: fx.home, env: fx.env, systemDirs: [], accounts: () => [] };

  assert.equal((await mcpInstall("claude", "/old/mcp/server.js", options)).ok, true);
  // Claude already has a stale entry from a moved app: remove, then add again.
  const moved = await mcpInstall("claude", "/Applications/PzzaCode.app/mcp/server.js", options);
  assert.equal(moved.ok, true);
  assert.deepEqual(fx.servers.get("pzzacode-mcp"), ["node", "/Applications/PzzaCode.app/mcp/server.js"]);
  assert.deepEqual(fx.calls.slice(-2).map((call) => call[2]), ["remove", "add"]);
  assert.deepEqual(fx.calls.at(-2), ["claude", "mcp", "remove", "-s", "user", "pzzacode-mcp"]);

  // A matching user-scope entry is kept without touching the CLI at all.
  fs.writeFileSync(path.join(fx.home, ".claude.json"), JSON.stringify({ mcpServers: { "pzzacode-mcp": { type: "stdio", command: "node", args: ["/same/server.js"], env: {} } } }));
  const before = fx.calls.length;
  assert.deepEqual(await mcpInstall("claude", "/same/server.js", options), { framework: "claude", ok: true, via: "claude mcp add", unchanged: true });
  assert.equal(fx.calls.length, before);

  const { env: agentEnv, home: agentHome, exec, calls } = await cliFixture(t, ["amp", "grok"]);
  for (const agent of ["amp", "grok"]) {
    assert.equal((await mcpInstall(agent, "/same/server.js", { exec, home: agentHome, env: agentEnv, systemDirs: [] })).ok, true);
    assert.deepEqual(calls.at(-1), [agent, "mcp", "add", "pzzacode-mcp", "--", "node", "/same/server.js"]);
  }

  // Codex and OpenCode overwrite natively, so a repeat add simply succeeds.
  for (const framework of ["codex", "opencode"]) {
    assert.equal((await mcpInstall(framework, "/a/server.js", options)).ok, true);
    assert.equal((await mcpInstall(framework, "/b/server.js", options)).ok, true);
    assert.deepEqual(fx.calls.at(-1), [framework, "mcp", "add", "pzzacode-mcp", "--", "node", "/b/server.js"]);
  }

  const missing = await mcpInstall("codex", "/a/server.js", { ...options, env: { PATH: path.join(fx.home, "nowhere") } });
  assert.equal(missing.ok, false);
  assert.equal(missing.missing, true);
  assert.match(missing.error, /Codex is not installed/);
  assert.doesNotMatch(missing.error, /ENOENT/);
});

test("a linked settings file stays a link, and keeps its permissions", async (t) => {
  const home = await fs.promises.mkdtemp(path.join(os.tmpdir(), "pzza-mcp-link-"));
  t.after(() => fs.promises.rm(home, { recursive: true, force: true }));
  const link = path.join(home, ".cursor", "mcp.json");
  const real = path.join(home, "dotfiles", "cursor.json");
  for (const file of [link, real]) fs.mkdirSync(path.dirname(file));
  fs.symlinkSync(real, link);
  const dangling = installFileEntry("cursor", "/opt/mcp/server.js", home);
  assert.equal(dangling.ok, false);
  assert.match(dangling.error, /link to a missing file/);

  fs.writeFileSync(real, '{"theme":"dark"}');
  fs.chmodSync(real, 0o644);
  assert.equal(installFileEntry("cursor", "/opt/mcp/server.js", home).ok, true);
  assert.equal(fs.lstatSync(link).isSymbolicLink(), true);
  assert.equal(fs.statSync(real).mode & 0o777, 0o644);
  assert.deepEqual(JSON.parse(fs.readFileSync(real, "utf8")), { theme: "dark", mcpServers: { "pzzacode-mcp": { command: "node", args: ["/opt/mcp/server.js"] } } });
  // The copy of the old settings stays out of the linked folder.
  assert.deepEqual(fs.readdirSync(path.dirname(real)), ["cursor.json"]);
});

test("an empty settings file is filled in", async (t) => {
  const home = await fs.promises.mkdtemp(path.join(os.tmpdir(), "pzza-mcp-empty-"));
  t.after(() => fs.promises.rm(home, { recursive: true, force: true }));
  fs.mkdirSync(path.join(home, ".gemini"));
  fs.writeFileSync(path.join(home, ".gemini", "settings.json"), "\n");
  assert.equal(installFileEntry("gemini", "/opt/mcp/server.js", home).ok, true);
});

test("every account of an agent gets the server, and a failure names its account", async (t) => {
  const { home, env } = await cliFixture(t, ["claude", "codex"]);
  const seen = [];
  const exec = async (cmd, args, options) => {
    const { CLAUDE_CONFIG_DIR, CODEX_HOME } = options.env;
    seen.push([path.basename(cmd), CLAUDE_CONFIG_DIR ?? CODEX_HOME ?? null]);
    return CODEX_HOME ? { ok: false, output: "not writable", error: "Command failed" } : { ok: true, output: "Added", error: null };
  };
  const account = (provider, name) => ({ provider, dir: path.join(home, name), label: name.slice(1) });
  const accounts = () => [account("claude", ".claude"), account("claude", ".claude-second"), account("codex", ".codex"), account("codex", ".codex-second")];
  const options = { exec, home, env, systemDirs: [], accounts };

  assert.equal((await mcpInstall("claude", "/opt/mcp/server.js", options)).ok, true);
  assert.deepEqual(seen, [["claude", null], ["claude", path.join(home, ".claude-second")]]);

  // Started from a shell of the second account: that one and the standard one.
  seen.length = 0;
  await mcpInstall("claude", "/opt/mcp/server.js", { ...options, env: { ...env, CLAUDE_CONFIG_DIR: path.join(home, ".claude-second") } });
  assert.deepEqual(seen, [["claude", path.join(home, ".claude-second")], ["claude", null]]);

  const failed = await mcpInstall("codex", "/opt/mcp/server.js", options);
  assert.equal(failed.ok, false);
  assert.equal(failed.error, "codex-second: not writable");
});

test("CLI resolution finds installs outside the inherited PATH", async (t) => {
  const home = await fs.promises.mkdtemp(path.join(os.tmpdir(), "pzza-mcp-resolve-"));
  t.after(() => fs.promises.rm(home, { recursive: true, force: true }));
  const local = path.join(home, ".local", "bin");
  fs.mkdirSync(local, { recursive: true });
  fs.writeFileSync(path.join(local, "claude"), "#!/bin/sh\n", { mode: 0o755 });
  fs.writeFileSync(path.join(local, "codex"), "not executable", { mode: 0o644 });
  assert.equal(resolveCli("claude", { home, env: { PATH: "/usr/bin" }, systemDirs: [] }), path.join(local, "claude"));
  assert.equal(resolveCli("codex", { home, env: { PATH: local }, systemDirs: [] }), null);
});
