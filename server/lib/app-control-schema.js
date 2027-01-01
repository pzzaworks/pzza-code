import { TERMINAL_APP_COMMANDS } from "./app-control-terminal-schema.js";
import { INTEGRATION_APP_COMMANDS } from "./app-control-integration-schema.js";
import { DEVICE_APP_COMMANDS } from "./app-control-device-schema.js";
import { EDITOR_APP_COMMANDS } from "./app-control-editor-schema.js";
import { RUNTIME_APP_COMMANDS } from "./app-control-runtime-schema.js";
import { SESSION_NAME_SCHEMA } from "./session-name.js";
import { THEME_APP_COMMANDS, THEME_ID_PATTERN } from "./app-control-theme-schema.js";
import { AGENT_SESSIONS_APP_COMMANDS } from "./app-control-agent-sessions-schema.js";
import { checkSchema } from "./schema-check.js";
import { SESSION_AGENT_IDS } from "./session-agents.js";

// Shared bounded schemas drive server validation, frontend validation and tools.
const command = (description, properties = {}, required = []) => ({ description, type: "object", properties, required, additionalProperties: false });
export const APP_COMMANDS = {
  ...TERMINAL_APP_COMMANDS, ...RUNTIME_APP_COMMANDS, ...DEVICE_APP_COMMANDS, ...EDITOR_APP_COMMANDS, ...INTEGRATION_APP_COMMANDS, ...THEME_APP_COMMANDS, ...AGENT_SESSIONS_APP_COMMANDS,
  get_state: command("Read the selected app window state, available actions and non-secret preferences.", {}, []),
  open_session: command("Open or reveal a session or tmux window on a selected device. Omitted host means local; use create_session first when the session does not exist.", {
    host: {"type":"string","maxLength":128,"pattern":"^(?:[A-Za-z0-9._][A-Za-z0-9._@-]{0,127})?$"},
    window: {"type":"integer","minimum":0,"maximum":2147483647},
    session: SESSION_NAME_SCHEMA,
    cwd: {"type":"string","minLength":1,"maxLength":4096,"pattern":"^/[^\\u0000-\\u001f\\u007f]*$"},
  }, ["session","cwd"]),
  focus_tile: command("Focus and reveal an existing tile.", {
    tileId: {"type":"string","minLength":1,"maxLength":512,"pattern":"^[^\\u0000-\\u001f\\u007f]+$"},
  }, ["tileId"]),
  open_editor: command("Open a tile editor and select a root or path, protecting unsaved changes.", {
    tileId: {"type":"string","minLength":1,"maxLength":512,"pattern":"^[^\\u0000-\\u001f\\u007f]+$"},
    path: {"type":"string","minLength":1,"maxLength":4096,"pattern":"^[^\\u0000-\\u001f\\u007f]+$"},
    root: {"type":"string","minLength":1,"maxLength":4096,"pattern":"^[^\\u0000-\\u001f\\u007f]+$"},
    layout: {"type":"string","enum":["full","side-by-side","stacked"]},
  }, ["tileId"]),
  close_editor: command("Close the editor only when it has no unsaved changes.", {
    tileId: {"type":"string","minLength":1,"maxLength":512,"pattern":"^[^\\u0000-\\u001f\\u007f]+$"},
  }, ["tileId"]),
  set_layout: command("Set the layout of an open editor.", {
    tileId: {"type":"string","minLength":1,"maxLength":512,"pattern":"^[^\\u0000-\\u001f\\u007f]+$"},
    layout: {"type":"string","enum":["full","side-by-side","stacked"]},
  }, ["tileId","layout"]),
  set_columns: command("Set the active workspace grid width.", {
    columns: {"type":"integer","minimum":1,"maximum":8},
  }, ["columns"]),
  set_workspace: command("Activate an existing workspace, including All while it is shown. A hidden workspace shows its tab for as long as it is active.", {
    workspaceId: {"type":"string","minLength":1,"maxLength":128,"pattern":"^[^\\u0000-\\u001f\\u007f]+$"},
  }, ["workspaceId"]),
  create_workspace: command("Create and activate a workspace.", {
    name: {"type":"string","minLength":1,"maxLength":128,"pattern":"^[^\\u0000-\\u001f\\u007f]+$"},
    icon: {"type":"string","minLength":1,"maxLength":80,"pattern":"^[^\\u0000-\\u001f\\u007f]+$"},
    color: {"type":"string","minLength":1,"maxLength":7,"pattern":"^#[0-9a-fA-F]{6}$"},
  }, ["name"]),
  configure_workspace: command("Rename a workspace, change its icon and color, or hide or show it. A hidden workspace leaves the tabs and All, and its sessions keep running; one always stays visible. For All (__all__) only hidden applies.", {
    workspaceId: {"type":"string","minLength":1,"maxLength":128,"pattern":"^[^\\u0000-\\u001f\\u007f]+$"},
    name: {"type":"string","minLength":1,"maxLength":128,"pattern":"^[^\\u0000-\\u001f\\u007f]+$"},
    icon: {"type":"string","minLength":1,"maxLength":80,"pattern":"^[^\\u0000-\\u001f\\u007f]+$"},
    color: {"type":"string","minLength":1,"maxLength":7,"pattern":"^#[0-9a-fA-F]{6}$"},
    hidden: {"type":"boolean"},
  }, ["workspaceId"]),
  delete_workspace: command("Delete any workspace but the last. Its sessions move to the default workspace (get_state defaultWorkspaceId; the first visible one left when the default is deleted) and keep running.", {
    workspaceId: {"type":"string","minLength":1,"maxLength":128,"pattern":"^[^\\u0000-\\u001f\\u007f]+$"},
  }, ["workspaceId"]),
  reorder_workspace: command("Move a workspace before or after another; All stays first.", {
    workspaceId: {"type":"string","minLength":1,"maxLength":128,"pattern":"^[^\\u0000-\\u001f\\u007f]+$"},
    targetId: {"type":"string","minLength":1,"maxLength":128,"pattern":"^[^\\u0000-\\u001f\\u007f]+$"},
    placement: {"type":"string","enum":["before","after"]},
  }, ["workspaceId","targetId","placement"]),
  assign_tile: command("Assign a tile and sibling windows of its session to a workspace.", {
    tileId: {"type":"string","minLength":1,"maxLength":512,"pattern":"^[^\\u0000-\\u001f\\u007f]+$"},
    workspaceId: {"type":"string","minLength":1,"maxLength":128,"pattern":"^[^\\u0000-\\u001f\\u007f]+$"},
  }, ["tileId","workspaceId"]),
  rename_tile: command("Rename a tile. A terminal tile renames its tmux session on its device (a window tile renames that window), so the old name is free again; a file or folder tile changes its display title.", {
    tileId: {"type":"string","minLength":1,"maxLength":512,"pattern":"^[^\\u0000-\\u001f\\u007f]+$"},
    name: {"type":"string","minLength":1,"maxLength":256,"pattern":"^[^\\u0000-\\u001f\\u007f]+$"},
  }, ["tileId","name"]),
  hide_tile: command("Hide a tile while keeping its terminal running.", {
    tileId: {"type":"string","minLength":1,"maxLength":512,"pattern":"^[^\\u0000-\\u001f\\u007f]+$"},
  }, ["tileId"]),
  show_tile: command("Reveal a hidden tile without switching the active workspace.", {
    tileId: {"type":"string","minLength":1,"maxLength":512,"pattern":"^[^\\u0000-\\u001f\\u007f]+$"},
  }, ["tileId"]),
  close_tile: command("Detach a tile without terminating its tmux session. Rejects unsaved editor changes.", {
    tileId: {"type":"string","minLength":1,"maxLength":512,"pattern":"^[^\\u0000-\\u001f\\u007f]+$"},
  }, ["tileId"]),
  reorder_tile: command("Move a tile before another tile.", {
    tileId: {"type":"string","minLength":1,"maxLength":512,"pattern":"^[^\\u0000-\\u001f\\u007f]+$"},
    targetId: {"type":"string","minLength":1,"maxLength":512,"pattern":"^[^\\u0000-\\u001f\\u007f]+$"},
  }, ["tileId","targetId"]),
  set_tile_span: command("Set a tile grid span in columns and rows in the active workspace (sizes are kept per workspace, so the tile keeps its size elsewhere); half steps (0.5) are allowed.", {
    tileId: {"type":"string","minLength":1,"maxLength":512,"pattern":"^[^\\u0000-\\u001f\\u007f]+$"},
    columns: {"type":"number","minimum":0.5,"maximum":8,"multipleOf":0.5},
    rows: {"type":"number","minimum":0.5,"maximum":8,"multipleOf":0.5},
  }, ["tileId","columns","rows"]),
  configure_appearance: command("Persist the theme (an ID from list_themes), app/terminal appearance and clipboard preferences, and the gap between tiles (spacing in pixels; 0 joins them).", {
    theme: {"type":"string","minLength":1,"maxLength":64,"pattern":THEME_ID_PATTERN,"description":"A theme ID from list_themes."},
    fontSize: {"type":"integer","minimum":9,"maximum":20},
    cursorBlink: {"type":"boolean"},
    copyOnSelect: {"type":"boolean","description":"Copy terminal text as soon as it is selected with the mouse or Select all."},
    optionAsMeta: {"type":"boolean","description":"On a Mac, Option works as the Meta key in terminals (Option+B, Option+P) instead of typing the keyboard layout's symbols."},
    scrollbar: {"type":"boolean","description":"Show a scrollbar on each session for its tmux history."},
    dimIdleSessions: {"type":"boolean","description":"Darken idle sessions other than the active one, with a sleeping icon on top."},
    osc52Clipboard: {"type":"boolean"},
    semiTransparent: {"type":"boolean"},
    grayscale: {"type":"boolean"},
    animatedBackground: {"type":"boolean","description":"Keep the animated ASCII field behind the session grid; off, it shows only in an empty workspace."},
    opacity: {"type":"integer","minimum":5,"maximum":95},
    blur: {"type":"integer","minimum":0,"maximum":40},
    saturation: {"type":"integer","minimum":50,"maximum":180},
    surfaceOpacity: {"type":"integer","minimum":5,"maximum":100},
    textVisibility: {"type":"integer","minimum":0,"maximum":100},
    desktopBlur: {"type":"boolean"},
    desktopBlurRadius: {"type":"integer","minimum":0,"maximum":64},
    spacing: {"type":"integer","minimum":0,"maximum":24},
  }, []),
  add_device: command("Add a managed SSH device; this does not provision its agent.", {
    name: {"type":"string","minLength":1,"maxLength":128,"pattern":"^[^\\u0000-\\u001f\\u007f]+$"},
    host: {"type":"string","minLength":1,"maxLength":128,"pattern":"^[A-Za-z0-9._][A-Za-z0-9._@-]{0,127}$"},
    user: {"type":"string","minLength":1,"maxLength":128,"pattern":"^[A-Za-z_][A-Za-z0-9_.-]*$"},
  }, ["name","host"]),
  remove_device: command("Remove a managed remote device from app preferences without changing the remote machine.", {
    deviceId: {"type":"string","minLength":1,"maxLength":128,"pattern":"^[^\\u0000-\\u001f\\u007f]+$"},
  }, ["deviceId"]),
  rename_device: command("Rename a configured device in this app, This Device included; the machine's own hostname is not changed.", {
    deviceId: {"type":"string","minLength":1,"maxLength":128,"pattern":"^[^\\u0000-\\u001f\\u007f]+$"},
    name: {"type":"string","minLength":1,"maxLength":128,"pattern":"^[^\\u0000-\\u001f\\u007f]+$"},
  }, ["deviceId","name"]),
  hand_off_session: command("Hand an open terminal tile's session over to another device, another agent or another account, or any mix of them. On another device its Git checkout (branch, commits, uncommitted and untracked files) moves along. The same Claude Code or Codex agent continues the same conversation, copied into the target account and reopened by id (carry conversation); any of the catalog agents can instead pick it up from a handoff brief written on the target device with the original request, the conversation so far, the plan and the working tree (carry brief); a shell can move with only its work (carry none). Omitted fields keep the tile's device, agent and mode, use the target account of the same folder name, and the best carry. account is an absolute account folder on the target device from its account list, or empty for the default account. agent terminal keeps a shell. conversationId picks one of the folder's recent conversations for an agent that does not report its own. The original session stops once the new one runs. Only a one-window, one-pane session can be handed over; a busy Claude Code is waited for when waitForIdle is true, otherwise refused. Returns at once with a handoffId; read get_state runtime.sessionHandoffs for its progress. The user confirms in the app first.", {
    tileId: {"type":"string","minLength":1,"maxLength":512,"pattern":"^[^\\u0000-\\u001f\\u007f]+$"},
    deviceId: {"type":"string","minLength":1,"maxLength":128,"pattern":"^[^\\u0000-\\u001f\\u007f]+$"},
    agent: { type: "string", enum: ["terminal", ...SESSION_AGENT_IDS] },
    mode: {"type":"string","minLength":1,"maxLength":64,"pattern":"^[A-Za-z][A-Za-z0-9_-]*$"},
    account: {"type":"string","maxLength":160,"pattern":"^(?:/[A-Za-z0-9_@%+:,./-]+)?$"},
    carry: { type: "string", enum: ["conversation", "brief", "none"] },
    conversationId: {"type":"string","minLength":1,"maxLength":128,"pattern":"^[A-Za-z0-9][A-Za-z0-9_.:-]*$"},
    waitForIdle: {"type":"boolean"},
  }, ["tileId"]),
  set_connection: command("Select a configured device as the default terminal connection.", {
    deviceId: {"type":"string","minLength":1,"maxLength":128,"pattern":"^[^\\u0000-\\u001f\\u007f]+$"},
  }, ["deviceId"]),
  refresh_sessions: command("Start refreshing the app session inventory; poll sessionsRefreshing for completion.", {}, []),
};

export function validateAppCommand(action, args) {
  if (typeof action !== "string" || !Object.hasOwn(APP_COMMANDS, action)) throw new Error("Unknown app control action.");
  checkSchema(APP_COMMANDS[action], args, "command");
  return { ...args };
}
