import { SESSION_NAME_MAX_LENGTH } from "../server/lib/session-name.js";

// Room for " 99" after a suggested name.
const NAME_ROOM = SESSION_NAME_MAX_LENGTH - 4;

/** Text as a session name: accents dropped, everything else a session cannot hold turned into a hyphen. */
function asSessionName(text: string): string {
  return text.normalize("NFKD").replace(/\p{M}+/gu, "").replace(/[^A-Za-z0-9_ -]+/g, "-").replace(/^[-\s]+|[-\s]+$/g, "")
    // Not one of the names the app keeps for its own sessions.
    .replace(/^pzza-(?=v-|quick-chat$)/, "").slice(0, NAME_ROOM).trim();
}

/**
 * The name a new session gets when none is typed: its folder's, else its
 * agent's, else "terminal", with the first free number behind it when a
 * session already has it.
 */
export function suggestedSessionName({ folder, agent, taken }: { folder?: string; agent?: string; taken: Iterable<string> }): string {
  const base = asSessionName(folder?.split("/").filter(Boolean).pop() ?? "") || asSessionName(agent ?? "") || "terminal";
  const used = new Set(taken);
  let name = base;
  for (let number = 2; used.has(name); number++) name = `${base} ${number}`;
  return name;
}
