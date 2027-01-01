// Bringing the plugins, skills and MCP servers of a bot's agent to the device
// the bot moves to. Both devices say what they have, and only what the new one
// lacks goes there: nothing it has is replaced or removed.
//
// - Skills, agents, commands and extensions that are folders or files are
//   copied as they are.
// - Plugins are installed there by the agent's own command, from the same
//   marketplace.
// - MCP servers are added to the agent's settings there. One whose settings
//   hold a key never leaves its device; it is only named, for the user to add.
import { runDeviceProbe } from "./device-remote.js";
import { pipeScripts, senderFailed } from "./session-scripts.js";

const FOLDERS_BYTES = 256 * 1024 * 1024;
const LIST_MS = 20000, INSTALL_MS = 5 * 60000;

/**
 * Whether the settings of an MCP server hold a key: any fixed value under a
 * name such as TOKEN, any in its environment or headers that is not plainly a
 * word, a number or a path, and whatever looks like one in the rest. A name
 * that is only filled in on the device (${TOKEN}) is none. Self-contained.
 */
export function holdsKey(config) {
  const filledIn = (text) => /^(Bearer\s+)?(\$\{?[A-Za-z_]\w*(:-)?\}?|\{env:\w+\})$/i.test(text);
  const plain = (text) => text === "" || filledIn(text) || /^(true|false|\d{1,6}|[a-z]{1,12})$/i.test(text) || /^(~|\{HOME\})?\/[\w./ @-]*$/.test(text);
  const NAMED = /(api[_-]?key|token|secret|passw(or)?d|credential|auth)/i;
  const looksSo = (text) => /^(sk|pk|rk|ghp|gho|github_pat|glpat|xox[abp]|AKIA|eyJ)[-_A-Za-z0-9]{8,}/.test(text) || /:\/\/[^/@\s]+@/.test(text)
    || /[?&][^=\s]*=[^&\s$]+/.test(text) || /^bearer\s+[^$\s]/i.test(text)
    || (/[=:]/.test(text) && NAMED.test(text.split(/[=:]/)[0]) && !plain(text.slice(text.search(/[=:]/) + 1).trim()))
    || (/^[\w-]{24,}$/.test(text) && /\d/.test(text) && /[A-Za-z]/.test(text) && !/-[a-z]+-/.test(text));
  const look = (value, closed, named) => {
    if (typeof value === "string") return named ? value !== "" && !filledIn(value) : closed ? !plain(value) : looksSo(value);
    if (Array.isArray(value)) return value.some((item, index) => look(item, closed, named) || (typeof item === "string" && typeof value[index - 1] === "string" && /^--?[\w-]+$/.test(value[index - 1]) && NAMED.test(value[index - 1]) && !/^-/.test(item) && !filledIn(item)));
    if (value && typeof value === "object") return Object.entries(value).some(([name, item]) => look(item, closed || /^(env|environment|headers|http_headers|requestInit)$/i.test(name), named || (NAMED.test(name) && !/env/i.test(name))));
    return false;
  };
  return look(config, false, false);
}

/**
 * Where an agent keeps what it loads, under the home folder; "@/" stands for
 * its account folder. `json` is the settings file with its MCP servers under
 * `servers` and its packages, a list of names, under `packages`. Self-contained.
 */
export function extensionPlaces(agent) {
  const openCode = (name) => ({ folders: ["agent", "agents", "command", "commands", "plugin", "plugins", "skill", "skills", "tool", "tools"].map(folder => `.config/${name}/${folder}`), json: { file: `.config/${name}/${name}.json`, servers: "mcp", packages: "plugin" } });
  const gemini = (name) => ({ folders: ["agents", "commands", "extensions", "skills"].map(folder => `${name}/${folder}`), json: { file: `${name}/settings.json`, servers: "mcpServers" } });
  const all = {
    claude: { folders: ["@/agents", "@/commands", "@/skills"] },
    codex: { folders: ["@/prompts", "@/skills"] },
    opencode: openCode("opencode"), kilo: openCode("kilo"), gemini: gemini(".gemini"), qwen: gemini(".qwen"),
    cline: { folders: [".cline/skills"], json: { file: ".cline/data/settings/cline_mcp_settings.json", servers: "mcpServers" } },
    kiro: { folders: [".kiro/skills"], json: { file: ".kiro/settings/mcp.json", servers: "mcpServers" } },
    crush: { folders: [".config/crush/skills"], json: { file: ".config/crush/crush.json", servers: "mcp" } },
    pi: { folders: [".pi/agent/extensions", ".pi/agent/skills"], json: { file: ".pi/agent/settings.json", packages: "packages" } },
  };
  const own = Object.hasOwn(all, agent) ? all[agent] : { folders: [] };
  return { ...own, folders: [...own.folders, ".agents/skills"] };
}

/** What an agent has on a device. Servers that hold a key are only named. Self-contained. */
export async function listExtensions({ agent, account }, { holdsKey, places }) {
  const [fs, path, os, child] = await Promise.all(["node:fs/promises", "node:path", "node:os", "node:child_process"].map(name => import(name)));
  const home = os.homedir();
  const place = (value) => (value === "~" || value.startsWith("~/") ? path.join(home, value.slice(1)) : value);
  const root = account ? place(account) : path.join(home, agent === "codex" ? ".codex" : ".claude");
  const text = (file) => fs.readFile(file, "utf8").catch(() => null);
  const json = async (file) => { try { return JSON.parse(await fs.readFile(file, "utf8")); } catch { return null; } };
  const record = (value) => (value && typeof value === "object" && !Array.isArray(value) ? value : {});
  const where = places(agent);

  const folders = [];
  for (const item of where.folders) {
    const folder = item.startsWith("@/") ? path.join(root, item.slice(2)) : path.join(home, item);
    const names = (await fs.readdir(folder).catch(() => [])).filter(name => !name.startsWith(".") && name !== "node_modules");
    folders.push({ path: folder, names });
  }

  const servers = {}, keyed = [];
  // The home folder has another name on the other device.
  const moved = (value) => JSON.parse(JSON.stringify(value).split(`${JSON.stringify(home).slice(1, -1)}/`).join("{HOME}/"));
  const take = (name, config, shown = config) => { if (/^pzzacode/.test(name)) return; if (holdsKey(shown)) keyed.push(name); else servers[name] = moved(config); };
  const plugins = [], marketplaces = {};
  const origin = (folder) => new Promise(resolve => {
    child.execFile("git", ["-C", folder, "remote", "get-url", "origin"], { timeout: 5000 }, (error, out) => resolve(error ? null : String(out).trim()));
  });
  const shop = async (name, source) => {
    if (typeof source !== "string" || !source || /:\/\/[^/@\s]+:[^/@\s]*@/.test(source)) return;
    if (!path.isAbsolute(source)) { marketplaces[name] = { add: source }; return; }
    if (!source.startsWith(`${home}/`)) return;
    const from = await origin(source);
    marketplaces[name] = { add: moved(source), origin: from && !/:\/\/[^/@\s]+:[^/@\s]*@/.test(from) ? from : null };
  };

  if (agent === "claude") {
    const own = await json(account ? path.join(root, ".claude.json") : path.join(home, ".claude.json"));
    for (const [name, config] of Object.entries(record(own?.mcpServers))) take(name, config);
    const enabled = record((await json(path.join(root, "settings.json")))?.enabledPlugins);
    const installed = record((await json(path.join(root, "plugins", "installed_plugins.json")))?.plugins);
    plugins.push(...Object.entries(installed).filter(([id, entries]) => enabled[id] !== false && [entries].flat().some(entry => entry?.scope === "user")).map(([id]) => id));
    const known = record(await json(path.join(root, "plugins", "known_marketplaces.json")));
    for (const [name, { source } = {}] of Object.entries(known)) await shop(name, source?.repo ?? source?.url ?? source?.path);
  } else if (agent === "codex") {
    // Its settings are TOML: whole tables are taken over as they are written.
    const tables = [];
    for (const line of ((await text(path.join(root, "config.toml"))) ?? "").split("\n")) {
      const head = line.match(/^\s*\[\s*(mcp_servers|plugins|marketplaces)\s*\.\s*(?:"([^"]+)"|([\w-]+))\s*(?:\.\s*([^\]]+?)\s*)?\]/);
      if (head) tables.push({ kind: head[1], name: head[2] ?? head[3], part: head[4] ?? "", lines: [line] });
      else if (/^\s*\[/.test(line)) tables.push(null);
      else tables.at(-1)?.lines.push(line);
    }
    const value = (table, name) => table.lines.map(line => line.match(new RegExp(`^\\s*${name}\\s*=\\s*"([^"]*)"`))?.[1]).find(Boolean);
    const found = tables.filter(Boolean);
    for (const name of new Set(found.filter(table => table.kind === "mcp_servers").map(table => table.name))) {
      const own = found.filter(table => table.kind === "mcp_servers" && table.name === name);
      // Read as loosely as it takes to see a key: every text, and its environment and headers closely.
      const shown = own.flatMap(table => table.lines.slice(1).map(line => {
        const strings = [...line.matchAll(/"((?:[^"\\]|\\.)*)"|'([^']*)'/g)].map(([, a, b]) => a ?? b);
        const inline = line.match(/^\s*"?([\w-]+)"?\s*=/)?.[1] ?? "";
        if (/^(env|http_headers)$/.test(table.part)) return { env: { [inline || "more"]: strings } };
        // Names written in one line with their values are not told apart from them.
        return /^(env|http_headers)$/.test(inline) ? { token: strings } : { [inline || "more"]: strings };
      }));
      take(name, own.map(table => table.lines.join("\n").trim()).join("\n\n"), shown);
    }
    plugins.push(...found.filter(table => table.kind === "plugins" && !table.part && !table.lines.some(line => /^\s*enabled\s*=\s*false/.test(line))).map(table => table.name));
    for (const table of found) if (table.kind === "marketplaces" && !table.part) await shop(table.name, value(table, "source"));
  }
  const settings = where.json ? await json(path.join(home, where.json.file)) : null;
  for (const [name, config] of Object.entries(record(settings?.[where.json?.servers]))) take(name, config);
  const packages = (Array.isArray(settings?.[where.json?.packages]) ? settings[where.json.packages] : []).filter(item => typeof item === "string" && !holdsKey([item])).map(moved);
  return { folders, servers, keyed, plugins, marketplaces, packages };
}

/**
 * Adds to an agent on a device what `listExtensions` found on another one.
 * Returns the names of what could not be added. Nobody is there to answer, so
 * a plugin that asks for something is left out. Self-contained.
 */
export async function addExtensions({ agent, account, servers, plugins, marketplaces, packages }, { places }) {
  const [fs, path, os, child] = await Promise.all(["node:fs/promises", "node:path", "node:os", "node:child_process"].map(name => import(name)));
  const home = os.homedir();
  const place = (value) => (value === "~" || value.startsWith("~/") ? path.join(home, value.slice(1)) : value);
  const root = account ? place(account) : path.join(home, agent === "codex" ? ".codex" : ".claude");
  const here = (value) => JSON.parse(JSON.stringify(value).split("{HOME}/").join(`${JSON.stringify(home).slice(1, -1)}/`));
  const more = [path.dirname(process.execPath), ...[".local/bin", ".bun/bin", ".cargo/bin", ".npm-global/bin"].map(name => path.join(home, name)), "/opt/homebrew/bin", "/usr/local/bin"];
  const env = { ...process.env, PATH: [process.env.PATH, ...more].filter(Boolean).join(path.delimiter), GIT_TERMINAL_PROMPT: "0", GIT_SSH_COMMAND: "ssh -o BatchMode=yes -o ConnectTimeout=10", CI: "1" };
  for (const name of ["ELECTRON_RUN_AS_NODE", "CLAUDE_CONFIG_DIR", "CODEX_HOME"]) delete env[name];
  if (account) env[agent === "codex" ? "CODEX_HOME" : "CLAUDE_CONFIG_DIR"] = root;
  const run = (command, args) => new Promise(resolve => {
    child.execFile(command, args, { cwd: home, env, timeout: 90000, maxBuffer: 4 * 1024 * 1024 }, error => resolve(!error)).stdin?.end();
  });
  const there = (file) => fs.stat(file).then(() => true, () => false);
  // Written next to it first, so nobody ever reads half a file.
  const write = async (file, value) => {
    await fs.mkdir(path.dirname(file), { recursive: true });
    const real = await fs.realpath(file).catch(() => file);
    const mode = await fs.stat(real).then(stat => stat.mode & 0o777, () => 0o600);
    const draft = `${real}.pzza-${process.pid}`;
    await fs.writeFile(draft, value, { mode });
    await fs.rename(draft, real);
  };
  const failed = [];

  // A program this device keeps elsewhere is found by its name; one it lacks would only fail at every start.
  const paths = env.PATH.split(path.delimiter);
  const program = async (command) => {
    if (!path.isAbsolute(command)) { for (const folder of paths) if (await there(path.join(folder, command))) return command; return null; }
    return await there(command) ? command : program(path.basename(command));
  };
  async function fitted(config) {
    const first = Array.isArray(config.command) ? config.command[0] : config.command;
    if (typeof first !== "string") return config;
    const found = await program(first);
    return found && { ...config, command: Array.isArray(config.command) ? [found, ...config.command.slice(1)] : found };
  }

  const ready = {};
  for (const [name, config] of Object.entries(here(servers))) {
    if (agent === "codex") {
      const command = config.match(/^\s*command\s*=\s*"([^"]*)"/m)?.[1];
      const found = command === undefined ? "" : await program(command);
      if (found === null) failed.push(name); else ready[name] = command ? config.replace(/^(\s*command\s*=\s*)"[^"]*"/m, (_, start) => `${start}${JSON.stringify(found)}`) : config;
      continue;
    }
    const own = await fitted(config);
    if (own) ready[name] = own; else failed.push(name);
  }

  if (agent === "claude") {
    for (const [name, config] of Object.entries(ready)) if (!(await run("claude", ["mcp", "add-json", "--scope", "user", name, JSON.stringify(config)]))) failed.push(name);
  } else if (agent === "codex" && Object.keys(ready).length) {
    const file = path.join(root, "config.toml");
    const before = await fs.readFile(file, "utf8").catch(() => "");
    await write(file, `${before.trimEnd()}${before.trim() ? "\n\n" : ""}${Object.values(ready).join("\n\n")}\n`);
  }

  const { json } = places(agent);
  if (json && (Object.keys(ready).length || packages.length)) {
    const file = path.join(home, json.file);
    const text = await fs.readFile(file, "utf8").catch(() => null);
    let settings = null;
    try { settings = text === null || !text.trim() ? {} : JSON.parse(text); } catch { /* with comments in it, it is the user's to change */ }
    if (settings && typeof settings === "object" && !Array.isArray(settings)) {
      if (Object.keys(ready).length) settings[json.servers] = { ...ready, ...settings[json.servers] };
      if (packages.length) settings[json.packages] = [...new Set([...(Array.isArray(settings[json.packages]) ? settings[json.packages] : []), ...here(packages)])];
      await write(file, `${JSON.stringify(settings, null, 2)}\n`);
    } else failed.push(...Object.keys(ready), ...packages);
  }

  const INSTALL = { claude: (id) => ["plugin", "install", id, "--scope", "user"], codex: (id) => ["plugin", "add", id] };
  for (const [name, { add, origin }] of Object.entries(marketplaces)) {
    const source = here(add);
    if (path.isAbsolute(source) && !(await there(source)) && origin) {
      await fs.mkdir(path.dirname(source), { recursive: true });
      await run("git", ["clone", "--quiet", "--", origin, source]);
    }
    if (!(await run(agent, ["plugin", "marketplace", "add", source]))) failed.push(...plugins.filter(id => id.endsWith(`@${name}`)));
  }
  for (const id of plugins) if (!failed.includes(id) && !(await run(agent, INSTALL[agent](id)))) failed.push(id);
  return { failed };
}

// $1 a folder, then names in it. Links are followed: what they lead to is not on the other device.
const PACK = `export LC_ALL=C COPYFILE_DISABLE=1
cd -P -- "$1" 2>/dev/null || exit 60
shift
for name in "$@"; do [ -e "./$name" ] || exit 60; done
exec tar -chf - --exclude .git --exclude node_modules --exclude .venv --exclude .DS_Store --exclude .env --exclude '.env.*' -- "$@"`;
// $1 a folder. What is there already stays as it is.
const UNPACK = `export LC_ALL=C
umask 077
case $1 in "$HOME"/*) ;; *) exit 40 ;; esac
mkdir -p -- "$1" 2>/dev/null || exit 61
tmp=$(mktemp -d "$1/.pzza-move.XXXXXX") || exit 61
trap 'rm -rf -- "$tmp"' EXIT
trap 'exit 129' HUP INT TERM PIPE
tar -xf - -C "$tmp" 2>/dev/null || exit 62
[ -z "$(find "$tmp" ! -type f ! -type d -print 2>/dev/null | head -n 1)" ] || exit 63
for item in "$tmp"/*; do
  [ -e "$item" ] || continue
  [ -e "$1/${"${item##*/}"}" ] || mv -- "$item" "$1/" || exit 61
done
exit 0`;

/**
 * Brings what the agent has on `from` and lacks on `to` there. Returns what is
 * left for the user: `keyed`, the MCP servers that hold a key, and `failed`,
 * what could not be added.
 */
export async function carryExtensions({ from, to }, { probe = runDeviceProbe, spawnImpl } = {}) {
  const list = (side) => probe(side.host, listExtensions, { agent: side.agent.id, account: side.agent.account ?? null }, { holdsKey, places: extensionPlaces }, { timeout: LIST_MS });
  const [has, there] = await Promise.all([list({ ...from, agent: from.agent.id === to.agent.id ? from.agent : { id: to.agent.id } }), list(to)]);
  const failed = [];
  for (const [index, { path, names }] of has.folders.entries()) {
    const target = there.folders[index];
    const missing = names.filter(name => !target.names.includes(name));
    if (!missing.length) continue;
    const sent = await pipeScripts({ host: from.host, script: PACK, args: [path, ...missing] }, { host: to.host, script: UNPACK, args: [target.path] }, { limit: FOLDERS_BYTES, spawnImpl });
    if (sent.failure || senderFailed(sent) || sent.targetCode !== 0) failed.push(...missing);
  }
  const known = new Set([...Object.keys(there.servers), ...there.keyed]);
  const servers = Object.fromEntries(Object.entries(has.servers).filter(([name]) => !known.has(name)));
  const plugins = has.plugins.filter(id => !there.plugins.includes(id));
  const shops = new Set(plugins.map(id => id.split("@").at(-1)));
  const marketplaces = Object.fromEntries(Object.entries(has.marketplaces).filter(([name]) => shops.has(name) && !there.marketplaces[name]));
  const packages = has.packages.filter(item => !there.packages.includes(item));
  if (Object.keys(servers).length || plugins.length || packages.length) {
    const added = await probe(to.host, addExtensions, { agent: to.agent.id, account: to.agent.account ?? null, servers, plugins, marketplaces, packages }, { places: extensionPlaces }, { timeout: INSTALL_MS });
    failed.push(...added.failed);
  }
  return { keyed: has.keyed.filter(name => !known.has(name)), failed };
}
