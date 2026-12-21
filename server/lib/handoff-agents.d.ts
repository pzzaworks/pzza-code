// What a session handoff can do with each catalog agent (handoff-agents.js).
import type { SessionAgentId } from "./session-agents.js";

/** Agents whose conversation can be copied to another account folder or device and reopened there by its id. */
export const CARRY_AGENT_IDS: readonly SessionAgentId[];
/** Agents whose past conversations a device can read back by id for a handoff brief. */
export const READABLE_AGENT_IDS: readonly SessionAgentId[];
/** Agents whose conversation is read from the session's folder, without an id. */
export const FOLDER_AGENT_IDS: readonly SessionAgentId[];
/** A conversation id as any agent writes it. */
export const CONVERSATION_ID: RegExp;
/** The folder name of an agent's account folders, for agents that have them. */
export const ACCOUNT_FOLDERS: Readonly<Partial<Record<SessionAgentId, string>>>;
