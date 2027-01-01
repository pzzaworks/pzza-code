import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { extensionsProbe, updateExtensions } from "../lib/agent-extensions.js";
import { probeScript } from "../lib/device-remote.js";

// A home folder of its own; the probe runs as it does on another device.
function home() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pzza-extensions-")));
  const write = (name, value) => { const file = path.join(root, name); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value)); };
  const env = { PATH: process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: "1" };
  const look = (bots, updateMs = 0) => JSON.parse(execFileSync(process.execPath, ["-e", probeScript(extensionsProbe, { bots, updateMs }, { update: updateExtensions })], { env, encoding: "utf8" })).result;
  const git = (folder, ...args) => execFileSync("git", ["-C", path.join(root, folder), "-c", "user.name=Dev", "-c", "user.email=dev@example.com", ...args], { env, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  return { root, write, look, git, env, remove: () => fs.rmSync(root, { recursive: true, force: true }) };
}
const bot = (agent, extra = {}) => ({ id: agent, agent, account: null, cwd: "~/project", ...extra });

test("a mark changes with plugins, skills and MCP servers, and with nothing else", () => {
  const at = home();
  try {
    at.write("project/readme.md", "x");
    const mark = (item = bot("claude")) => at.look([item])[item.id];
    let last = mark();
    assert.match(last, /^[0-9a-f]{64}$/);
    const moves = (what, change, item) => { const before = mark(item); change(); const after = mark(item); assert.notEqual(after, before, what); last = after; };
    const stays = (what, change, item) => { const before = mark(item); change(); assert.equal(mark(item), before, what); };
    moves("an MCP server", () => at.write(".claude.json", { mcpServers: { notes: { command: "notes", env: { TOKEN: "secret" } } } }));
    stays("its usage count", () => at.write(".claude.json", { numStartups: 4, mcpServers: { notes: { command: "notes", env: { TOKEN: "secret" } } } }));
    moves("the project's servers", () => at.write("project/.mcp.json", { mcpServers: {} }));
    moves("a skill", () => at.write(".claude/skills/deploy/SKILL.md", "one"));
    stays("the same skill written again", () => at.write(".claude/skills/deploy/SKILL.md", "one"));
    moves("a skill's text", () => at.write(".claude/skills/deploy/SKILL.md", "two"));
    moves("a plugin's version", () => at.write(".claude/plugins/installed_plugins.json", { plugins: { "a@shop": [{ scope: "user", version: "1", lastUpdated: "x" }] } }));
    stays("when it was looked at", () => at.write(".claude/plugins/installed_plugins.json", { plugins: { "a@shop": [{ scope: "user", version: "1", lastUpdated: "y" }] } }));
    at.write("shop/hooks/check.mjs", "one");
    moves("where its marketplace is", () => at.write(".claude/plugins/known_marketplaces.json", { shop: { source: { source: "directory", path: path.join(at.root, "shop") } } }));
    moves("a file of a plugin that runs from its folder", () => at.write("shop/hooks/check.mjs", "two"));
    stays("another account's skills", () => at.write(".claude-two/skills/a/SKILL.md", "one"));
    moves("its own account's", () => at.write(".claude-two/skills/a/SKILL.md", "two"), bot("claude", { account: path.join(at.root, ".claude-two") }));
    moves("a server in TOML", () => at.write(".codex/config.toml", 'model = "a"\n[mcp_servers.notes]\ncommand = "notes"\n'), bot("codex"));
    stays("the model beside it", () => at.write(".codex/config.toml", 'model = "b"\n[mcp_servers.notes]\ncommand = "notes"\n[projects."/x"]\ntrust_level = "trusted"\n'), bot("codex"));
    moves("a plugin of another agent", () => at.write(".config/opencode/opencode.json", { plugin: ["a"] }), bot("opencode"));
    moves("a shared skill, for every agent", () => at.write(".agents/skills/a/SKILL.md", "one"), bot("copilot"));
    assert.ok(last);
  } finally { at.remove(); }
});

test("checkouts that hold skills are brought up to date, unless something was changed in them", async () => {
  const at = home();
  try {
    for (const name of ["clean", "changed"]) {
      at.write(`origin/${name}/SKILL.md`, "one");
      at.git(`origin/${name}`, "init", "-q", "-b", "main"); at.git(`origin/${name}`, "add", "."); at.git(`origin/${name}`, "commit", "-qm", "One");
      fs.mkdirSync(path.join(at.root, ".claude/skills"), { recursive: true });
      at.git(".claude/skills", "clone", "-q", path.join(at.root, "origin", name), name);
      at.write(`origin/${name}/SKILL.md`, "two"); at.git(`origin/${name}`, "commit", "-qam", "Two");
    }
    at.write(".claude/skills/changed/SKILL.md", "mine");
    const log = path.join(at.root, ".cache/pzzacode/extensions.log"), stamp = path.join(at.root, ".cache/pzzacode/extensions-updated");
    const skill = (name) => fs.readFileSync(path.join(at.root, ".claude/skills", name, "SKILL.md"), "utf8");
    at.look([bot("gemini", { id: "g" }), bot("claude")], 3600000);
    for (let wait = 0; wait < 150 && !fs.existsSync(log); wait++) await new Promise(resolve => setTimeout(resolve, 100));
    assert.deepEqual([skill("clean"), skill("changed")], ["two", "mine"]);
    assert.match(fs.readFileSync(log, "utf8"), /^ok {2}clean$/m);
    const { mtimeMs } = fs.statSync(stamp);
    at.look([bot("claude")], 3600000);
    assert.equal(fs.statSync(stamp).mtimeMs, mtimeMs, "not again within the hour");
  } finally { at.remove(); }
});

test("each agent updates what it installed, and what was turned off stays as it is", async () => {
  const at = home();
  try {
    const said = path.join(at.root, "said.txt");
    for (const name of ["claude", "codex", "opencode"]) { at.write(`bin/${name}`, `#!/bin/sh\necho "${name} $CLAUDE_CONFIG_DIR$CODEX_HOME $*" >> "${said}"\n`); fs.chmodSync(path.join(at.root, "bin", name), 0o755); }
    at.write(".claude/plugins/known_marketplaces.json", { shop: { source: { source: "github" } }, held: { source: { source: "github" }, autoUpdate: false }, mine: { source: { source: "directory", path: "/nowhere" } }, kept: { source: { source: "github" } } });
    at.write(".claude/settings.json", { extraKnownMarketplaces: { kept: { autoUpdate: false } } });
    at.write(".claude/plugins/installed_plugins.json", { plugins: { "a@shop": [{ scope: "user" }], "b@held": [{ scope: "user" }], "c@mine": [{ scope: "user" }], "d@shop": [{ scope: "project" }], "e@kept": [{ scope: "user" }] } });
    const agents = [{ agent: "claude", account: null, root: path.join(at.root, ".claude") }, { agent: "codex", account: "/accounts/codex", root: "/accounts/codex" }, { agent: "opencode", account: null, root: at.root }, { agent: "goose", account: null, root: at.root }];
    const log = path.join(at.root, "log.txt");
    execFileSync(process.execPath, ["-e", `(${updateExtensions})(${JSON.stringify({ agents, checkouts: [], log })})`], { env: { ...at.env, PATH: `${path.join(at.root, "bin")}:/usr/bin:/bin` } });
    assert.deepEqual(fs.readFileSync(said, "utf8").trim().split("\n"), ["claude  plugin marketplace update shop", "claude  plugin update a@shop --scope user", "codex /accounts/codex plugin marketplace upgrade", "opencode  plugin update"]);
    assert.equal(fs.readFileSync(log, "utf8").match(/^ok/gm).length, 4);
  } finally { at.remove(); }
});
