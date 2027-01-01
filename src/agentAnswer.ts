// What a request to this device's agent ends with when no usable answer comes
// back. The browser's own words for it ("Failed to fetch", "Unexpected token")
// would reach the screen as they are, so they are put in the app's here, once
// for every request.

export const AGENT_UNREACHABLE = "Could not reach PzzaCode's agent on this device. Try again in a moment.";
/** An action may have gone through even though its answer never came. */
export const AGENT_TIMED_OUT = "PzzaCode's agent on this device did not answer in time. It may still be working on it.";
export const AGENT_UNREADABLE = "PzzaCode's agent on this device gave an answer that could not be read. Try again in a moment.";

const named = (error: unknown, name: string) => error instanceof Error && error.name === name;

/** The error to throw for `error`; a request the app itself called off keeps its own. */
export function agentFailure(error: unknown, signal?: AbortSignal | null): unknown {
  if (signal?.aborted) return named(signal.reason, "TimeoutError") ? new Error(AGENT_TIMED_OUT, { cause: error }) : error;
  return new Error(named(error, "SyntaxError") ? AGENT_UNREADABLE : AGENT_UNREACHABLE, { cause: error });
}

/** `response`, whose json() fails in the same words. */
export function readableAnswer(response: Response, signal?: AbortSignal | null): Response {
  const read = response.json.bind(response);
  response.json = () => read().catch((error: unknown) => { throw agentFailure(error, signal); });
  return response;
}
