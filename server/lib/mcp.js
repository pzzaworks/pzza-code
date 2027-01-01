// Wiring the pzzacode-mcp MCP server into agent frameworks: the per-framework
// config snippets, and the automatic install - through the framework CLI where
// one exists, otherwise by merging the entry straight into the client's
// config file (with a private backup of the original).
import { run } from "./shell.js";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { sessionAgent } from "./session-agents.js";
import { listAccounts } from "./accounts.js";

// Per-framework config snippets for adding the pzzacode-mcp MCP server. The
// server always talks to the agent of the device it runs on; an app window on
// another device reaches that agent itself (app-control-remote.js).
export function mcpConfigs(mcpPath) {
  const jsonEntry = { command: "node", args: [mcpPath] };
  const jsonBlock = (root, entry = jsonEntry) => JSON.stringify({ [root]: { "pzzacode-mcp": entry } }, null, 2);
  const tomlBlock = `[mcp_servers.pzzacode-mcp]\ncommand = "node"\nargs = [${JSON.stringify(mcpPath)}]`;
  return {
    frameworks: {
      claude: { label: "Claude Code", cli: true, config: jsonBlock("mcpServers") },
      codex: {
        label: "Codex",
        cli: true,
        config: tomlBlock,
      },
      opencode: {
        label: "OpenCode",
        cli: true,
        config: JSON.stringify(
          { mcp: { "pzzacode-mcp": { type: "local", command: ["node", mcpPath] } } },
          null,
          2,
        ),
      },
      amp: { label: "Amp", cli: true, config: jsonBlock("amp.mcpServers") },
      grok: { label: "Grok Build", cli: true, config: tomlBlock },
      gemini: { label: "Gemini CLI", cli: false, config: jsonBlock("mcpServers") },
      copilot: { label: "GitHub Copilot CLI", cli: false, config: jsonBlock("mcpServers", FILE_FRAMEWORKS.copilot.entry(mcpPath)) },
      qwen: { label: "Qwen Code", cli: false, config: jsonBlock("mcpServers") },
      droid: { label: "Factory Droid", cli: false, config: jsonBlock("mcpServers", FILE_FRAMEWORKS.droid.entry(mcpPath)) },
      kimi: { label: "Kimi Code", cli: false, config: jsonBlock("mcpServers") },
      kiro: { label: "Kiro CLI", cli: false, config: jsonBlock("mcpServers") },
      cline: { label: "Cline", cli: false, config: jsonBlock("mcpServers") },
      auggie: { label: "Auggie", cli: false, config: jsonBlock("mcpServers") },
      cursor: { label: "Cursor", cli: false, config: jsonBlock("mcpServers") },
      windsurf: { label: "Windsurf", cli: false, config: jsonBlock("mcpServers") },
      zed: {
        label: "Zed",
        cli: false,
        config: JSON.stringify(
          { context_servers: { "pzzacode-mcp": jsonEntry } },
          null,
          2,
        ),
      },
    },
  };
}

// Agent CLIs install outside the PATH a Finder-launched app inherits (the
// native Claude installer uses ~/.local/bin, OpenCode ~/.opencode/bin), so
// look in PATH first and then in each CLI's well-known install locations.
// Returns null when the CLI is not installed, so callers can say so plainly
// instead of surfacing a raw `spawn ENOENT`.
const CLI_LOCATIONS = {
  claude: (home) => [path.join(home, ".local", "bin"), path.join(home, ".claude", "local")],
  codex: () => [],
  opencode: (home) => [path.join(home, ".opencode", "bin")],
};

const SYSTEM_BIN_DIRS = ["/opt/homebrew/bin", "/usr/local/bin"];

export function resolveCli(name, { home = os.homedir(), env = process.env, systemDirs = SYSTEM_BIN_DIRS } = {}) {
  const extra = CLI_LOCATIONS[name]?.(home) ?? (sessionAgent(name)?.installDirs ?? []).map((dir) => path.join(home, dir));
  const pathDirs = String(env.PATH || "").split(path.delimiter).filter((dir) => path.isAbsolute(dir));
  for (const dir of [...pathDirs, ...extra, ...systemDirs]) {
    const candidate = path.join(dir, name);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {
      /* try the next location */
    }
  }
  return null;
}

const CLI_LABELS = { claude: "Claude Code", codex: "Codex", opencode: "OpenCode", amp: "Amp", grok: "Grok Build" };

// The user-scope entry `claude mcp add -s user` writes: top-level mcpServers
// in ~/.claude.json, or in $CLAUDE_CONFIG_DIR/.claude.json when that is set.
// Read-only and best effort - an unreadable file just means "not known", and
// the add below still settles the real state through the CLI.
function claudeUserEntry(home, env) {
  const file = path.join(env.CLAUDE_CONFIG_DIR || home, ".claude.json");
  try {
    const servers = JSON.parse(fs.readFileSync(file, "utf8"))?.mcpServers;
    return servers && typeof servers === "object" ? servers["pzzacode-mcp"] ?? null : null;
  } catch {
    return null;
  }
}

function sameStdioEntry(entry, mcpPath) {
  return Boolean(entry) && (entry.type === undefined || entry.type === "stdio") && entry.command === "node"
    && Array.isArray(entry.args) && entry.args.length === 1 && entry.args[0] === mcpPath
    && (!entry.env || Object.keys(entry.env).length === 0);
}

// Prefer the CLI's own explanation (stderr) over execFile's "Command failed:
// <argv>" wrapper, which only repeats the command line.
function cliResult(framework, via, result) {
  if (result.ok) return { framework, ok: true, output: result.output, via };
  return { framework, ok: false, output: result.output, error: result.output || result.error || `${via} failed`, via };
}

// Each account of these two keeps its own server list, in the folder this variable names.
const ACCOUNT_VARIABLE = { claude: "CLAUDE_CONFIG_DIR", codex: "CODEX_HOME" };

// The environments to add the server in: this process's own, then one for every other account on the device.
function accountEnvironments(framework, { home, env, accounts }) {
  const variable = ACCOUNT_VARIABLE[framework];
  if (!variable) return [{ env }];
  const standard = path.join(home, `.${framework}`);
  const own = path.resolve(env[variable] || standard);
  return [{ env }, ...accounts().filter(({ provider, dir }) => provider === framework && path.resolve(dir) !== own).map(({ dir, label }) => {
    const other = { ...env, [variable]: dir };
    if (path.resolve(dir) === standard) delete other[variable];
    return { env: other, label };
  })];
}

export async function mcpInstall(framework, mcpPath, { exec = run, home = os.homedir(), env = process.env, systemDirs, accounts = listAccounts } = {}) {
  const results = [];
  for (const account of accountEnvironments(framework, { home, env, accounts })) {
    const result = await installFor(framework, mcpPath, { exec, home, env: account.env, systemDirs });
    if (result.missing) return result;
    results.push(result.ok || !account.label ? result : { ...result, error: `${account.label}: ${result.error}` });
  }
  return results.find((result) => !result.ok) ?? results.find((result) => !result.unchanged) ?? results[0];
}

async function installFor(framework, mcpPath, { exec, home, env, systemDirs }) {
  if (Object.hasOwn(CLI_LABELS, framework)) {
    const via = `${framework} mcp add`;
    const cli = resolveCli(framework, { home, env, systemDirs });
    if (!cli) return { framework, ok: false, missing: true, via, error: `${CLI_LABELS[framework]} is not installed on this device (\`${framework}\` was not found).` };
    const add = () => exec(cli, framework === "claude"
      ? ["mcp", "add", "-s", "user", "pzzacode-mcp", "--", "node", mcpPath]
      : ["mcp", "add", "pzzacode-mcp", "--", "node", mcpPath], { env });
    if (framework !== "claude") {
      // `codex mcp add` and `opencode mcp add` overwrite an existing entry of
      // the same name, so a repeat or moved-app install is already idempotent.
      // Should another CLI refuse, its own explanation is what the user sees.
      return cliResult(framework, via, await add());
    }
    // `claude mcp add` refuses to overwrite ("already exists in user config")
    // and has no force flag: keep a matching entry, and replace a stale one
    // (app moved, older install path) with remove + add in the user scope.
    if (sameStdioEntry(claudeUserEntry(home, env), mcpPath)) return { framework, ok: true, via, unchanged: true };
    let result = await add();
    if (!result.ok && /already exists/i.test(result.output)) {
      const removed = await exec(cli, ["mcp", "remove", "-s", "user", "pzzacode-mcp"], { env });
      if (!removed.ok) return cliResult(framework, via, removed);
      result = await add();
    }
    return cliResult(framework, via, result);
  }
  if (Object.hasOwn(FILE_FRAMEWORKS, framework)) {
    return installFileEntry(framework, mcpPath, home);
  }
  return { framework, ok: false, manual: true, error: "no installer - copy the config into your settings" };
}

// Frameworks without an `mcp add` CLI: merge the server entry directly into
// the client's JSON config file. Existing settings are preserved, the
// original is backed up next to the file, and writes are atomic.
const FILE_FRAMEWORKS = {
  gemini: { rel: path.join(".gemini", "settings.json"), keys: ["mcpServers"], entry: (mcpPath) => ({ command: "node", args: [mcpPath] }) },
  copilot: { rel: path.join(".copilot", "mcp-config.json"), keys: ["mcpServers"], entry: (mcpPath) => ({ type: "local", command: "node", args: [mcpPath], tools: ["*"] }) },
  qwen: { rel: path.join(".qwen", "settings.json"), keys: ["mcpServers"], entry: (mcpPath) => ({ command: "node", args: [mcpPath] }) },
  droid: { rel: path.join(".factory", "mcp.json"), keys: ["mcpServers"], entry: (mcpPath) => ({ type: "stdio", command: "node", args: [mcpPath] }) },
  kimi: { rel: path.join(".kimi-code", "mcp.json"), keys: ["mcpServers"], entry: (mcpPath) => ({ command: "node", args: [mcpPath] }) },
  kiro: { rel: path.join(".kiro", "settings", "mcp.json"), keys: ["mcpServers"], entry: (mcpPath) => ({ command: "node", args: [mcpPath] }) },
  cline: { rel: path.join(".cline", "data", "settings", "cline_mcp_settings.json"), keys: ["mcpServers"], entry: (mcpPath) => ({ command: "node", args: [mcpPath] }) },
  auggie: { rel: path.join(".augment", "settings.json"), keys: ["mcpServers"], entry: (mcpPath) => ({ command: "node", args: [mcpPath] }) },
  cursor: { rel: path.join(".cursor", "mcp.json"), keys: ["mcpServers"], entry: (mcpPath) => ({ command: "node", args: [mcpPath] }) },
  windsurf: { rel: path.join(".codeium", "windsurf", "mcp_config.json"), keys: ["mcpServers"], entry: (mcpPath) => ({ command: "node", args: [mcpPath] }) },
  zed: { rel: path.join(".config", "zed", "settings.json"), keys: ["context_servers"], entry: (mcpPath) => ({ command: "node", args: [mcpPath] }) },
};

export function installFileEntry(framework, mcpPath, home = os.homedir()) {
  const spec = FILE_FRAMEWORKS[framework];
  if (!spec) return { framework, ok: false, manual: true, error: "no installer - copy the config into your settings" };
  if (typeof mcpPath !== "string" || !mcpPath || /[\0-\x1f\x7f]/.test(mcpPath)) {
    return { framework, ok: false, manual: true, error: "invalid MCP script path" };
  }
  try {
    const file = path.join(home, spec.rel);
    if (path.relative(home, file).startsWith("..") || path.isAbsolute(spec.rel)) {
      return { framework, ok: false, manual: true, error: "invalid client configuration location" };
    }
    let config = {};
    let original = null;
    // The settings may be a link (into a dotfiles repository, say): the file it leads to is the one to change.
    let target = file;
    let mode = 0o600;
    if (fs.lstatSync(file, { throwIfNoEntry: false })) {
      if (!fs.existsSync(file)) return { framework, ok: false, manual: true, error: `${spec.rel} is a link to a missing file - copy the config manually` };
      target = fs.realpathSync(file);
      mode = fs.statSync(target).mode & 0o777;
      original = fs.readFileSync(target, "utf8");
      let parsed;
      try {
        parsed = original.trim() ? JSON.parse(original) : {};
      } catch {
        parsed = null;
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return { framework, ok: false, manual: true, error: `existing ${spec.rel} is not valid JSON - copy the config manually` };
      }
      config = parsed;
    }
    let node = config;
    for (const key of spec.keys) {
      if (node[key] === undefined) node[key] = {};
      if (!node[key] || typeof node[key] !== "object" || Array.isArray(node[key])) {
        return { framework, ok: false, manual: true, error: `existing ${spec.rel} has an incompatible section - copy the config manually` };
      }
      node = node[key];
    }
    const wanted = spec.entry(mcpPath);
    if (node["pzzacode-mcp"] !== undefined && JSON.stringify(node["pzzacode-mcp"]) === JSON.stringify(wanted)) {
      return { framework, ok: true, via: spec.rel, unchanged: true };
    }
    node["pzzacode-mcp"] = wanted;
    const content = `${JSON.stringify(config, null, 2)}\n`;
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    if (original !== null) {
      const backup = `${file}.pzza-backup-${crypto.createHash("sha256").update(original).digest("hex").slice(0, 8)}`;
      try {
        fs.writeFileSync(backup, original, { flag: "wx", mode: 0o600 });
      } catch (error) {
        if (error?.code !== "EEXIST") throw error;
        if (fs.readFileSync(backup, "utf8") !== original) {
          return { framework, ok: false, manual: true, error: "existing configuration backup looks unsafe - copy the config manually" };
        }
      }
    }
    const temporary = `${target}.pzza-tmp-${process.pid}`;
    fs.writeFileSync(temporary, content, { mode });
    fs.renameSync(temporary, target);
    return { framework, ok: true, via: spec.rel };
  } catch (error) {
    const message = error instanceof Error ? error.message : "could not write the client configuration";
    return { framework, ok: false, manual: true, error: message };
  }
}
