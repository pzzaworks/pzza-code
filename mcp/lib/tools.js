// MCP tool definitions. Each maps one-to-one onto the local device agent's
// HTTP API. UI commands wait for an acknowledgement from the explicitly
// selected app window; device tools use the guarded backend directly.
import { get, post, qs } from "./agent.js";
import { GIT_TOOLS } from "./git-tools.js";
import { appClient } from "./app-client.js";
import { APP_TOOLS } from "./app-tools.js";
import { BOT_TOOLS } from "./bot-tools.js";
import { SESSION_NAME_SCHEMA } from "../../server/lib/session-name.js";
import { SESSION_AGENT_IDS } from "../../server/lib/session-agents.js";

// Ending a session kills everything running in it, so, like terminating a
// tile, it is asked in the app first: the request goes to an app window as
// terminate_session and fails when the user declines. Without an app window to
// ask, nothing is killed.
//
// `host` here is this device's view (blank = this device). A window on
// another device names devices its own way: its client carries deviceHost,
// the name it uses for this device, so "this device" is sent as that.
export async function killSessionInApp({ name, window, host, clientId }) {
  const client = await appClient(clientId, {
    none: "Ending a session needs the user's confirmation in the PzzaCode app, and no app window has app control on. Ask the user to turn it on in the app, or to end the session there.",
    several: "Several app windows are open. Pass clientId from app_list_clients to choose where the user confirms.",
  });
  let target = host;
  if (typeof client.deviceHost === "string" && client.deviceHost) {
    if (host) throw new Error(`This app window runs on another device and knows this device as ${client.deviceHost}. Leave host blank to end a session on this device, or use app_terminate_session with the app's own device names.`);
    target = client.deviceHost;
  }
  return post("/app/control/command", {
    clientId: client.clientId,
    action: "terminate_session",
    args: { session: typeof name === "string" ? name.trim() : name, ...(window !== undefined ? { window } : {}), ...(target ? { host: target } : {}) },
  });
}

const TOOLS = [
  ...GIT_TOOLS,
  ...APP_TOOLS,
  ...BOT_TOOLS,
  {
    name: "device_info",
    description: "Inspect operating system, CPU, memory and network addresses on the app host or an SSH device.",
    inputSchema: { type: "object", properties: { host: { type: "string", description: "SSH alias on the app host; blank for the app host" } } },
    run: (a) => get(`/device/info${qs({ host: a.host })}`),
  },
  {
    name: "device_ports",
    description: "List listening ports and their process/project identities on the app host or an SSH device.",
    inputSchema: { type: "object", properties: { host: { type: "string", description: "SSH alias on the app host; blank for the app host" } } },
    run: (a) => get(`/ports/details${qs({ host: a.host })}`),
  },
  {
    name: "current_session",
    description: "Tell which PzzaCode session you run in: its name, window and folder, or inPzzaCode false outside PzzaCode. app_get_state tiles with this session and window are your own tile.",
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    run: () => get(`/session/current${qs({ pid: process.pid })}`),
  },
  {
    name: "list_sessions",
    description: "List the tmux sessions on this device (name, windows, active command, path).",
    inputSchema: { type: "object", properties: {} },
    run: () => get("/sessions"),
  },
  {
    name: "list_windows",
    description: "List every tmux window across sessions (session, index, name, command, path).",
    inputSchema: { type: "object", properties: {} },
    run: () => get("/windows"),
  },
  {
    name: "scan_device",
    description:
      "Scan every tmux session on a device. host empty = this device; otherwise an ssh alias / user@host of an added device.",
    inputSchema: {
      type: "object",
      properties: { host: { type: "string", description: "ssh host (optional; blank = local)" } },
    },
    run: (a) => get(`/scan${qs({ host: a.host })}`),
  },
  {
    name: "session_path",
    description: "Get the live working directory of a session's active pane.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Session name" },
        window: { type: "number", description: "Window index (optional)" },
        host: { type: "string", description: "ssh host (optional)" },
      },
      required: ["name"],
    },
    run: (a) => get(`/session/path${qs({ name: a.name, window: a.window, host: a.host })}`),
  },
  {
    name: "create_session",
    description:
      "Create a detached tmux session on the selected device without opening it in the app, optionally bound to a Claude/Codex account. To open it as a tile, or to start an agent in it, use app_create_session.",
    inputSchema: {
      type: "object",
      properties: {
        name: { ...SESSION_NAME_SCHEMA, description: "Session name" },
        host: { type: "string", maxLength: 128, description: "Trusted SSH alias; empty selects the app host" },
        cwd: { type: "string", description: "Working directory (optional)" },
        account: {
          type: "object",
          description: "Optional agent account to bind: { provider, dir }.",
          properties: {
            provider: { type: "string", enum: ["claude", "codex"] },
            dir: { type: "string" },
          },
        },
      },
      required: ["name"],
    },
    run: (a) => post("/create", { name: a.name, cwd: a.cwd, account: a.account, host: a.host }),
  },
  {
    name: "kill_session",
    description: "Terminate a tmux session (or a single window with `window`) on a device, killing everything running in it. The user must confirm it in the PzzaCode app, so app control has to be on in an open app window; a declined request fails.",
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", minLength: 1, maxLength: 256, description: "Session name" },
        window: { type: "integer", minimum: 0, description: "Window index (optional)" },
        host: { type: "string", maxLength: 128, description: "ssh host (optional; blank = local)" },
        clientId: { type: "string", minLength: 1, maxLength: 128, description: "App client ID from app_list_clients; needed only when several app windows are open" },
      },
      required: ["name"],
    },
    run: killSessionInApp,
  },
  {
    name: "list_ports",
    description: "List the TCP ports this device is currently listening on.",
    inputSchema: { type: "object", properties: {} },
    run: () => get("/ports"),
  },
  {
    name: "forwarding_status",
    description: "Get the port-forwarding status (enabled + active ports).",
    inputSchema: { type: "object", properties: {} },
    run: () => get("/forward/status"),
  },
  {
    name: "set_forwarding",
    description: "Enable or disable port forwarding (only effective on the forwarding client).",
    inputSchema: {
      type: "object",
      properties: { enabled: { type: "boolean" } },
      required: ["enabled"],
    },
    run: (a) => post("/forward/toggle", { enabled: a.enabled }),
  },
  {
    name: "capabilities",
    description: "Report the agent's role (source/client), whether it can forward, and its host.",
    inputSchema: { type: "object", properties: {} },
    run: () => get("/capabilities"),
  },
  {
    name: "doctor",
    description: "Environment diagnostics for this device's agent (role, tmux, storage, backend).",
    inputSchema: { type: "object", properties: {} },
    run: () => get("/doctor"),
  },
  {
    name: "list_accounts",
    description: "List the Claude / Codex agent accounts (config dirs) on this device.",
    inputSchema: { type: "object", properties: {} },
    run: () => get("/accounts"),
  },
  {
    name: "get_usage",
    description: "Agent account usage on this device: 5h and weekly windows, named limits and prepaid balances, per account.",
    inputSchema: { type: "object", properties: {} },
    run: () => get("/usage"),
  },
  {
    name: "get_spend",
    description: "Spend per agent from local session data (today / yesterday / trailing window): estimated from token rates, or the cost the agent recorded.",
    inputSchema: { type: "object", properties: {} },
    run: () => get("/spend"),
  },
  {
    name: "list_agent_sessions",
    description: "List past coding-agent conversations (Claude Code, Codex and the other catalog agents) from the device's local session data, newest first, with per-agent counts. Each row has the agent, conversation id, folder, a redacted one-line title, times and how it can be reopened (by id, only as the folder's newest, or not at all). host empty = this device; otherwise an ssh alias of an added device.",
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    inputSchema: { type: "object", properties: {
      agent: { type: "string", enum: [...SESSION_AGENT_IDS], description: "Only this agent's conversations" },
      cwd: { type: "string", maxLength: 4096, pattern: "^/[^\\u0000-\\u001f\\u007f]*$", description: "Absolute folder the conversations ran in" },
      under: { type: "boolean", description: "With cwd: also folders under it" },
      since: { type: "integer", minimum: 0, maximum: 999999999999999, description: "Epoch milliseconds: only conversations active since then" },
      q: { type: "string", maxLength: 200, pattern: "^[^\\u0000-\\u001f\\u007f]*$", description: "Matched against title, folder, branch and id prefix" },
      limit: { type: "integer", minimum: 1, maximum: 300 },
      offset: { type: "integer", minimum: 0, maximum: 100000 },
      fresh: { type: "boolean", description: "Rescan instead of serving cached results" },
      host: { type: "string", maxLength: 128, pattern: "^(?:[A-Za-z0-9._][A-Za-z0-9._@-]*)?$" },
    }, additionalProperties: false },
    run: (a) => get(`/agent-sessions${qs({
      agent: a.agent, cwd: a.cwd, under: a.under ? 1 : undefined, since: a.since, q: a.q,
      limit: a.limit, offset: a.offset, fresh: a.fresh ? 1 : undefined, host: a.host,
    })}`),
  },
  {
    name: "mcp_config",
    description: "Show the MCP server path and which agent frameworks it is wired into.",
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    run: () => get("/mcp/config"),
  },
  {
    name: "repair_integrations",
    description: "Check and repair installed MCP launcher paths on the app host or a trusted SSH device, preserving private backups. Only the pinned official Railway MCP dependency may be provisioned automatically.",
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    inputSchema: { type: "object", properties: {
      host: { type: "string", maxLength: 128, pattern: "^(?:[A-Za-z0-9._][A-Za-z0-9._@-]*)?$" },
      fresh: { type: "boolean" },
    }, additionalProperties: false },
    run: a => post("/mcp/repair", { host: a.host ?? "", fresh: a.fresh !== false }),
  },
  {
    name: "mcp_install",
    description: "Wire this MCP server into an agent framework's config (claude, codex, …).",
    inputSchema: {
      type: "object",
      properties: { framework: { type: "string", description: "Framework key, e.g. claude" } },
      required: ["framework"],
    },
    run: (a) => post("/mcp/install", { framework: a.framework }),
  },
  {
    name: "list_dir",
    description: "List a directory on this device (restricted to the home tree; ssh/gpg/cloud keys and agent credential files are refused).",
    inputSchema: {
      type: "object",
      properties: { path: { type: "string", description: "Directory (optional; blank = home)" } },
    },
    run: (a) => get(`/fs/list${qs({ path: a.path })}`),
  },
  {
    name: "read_file",
    description: "Read a text file on this device (restricted to the home tree; ssh/gpg/cloud keys and agent credential files are refused).",
    inputSchema: {
      type: "object",
      properties: { path: { type: "string", description: "Absolute file path" } },
      required: ["path"],
    },
    run: (a) => get(`/file/read${qs({ path: a.path })}`),
  },
  {
    name: "write_file",
    description: "Write a text file on this device (restricted to the home tree; ssh/gpg/cloud keys and agent credential files are refused).",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Absolute file path" },
        content: { type: "string", description: "New file contents" },
      },
      required: ["path", "content"],
    },
    run: (a) => post("/file/write", { path: a.path, content: a.content }),
  },
  {
    name: "ssh_hosts",
    description:
      "Discover SSH targets available to the app host. Use their host names in device tools; an empty host selects the app host itself.",
    inputSchema: { type: "object", properties: {} },
    run: () => get("/ssh/hosts"),
  },
  {
    name: "install_agent",
    description:
      "Install the PzzaCode agent onto another device over SSH (you must already have SSH access). Returns the full install log.",
    inputSchema: {
      type: "object",
      properties: {
        target: { type: "string", description: "user@host or ssh alias" },
        port: { type: "number", description: "SSH port (optional)" },
        identity: { type: "string", description: "Identity file (optional)" },
        serverHost: {
          type: "string",
          description: "For a client-role device: the source host it forwards to (optional)",
        },
        agentPort: { type: "number", description: "Agent port on the target (optional; 5190)" },
      },
      required: ["target"],
    },
    run: (a) =>
      post("/agent/install", {
        target: a.target,
        port: a.port,
        identity: a.identity,
        serverHost: a.serverHost,
        agentPort: a.agentPort,
      }),
  },
];

export { TOOLS };
