// What the agents of some sessions did since they were last asked, one word a
// step (an edit, a command, a failure), for the app's sounds. Read from the end
// of each agent's own record of its conversation, so it needs no hook in
// anyone's agent settings. No name, path or text ever leaves this module.
import { createHash } from "node:crypto";
import fs from "node:fs";
import { parseJsonl, recordReader } from "./agent-conversations.js";
import { IS_CLIENT } from "./config.js";
import { deviceAgentRequest } from "./device-agent.js";
import { probeAgents, readJson } from "./session-agent-costs.js";
import { SessionAgentsRequestError } from "./session-agents-query.js";
import { findSessionFile } from "./session-cost.js";
import { SESSION_STEPS_PATH, STEPS, stepsBody } from "./session-steps-query.js";
import { SSH_TOKEN } from "./shell.js";

/** Read at most this much of what was added; an agent that wrote more is joined where it is now. */
const TAIL_BYTES = 512 * 1024;
/** How long a session is taken to write to the same file. */
const FILE_MS = 15_000;
const MAX_STEPS = 50;

// The words toolLines (agent-conversations.js) opens a line with.
const WORDS = [
  ["slip", /^Failed:/], ["helper", /^Delegated:/], ["edit", /^(?:Edited|Wrote|Added|Deleted|Applied) /],
  ["look", /^(?:Read|Searched|Fetched)\b/], ["run", /^(?:Ran:|Used )/],
];

/** The steps in some lines of an agent's record, oldest first. */
export function stepsIn(text, read) {
  const { turns, summary } = read(parseJsonl(text));
  const steps = turns.flatMap((turn) => turn.tools).flatMap((line) => WORDS.find(([, word]) => word.test(line))?.[0] ?? []);
  return summary ? [...steps, "pack"] : steps;
}

/** The steps written to `file` after `after` (a cursor from an earlier answer) and the cursor of its end. */
export async function stepsAfter(file, after, read) {
  const name = createHash("sha256").update(file).digest("hex").slice(0, 12);
  let handle;
  try {
    handle = await fs.promises.open(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const stat = await handle.stat();
    if (!stat.isFile()) return null;
    const [known, offset] = (after ?? "").split(":");
    const start = Number(offset);
    if (known !== name || start > stat.size || stat.size - start > TAIL_BYTES) return { cursor: `${name}:${stat.size}`, steps: [] };
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(stat.size - start), 0, stat.size - start, start);
    // A line still being written is read next time.
    const end = buffer.subarray(0, bytesRead).lastIndexOf(10) + 1;
    return { cursor: `${name}:${start + end}`, steps: end ? stepsIn(buffer.subarray(0, end).toString("utf8"), read).slice(-MAX_STEPS) : [] };
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
}

const files = new Map();
// The record the agent in a session's active pane writes to, or null.
async function recordOf({ session, window }, now) {
  const key = `${session}\n${window ?? ""}`;
  const known = files.get(key);
  if (known && now - known.at < FILE_MS) return known.found;
  for (const [entry, { at }] of files) if (now - at >= FILE_MS) files.delete(entry);
  const found = (async () => {
    const agents = await probeAgents({ session, ...(window === undefined ? {} : { window }) }, now);
    const agent = agents.find((entry) => entry.active && entry.state === "busy") ?? agents.find((entry) => entry.active) ?? agents[0];
    const read = agent && recordReader(agent.agent);
    if (!read || typeof agent.cwd !== "string" || !agent.cwd.startsWith("/")) return null;
    const file = await findSessionFile({ ...agent, provider: agent.agent, now });
    return file ? { file, read } : null;
  })().catch(() => null);
  files.set(key, { at: now, found });
  return found;
}

/** One answer per session asked about, in their order; null where there is nothing to read. */
export async function sessionSteps({ of }, now = Date.now()) {
  return { steps: await Promise.all(of.map(async (scope) => {
    const record = await recordOf(scope, now);
    return record ? stepsAfter(record.file, scope.after, record.read) : null;
  })) };
}

const CURSOR = /^[0-9a-f]{12}:\d{1,15}$/;
/** Another device's answer, only as far as it has the right shape. */
export function checkedSteps(value, count) {
  const rows = Array.isArray(value?.steps) ? value.steps : [];
  return { steps: Array.from({ length: count }, (_, at) => {
    const row = rows[at];
    if (!row || typeof row.cursor !== "string" || !CURSOR.test(row.cursor)) return null;
    return { cursor: row.cursor, steps: Array.isArray(row.steps) ? row.steps.filter((step) => STEPS.includes(step)).slice(-MAX_STEPS) : [] };
  }) };
}

/** POST /session/steps { of: [{ session, window?, after? }], host? }. */
export async function sessionStepsRouter(req, res, url, json) {
  if (url.pathname !== SESSION_STEPS_PATH) return false;
  if (req.method !== "POST") { json(res, 405, { error: "Use POST for session steps" }); return true; }
  // A client device's sessions run on its source device, which answers itself.
  if (IS_CLIENT) { json(res, 400, { error: "Session steps are only read on this device." }); return true; }
  let host, body;
  try {
    const { host: device = "", ...rest } = await readJson(req);
    if (typeof device !== "string" || (device && !SSH_TOKEN.test(device))) throw new SessionAgentsRequestError("Invalid device host");
    host = device;
    body = stepsBody(rest);
  } catch (error) {
    json(res, 400, { error: error instanceof SessionAgentsRequestError ? error.message : "Invalid request" });
    return true;
  }
  try {
    json(res, 200, host ? checkedSteps(await deviceAgentRequest(host, SESSION_STEPS_PATH, { method: "POST", body }), body.of.length) : await sessionSteps(body));
  } catch (error) {
    // 404: the device's agent is older than this route.
    json(res, error?.status === 404 ? 404 : 503, { error: "Session steps are unavailable on that device." });
  }
  return true;
}
