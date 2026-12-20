// Requests for a tmux session's agents (GET /session/agents/cost, POST
// /session/agents/compact) and their canonical forms, shared by the route and
// the remote device request (device-agent.js). Plain validation only: no file,
// process or network access.
import { PaneModeRequestError, paneTarget } from "./pane-mode.js";

export const SESSION_AGENTS_COST_PATH = "/session/agents/cost";
export const SESSION_AGENTS_COMPACT_PATH = "/session/agents/compact";
const PANE_ID = /^%\d{1,9}$/;

export class SessionAgentsRequestError extends Error {}

// Validates { session, window } from a query string or a JSON body; the
// window is optional (a session tile shows every window of its session).
export function sessionAgentsScope(session, windowValue) {
  let window;
  if (windowValue !== undefined && windowValue !== null && windowValue !== "") {
    window = typeof windowValue === "string" && /^\d{1,6}$/.test(windowValue) ? Number(windowValue) : windowValue;
  }
  try {
    paneTarget(session, window);
  } catch (error) {
    if (error instanceof PaneModeRequestError) throw new SessionAgentsRequestError(error.message);
    throw error;
  }
  return { session, ...(window === undefined ? {} : { window }) };
}

// Validates the body of POST /session/agents/compact as a device answers it:
// a body that still names a host is refused, so a request never hops on.
export function compactRequest(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new SessionAgentsRequestError("Invalid request");
  if (body.host !== undefined && body.host !== "") throw new SessionAgentsRequestError("Agents are only compacted on this device.");
  const scope = sessionAgentsScope(body.session, body.window ?? undefined);
  if (typeof body.pane !== "string" || !PANE_ID.test(body.pane)) throw new SessionAgentsRequestError("Invalid pane");
  // queue: send once the agent is idle; cancel: drop the pane's queued compact.
  for (const flag of ["queue", "cancel"]) {
    if (body[flag] !== undefined && typeof body[flag] !== "boolean") throw new SessionAgentsRequestError(`Invalid ${flag}`);
  }
  if (body.queue && body.cancel) throw new SessionAgentsRequestError("Queue or cancel, not both");
  // after: the time (epoch ms) of the context reading that asked for this
  // compact (auto compact); it is skipped when the pane was compacted since.
  if (body.after !== undefined && !(Number.isSafeInteger(body.after) && body.after > 0)) throw new SessionAgentsRequestError("Invalid after");
  if (body.after !== undefined && body.cancel) throw new SessionAgentsRequestError("Cancel takes no after");
  return { ...scope, pane: body.pane, ...(body.queue ? { queue: true } : {}), ...(body.cancel ? { cancel: true } : {}), ...(body.after !== undefined ? { after: body.after } : {}) };
}

/** The one form of GET /session/agents/cost sent to another device: session, window, fresh, in that order. */
export function sessionAgentsCostEndpoint(scope, fresh = false) {
  const params = new URLSearchParams({ session: scope.session });
  if (scope.window !== undefined) params.set("window", String(scope.window));
  if (fresh) params.set("fresh", "1");
  return `${SESSION_AGENTS_COST_PATH}?${params}`;
}

/** Whether an endpoint is exactly the canonical form of a valid cost request. */
export function validSessionAgentsCostEndpoint(endpoint) {
  if (typeof endpoint !== "string" || !endpoint.startsWith(`${SESSION_AGENTS_COST_PATH}?`)) return false;
  const params = new URLSearchParams(endpoint.slice(SESSION_AGENTS_COST_PATH.length + 1));
  for (const key of params.keys()) if (!["session", "window", "fresh"].includes(key)) return false;
  const fresh = params.get("fresh");
  if (fresh !== null && fresh !== "1") return false;
  try {
    return sessionAgentsCostEndpoint(sessionAgentsScope(params.get("session"), params.get("window")), fresh === "1") === endpoint;
  } catch {
    return false;
  }
}

/** The one body of POST /session/agents/compact sent to another device, or null when it is not valid. */
export function compactBody(request) {
  try {
    const valid = compactRequest(request);
    return { session: valid.session, ...(valid.window === undefined ? {} : { window: valid.window }), pane: valid.pane, ...(valid.queue ? { queue: true } : {}), ...(valid.cancel ? { cancel: true } : {}), ...(valid.after !== undefined ? { after: valid.after } : {}) };
  } catch {
    return null;
  }
}
