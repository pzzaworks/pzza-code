// The request for what agents did (POST /session/steps), shared by the route
// and the remote device request (device-agent.js). Plain validation only.
import { SessionAgentsRequestError, sessionAgentsScope } from "./session-agents-query.js";

export const SESSION_STEPS_PATH = "/session/steps";
export const STEPS = ["look", "run", "edit", "pack", "helper", "slip"];
const MAX_SESSIONS = 32;

/** The one form of a request's body; throws when it is not valid. */
export function stepsBody(body) {
  const of = body?.of;
  if (!Array.isArray(of) || !of.length || of.length > MAX_SESSIONS) throw new SessionAgentsRequestError("Invalid sessions");
  return { of: of.map((entry) => {
    const after = entry?.after;
    if (after !== undefined && !(typeof after === "string" && /^[0-9a-f]{12}:\d{1,15}$/.test(after))) throw new SessionAgentsRequestError("Invalid cursor");
    return { ...sessionAgentsScope(entry?.session, entry?.window), ...(after === undefined ? {} : { after }) };
  }) };
}

/** Whether a body is exactly in that form. */
export function validStepsBody(body) {
  try { return JSON.stringify(stepsBody(body)) === JSON.stringify(body); } catch { return false; }
}
