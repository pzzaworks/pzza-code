// The plugins, skills and MCP servers of the bots' agents. An agent reads them
// when it starts, so a bot that keeps its session would go on with old ones.
// Every look at a device answers with one mark per bot, which changes when any
// of them does (bots.js then opens its conversation again), and has the device
// bring them up to date by itself every so often, away from the look.
import { runDeviceProbe } from "./device-remote.js";

/** How often a device brings the extensions of its bots' agents up to date. */
export const EXTENSIONS_UPDATE_MS = 60 * 60000;

/**
 * One mark per bot, by its id, of what its agent loads at its start. `bots`
 * holds { id, agent, account, cwd }. With `updateMs`, extensions last brought
 * up to date longer ago than that are, by a process of their own. Settings can
 * hold keys, so only hashes leave the device. Self-contained: it runs under
 * `node -e` on other devices.
 */
export async function extensionsProbe({ bots, updateMs }, { update }) {
  const [fs, path, os, crypto, child] = await Promise.all(["node:fs/promises", "node:path", "node:os", "node:crypto", "node:child_process"].map(name => import(name)));
  const home = os.homedir();
  const at = (...parts) => path.join(home, ...parts);
  const place = (value) => (value === "~" || value.startsWith("~/") ? path.join(home, value.slice(1)) : value);
  const text = (file) => fs.readFile(file, "utf8").catch(() => null);
  const json = async (file) => { try { return JSON.parse(await fs.readFile(file, "utf8")); } catch { return null; } };
  const pick = (value, keys) => keys.map(key => value?.[key] ?? null);

  // Files by what they hold, so one that is only written again changes nothing.
  const SKIP = new Set([".git", ".in_use", "node_modules", ".DS_Store", "__pycache__", ".venv"]);
  const FILES = 4000, FILE_BYTES = 256 * 1024;
  async function tree(root) {
    const found = [], seen = new Set();
    async function walk(folder, name, depth) {
      const real = await fs.realpath(folder).catch(() => null);
      if (!real || seen.has(real) || depth > 8) return;
      seen.add(real);
      const names = await fs.readdir(real).catch(() => []);
      for (const entry of names.sort()) {
        if (SKIP.has(entry) || found.length >= FILES) continue;
        const file = path.join(real, entry);
        const stat = await fs.stat(file).catch(() => null);
        if (stat?.isDirectory()) await walk(file, `${name}/${entry}`, depth + 1);
        else if (stat?.isFile()) found.push([`${name}/${entry}`, stat.size, stat.size <= FILE_BYTES ? crypto.createHash("sha256").update(await fs.readFile(file).catch(() => "")).digest("base64") : stat.mtimeMs]);
      }
    }
    await walk(root, "", 0);
    return found;
  }
  // The tables of a TOML file that are about extensions; the rest is rewritten as the agent is used.
  const tables = (toml) => {
    let on = false;
    return (toml ?? "").split("\n").filter(line => {
      const head = line.match(/^\s*\[+\s*"?([\w-]+)/);
      if (head) on = ["mcp_servers", "plugins", "marketplaces", "skills"].includes(head[1]);
      return on && line.trim() !== "";
    });
  };

  const folders = new Map();
  const checkouts = new Set();
  async function skills(folder) {
    checkouts.add(folder);
    for (const name of await fs.readdir(folder).catch(() => [])) checkouts.add(path.join(folder, name));
    return tree(folder);
  }

  async function claude(root, account, cwd) {
    const [settings, own, project, installed, known] = await Promise.all([
      json(path.join(root, "settings.json")), json(account ? path.join(root, ".claude.json") : at(".claude.json")), json(path.join(cwd, ".claude", "settings.json")),
      json(path.join(root, "plugins", "installed_plugins.json")), json(path.join(root, "plugins", "known_marketplaces.json")),
    ]);
    const KEYS = ["enabledPlugins", "extraKnownMarketplaces", "hooks"];
    const plugins = Object.entries(installed?.plugins ?? {}).map(([id, entries]) => [id, [entries].flat().map(entry => pick(entry, ["scope", "version", "gitCommitSha", "installPath"]))]);
    // A plugin of a marketplace that is a folder runs from that folder, whatever its version says.
    const local = [];
    for (const name of new Set(plugins.map(([id]) => id.split("@").at(-1)))) {
      const source = known?.[name]?.source;
      if (source?.source !== "directory" || typeof source.path !== "string") continue;
      checkouts.add(source.path);
      local.push(await tree(source.path));
    }
    return [pick(settings, KEYS), pick(project, KEYS), own?.mcpServers ?? null, pick(own?.projects?.[cwd], ["mcpServers", "enabledMcpjsonServers", "disabledMcpjsonServers"]), plugins, local,
      await skills(path.join(root, "skills")), await skills(path.join(cwd, ".claude", "skills")),
      ...await Promise.all([root, path.join(cwd, ".claude")].flatMap(base => ["agents", "commands"].map(name => tree(path.join(base, name)))))];
  }
  const geminiLike = (name) => async (root, account, cwd) => [(await json(at(name, "settings.json")))?.mcpServers ?? null, (await json(path.join(cwd, name, "settings.json")))?.mcpServers ?? null,
    await tree(at(name, "extensions")), await skills(at(name, "skills")), await skills(path.join(cwd, name, "skills"))];
  const openCodeLike = (name) => async (root, account, cwd) => [await tree(at(".config", name)), await text(at(".cache", name, "package.json")), await tree(path.join(cwd, `.${name}`)),
    await text(path.join(cwd, `${name}.json`)), await text(path.join(cwd, `${name}.jsonc`))];
  const READ = {
    claude,
    codex: async (root, account, cwd) => [tables(await text(path.join(root, "config.toml"))), tables(await text(path.join(cwd, ".codex", "config.toml"))), await tree(path.join(root, "plugins")), await skills(path.join(root, "skills"))],
    opencode: openCodeLike("opencode"), kilo: openCodeLike("kilo"), gemini: geminiLike(".gemini"), qwen: geminiLike(".qwen"),
    cline: async () => [await text(at(".cline", "data", "settings", "cline_mcp_settings.json")), await skills(at(".cline", "skills"))],
    kiro: async (root, account, cwd) => [await text(at(".kiro", "settings", "mcp.json")), await text(path.join(cwd, ".kiro", "settings", "mcp.json")), await skills(at(".kiro", "skills"))],
    goose: async () => [await text(at(".config", "goose", "config.yaml"))],
    crush: async (root, account, cwd) => [await text(at(".config", "crush", "crush.json")), await text(path.join(cwd, "crush.json")), await text(path.join(cwd, ".crush.json")), await skills(at(".config", "crush", "skills"))],
    pi: async (root, account, cwd) => [pick(await json(at(".pi", "agent", "settings.json")), ["packages", "extensions", "skills"]), await tree(at(".pi", "agent", "extensions")), await skills(at(".pi", "agent", "skills")), await tree(path.join(cwd, ".pi"))],
  };

  const marks = {};
  for (const bot of bots) {
    const cwd = place(bot.cwd || "~");
    const account = bot.account ? place(bot.account) : null;
    const root = account ?? at(bot.agent === "codex" ? ".codex" : ".claude");
    const shared = [await skills(at(".agents", "skills")), await skills(path.join(cwd, ".agents", "skills")), await text(path.join(cwd, ".mcp.json"))];
    marks[bot.id] = crypto.createHash("sha256").update(JSON.stringify([shared, await READ[bot.agent]?.(root, account, cwd) ?? null])).digest("hex");
    folders.set(`${bot.agent}\t${account ?? ""}`, { agent: bot.agent, account, root });
  }

  if (updateMs && bots.length) {
    const folder = at(".cache", "pzzacode");
    const stamp = path.join(folder, "extensions-updated");
    const last = await fs.stat(stamp).then(stat => stat.mtimeMs, () => 0);
    if (Date.now() - last >= updateMs) {
      await fs.mkdir(folder, { recursive: true });
      // Written first, so two that look at the same time do not both start it.
      await fs.writeFile(stamp, "");
      const work = JSON.stringify({ agents: [...folders.values()], checkouts: [...checkouts], log: path.join(folder, "extensions.log") });
      const env = { ...process.env };
      delete env.ELECTRON_RUN_AS_NODE;
      const run = child.spawn(process.execPath, ["-e", `(${update})(${work})`], { cwd: home, env, detached: true, stdio: "ignore" });
      run.on("error", () => {});
      run.unref();
    }
  }
  return marks;
}

/**
 * Brings them up to date, one thing after the other: Git checkouts that hold
 * skills or a marketplace, as long as nothing was changed in them, and then
 * what each agent installed, with the agent's own command. Nobody is there to
 * answer, so whatever would ask is left as it is: a plugin whose install
 * command changed, or a login. Runs by itself under `node -e`.
 */
export async function updateExtensions({ agents, checkouts, log }) {
  const [fs, path, os, child] = await Promise.all(["node:fs/promises", "node:path", "node:os", "node:child_process"].map(name => import(name)));
  const home = os.homedir();
  const more = [path.dirname(process.execPath), ...[".local/bin", ".bun/bin", ".opencode/bin", ".npm-global/bin"].map(name => path.join(home, name)), "/opt/homebrew/bin", "/usr/local/bin"];
  const base = { ...process.env, PATH: [process.env.PATH, ...more].filter(Boolean).join(path.delimiter), GIT_TERMINAL_PROMPT: "0", GIT_SSH_COMMAND: "ssh -o BatchMode=yes -o ConnectTimeout=10", CI: "1" };
  const lines = [];
  const run = (command, args, { env = {}, cwd = home } = {}) => new Promise(resolve => {
    child.execFile(command, args, { cwd, env: { ...base, ...env }, timeout: 120000, maxBuffer: 4 * 1024 * 1024 }, (error, stdout) => resolve({ ok: !error, missing: error?.code === "ENOENT", out: String(stdout ?? "").trim() })).stdin?.end();
  });
  const note = (name, result) => { if (!result.missing) lines.push(`${result.ok ? "ok" : "failed"}  ${name}`); };
  const json = async (file) => { try { return JSON.parse(await fs.readFile(file, "utf8")); } catch { return null; } };

  const pulled = new Set();
  for (const folder of checkouts) {
    const real = await fs.realpath(folder).catch(() => null);
    if (!real || pulled.has(real) || !(await fs.stat(path.join(real, ".git")).catch(() => null))) continue;
    pulled.add(real);
    const git = (...args) => run("git", ["-C", real, ...args]);
    const clean = await git("status", "--porcelain", "--untracked-files=no");
    if (!clean.ok || clean.out || !(await git("rev-parse", "--abbrev-ref", "@{upstream}")).ok) continue;
    note(path.basename(real), await git("pull", "--quiet", "--ff-only"));
  }

  const UPDATE = { codex: ["plugin", "marketplace", "upgrade"], opencode: ["plugin", "update"], gemini: ["extensions", "update", "--all"], qwen: ["extensions", "update", "--all"] };
  for (const { agent, account, root } of agents) {
    if (agent === "claude") {
      const env = account ? { CLAUDE_CONFIG_DIR: account } : {};
      const known = await json(path.join(root, "plugins", "known_marketplaces.json")) ?? {};
      const installed = await json(path.join(root, "plugins", "installed_plugins.json"));
      const named = (await json(path.join(root, "settings.json")))?.extraKnownMarketplaces ?? {};
      // Turned off for a marketplace in the agent itself stays off; one that is a folder is never copied.
      const remote = (name) => known[name] && known[name].source?.source !== "directory" && known[name].autoUpdate !== false && named[name]?.autoUpdate !== false;
      const ids = Object.entries(installed?.plugins ?? {}).filter(([id, entries]) => remote(id.split("@").at(-1)) && [entries].flat().some(entry => entry?.scope === "user")).map(([id]) => id);
      for (const name of new Set(ids.map(id => id.split("@").at(-1)))) note(`claude ${name}`, await run("claude", ["plugin", "marketplace", "update", name], { env }));
      for (const id of ids) note(`claude ${id}`, await run("claude", ["plugin", "update", id, "--scope", "user"], { env }));
    } else if (UPDATE[agent]) note(`${agent} plugins`, await run(agent, UPDATE[agent], { env: agent === "codex" && account ? { CODEX_HOME: account } : {} }));
  }
  await fs.writeFile(log, `${new Date().toISOString()}\n${lines.join("\n")}\n`).catch(() => {});
}

/** The marks of a device's bots, by bot id; see extensionsProbe. */
export function readExtensions(host, bots, updateMs = 0, run = runDeviceProbe) {
  const list = bots.map(bot => ({ id: bot.id, agent: bot.agent.id, account: bot.agent.account ?? null, cwd: bot.cwd }));
  return run(host, extensionsProbe, { bots: list, updateMs }, { update: updateExtensions }, { timeout: 20000 });
}
