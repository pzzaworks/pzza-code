// What a session handoff can do with each catalog agent, shared by the device
// agent (agent-conversations.js, session-carry.js, session-handoff.js) and the
// app, so both sides agree. Plain data: the app imports it in the browser.

/**
 * Agents whose conversation can be copied in their own format to another
 * account folder or device and reopened there by its id: they keep it in
 * files under one config folder that an environment variable picks
 * (CLAUDE_CONFIG_DIR, CODEX_HOME).
 */
export const CARRY_AGENT_IDS = ["claude", "codex"];

/** Agents whose past conversations a device can read back by id for a handoff brief. */
export const READABLE_AGENT_IDS = ["claude", "codex", "opencode", "kilo", "gemini", "qwen", "pi", "kimi", "goose", "crush"];

/** Agents whose conversation is read from the session's folder, without an id. */
export const FOLDER_AGENT_IDS = ["aider"];

/** A conversation id as any agent writes it: plain id characters, never a flag. */
export const CONVERSATION_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;

/** The folder name of an agent's account folders (`<name>` or `<name>-<suffix>` in the home folder), for agents that have them. */
export const ACCOUNT_FOLDERS = { claude: ".claude", codex: ".codex" };
