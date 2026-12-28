import { get, post } from "./agent.js";
import { appClient } from "./app-client.js";
import { APP_COMMANDS } from "../../server/lib/app-control-schema.js";

const READ_ONLY = new Set(["get_notification_view", "get_sync_view", "terminal_read_output", "terminal_read_selection", "terminal_get_state", "get_integrations", "get_window", "get_state", "get_dictation", "get_notifications", "get_sync_preferences", "get_sync_state", "get_forwarding", "get_remote_desktop", "get_quick_chat", "get_updates", "get_power", "editor_get_state", "editor_read_buffer", "editor_list_directory", "get_usage", "get_session_cost", "search_terminals", "get_saved_prompts", "list_themes", "list_agent_sessions"]);
const DESTRUCTIVE = new Set(["terminal_submit", "terminal_key", "terminal_clear", "terminal_input", "terminal_paste", "install_integration", "check_integrations", "close_app", "relaunch_app", "delete_workspace", "remove_device", "close_tile", "terminate_tile", "terminate_session","cancel_dictation", "clear_notifications", "remove_notification", "sync_projects", "configure_forwarding", "configure_updates", "install_update", "editor_save", "editor_discard", "editor_move_file", "editor_delete_file", "send_saved_prompt", "send_failing_checks", "send_review_comments", "merge_worktree", "delete_workspace_snapshot", "delete_saved_prompt", "resume_agent_session", "hand_off_session"]);

// Claude Code loads tools when it searches for them; these two are there from
// the start, so opening a session takes no search. Each costs context in every
// conversation, so the list stays this short.
const ALWAYS_LOADED = new Set(["create_session", "get_state"]);

export const APP_TOOLS = [
  { name: "app_list_clients", description: "List live app windows with app control enabled, including windows on other devices that allow control from this device. App commands need a clientId only while several windows are open. A window on another device has deviceHost, its name for this device: app commands use that window's device names.",
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    inputSchema: { type: "object", properties: {}, additionalProperties: false }, run: () => get("/app/control/clients") },
  ...Object.entries(APP_COMMANDS).map(([action, schema]) => ({
    name: `app_${action}`, description: schema.description,
    annotations: { readOnlyHint: READ_ONLY.has(action), destructiveHint: DESTRUCTIVE.has(action), openWorldHint: !READ_ONLY.has(action) },
    inputSchema: { ...schema, properties: { clientId: { type: "string", minLength: 1, maxLength: 128, description: "App client ID from app_list_clients; needed only when several app windows are open" }, ...schema.properties } },
    ...(ALWAYS_LOADED.has(action) ? { _meta: { "anthropic/alwaysLoad": true } } : {}),
    run: async ({ clientId, ...args }) => post("/app/control/command", { clientId: clientId ?? (await appClient()).clientId, action, args }),
  })),
];
