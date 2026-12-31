// What a bot's agent answered, from the agent's own records of the
// conversation (agent-conversations.js). A pane may show no more than the end
// of a reply, among other things, and says nothing about when a turn is over;
// the records have both. Agents that keep none are read from the screen.
//
// Only Claude Code says which conversation a session is in. For the others it
// is the one whose newest order is the bot's.
import { createRemoteAgentSessions, listAgentSessions } from "./agent-sessions.js";
import { FOLDER_AGENT_IDS, READABLE_AGENT_IDS } from "./handoff-agents.js";
import { sourceConversation } from "./session-handoff.js";

/** Clocks of two devices may differ. On this one an older conversation with the same order, such as a daily job's, is not taken for the new one. */
const SLACK_MS = 10 * 60000, OWN_SLACK_MS = 1000;
/** Conversations looked into for an order. */
const LOOKS = 6;
/** The end of a long order is enough to know it by. */
const KNOWN_BY = 200;

export const keepsRecords = (agent) => READABLE_AGENT_IDS.includes(agent) || FOLDER_AGENT_IDS.includes(agent);

const flat = (text) => text.replace(/\s+/g, " ").trim();

/** Whether the newest thing the user said in a conversation is `order`. */
export function answersTo(conversation, order) {
  const wanted = flat(order).slice(-KNOWN_BY);
  const asked = conversation?.turns.findLast(turn => turn.role === "user")?.text;
  return !!wanted && !!asked && flat(asked).endsWith(wanted);
}

const remoteSessions = createRemoteAgentSessions();
const sessionsOn = (host, query) => (host ? remoteSessions(host, query) : listAgentSessions(query));

/**
 * One conversation of an agent as { id, reply, wakeups }: the one called `id`, and with
 * an `order` only if that is the newest one in it, else the one it is in,
 * among those used since. Null when there is none; throws when a device
 * cannot tell.
 */
export async function findConversation(host, { agent, account, cwd, id, order, since }, { read = sourceConversation, list = sessionsOn } = {}) {
  if (!keepsRecords(agent)) return null;
  const at = cwd.startsWith("/") ? { cwd } : {};
  const open = async (one) => {
    const conversation = await read(host, { agent, ...(one ? { id: one } : {}), ...(account ? { account } : {}), ...at });
    return conversation && (order === undefined || answersTo(conversation, order)) ? { id: one, reply: conversation.reply ?? null, ...(conversation.wakeups ? { wakeups: conversation.wakeups } : {}) } : null;
  };
  // Aider keeps one history in the folder.
  if (FOLDER_AGENT_IDS.includes(agent)) return at.cwd ? open(null) : null;
  const known = id ? await open(id) : null;
  if (known || order === undefined) return known;
  const { sessions } = await list(host, { agent, ...at, since: Math.max(0, since - (host ? SLACK_MS : OWN_SLACK_MS)), limit: LOOKS, fresh: true });
  for (const session of sessions) {
    if (session.id === id) continue;
    const found = await open(session.id);
    if (found) return found;
  }
  return null;
}
