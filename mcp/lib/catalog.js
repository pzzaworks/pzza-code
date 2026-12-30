import { TOOLS } from "./tools.js";

// Clients that load tools on demand get every tool: Claude Code shows the
// names and reads a tool's schema when it needs it. Other clients put every
// listed schema (over 100 KB) into each conversation, or stop at a fixed
// number of tools, and then pick badly or not at all. They get the everyday
// tools, and reach the rest through find_tools and run_tool.
const LOADS_ON_DEMAND = /^claude/i;

const EVERYDAY = new Set([
  "git_protect", "git_commit", "git_create_pull_request",
  "current_session", "list_sessions", "create_session", "kill_session",
  "app_list_clients", "app_get_state", "app_create_session", "app_open_session",
  "app_focus_tile", "app_close_tile", "app_rename_tile", "app_assign_tile",
  "app_create_workspace", "app_set_workspace",
  "app_terminal_paste", "app_terminal_submit", "app_terminal_key", "app_terminal_read_output", "app_search_terminals",
  "app_hand_off_session", "app_move_to_worktree",
  "list_bots", "get_bot", "create_bot", "ask_bot",
]);

const FOUND = 8;
const listed = ({ name, description, inputSchema, annotations, _meta }) => ({
  name, description, inputSchema, ...(annotations ? { annotations } : {}), ...(_meta ? { _meta } : {}),
});

/** The tools that match a query best; a word in a tool's name counts for more than one in its description. */
export function findTools(query) {
  const words = String(query ?? "").toLowerCase().match(/[a-z0-9]+/g) ?? [];
  // "sessions" finds "session" too.
  const has = (text, word) => text.includes(word) || (word.length > 3 && word.endsWith("s") && text.includes(word.slice(0, -1)));
  const texts = TOOLS.map((tool) => ({ tool, name: tool.name.toLowerCase(), description: tool.description.toLowerCase() }));
  // A word few tools mention ("theme") says more than a common one ("change").
  const weights = words.map((word) => Math.log(1 + TOOLS.length / (1 + texts.filter(({ name, description }) => has(name, word) || has(description, word)).length)));
  return texts.map(({ tool, name, description }) => (
    { tool, score: words.reduce((sum, word, i) => sum + weights[i] * (has(name, word) ? 3 : has(description, word) ? 1 : 0), 0) }
  )).filter(({ score }) => score > 0).sort((a, b) => b.score - a.score).slice(0, FOUND).map(({ tool }) => listed(tool));
}

const FIND = {
  name: "find_tools",
  description: "Find more PzzaCode tools: bots and their schedules, layout, editor, devices, port forwarding, files, project sync, snapshots, themes, notifications, usage and settings. Returns the best matches with their input schemas; call one with run_tool.",
  annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  inputSchema: { type: "object", properties: { query: { type: "string", minLength: 1, maxLength: 200, description: "What you want to do, in a few English words" } }, required: ["query"], additionalProperties: false },
  run: ({ query }) => {
    const tools = findTools(query);
    return tools.length ? { tools } : { tools, names: TOOLS.map((tool) => tool.name) };
  },
};

const RUN = {
  name: "run_tool",
  description: "Call a PzzaCode tool that find_tools returned, with arguments that follow its input schema.",
  // It can reach every tool, so clients treat it as the riskiest of them.
  annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  inputSchema: { type: "object", properties: { name: { type: "string", minLength: 1, maxLength: 128 }, arguments: { type: "object" } }, required: ["name"], additionalProperties: false },
};

/** What a client's tools/list shows. */
export function listTools(clientName) {
  return (LOADS_ON_DEMAND.test(clientName ?? "") ? TOOLS : [...TOOLS.filter((tool) => EVERYDAY.has(tool.name)), FIND, RUN]).map(listed);
}

/** The tool a call is for and its arguments; a run_tool call stands for the tool it names. */
export function calledTool(name, args = {}) {
  const wanted = name === RUN.name ? args.name : name;
  const tool = name === FIND.name ? FIND : TOOLS.find((item) => item.name === wanted);
  if (!tool) throw new Error(`unknown tool: ${wanted}`);
  return { tool, args: name === RUN.name ? args.arguments ?? {} : args };
}
