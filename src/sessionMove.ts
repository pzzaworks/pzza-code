import { isSessionTile, useStore } from "./state/store";
import { deviceForHost, deviceHost, deviceNameFor, type Device } from "./devices";
import { tileWorkspaceId } from "./workspaces";
import {
  fetchAgentSessions, fetchPaneLines, fetchSessionActivity, handoffSession, killSession,
  type Account, type HandoffCarry, type HandoffResult, type SessionActivity,
} from "./serverApi";
import { createSessionInApp, enqueueLaunch, placeAfter, sessionNameBase, sessionNamesInUse, uniqueSessionName } from "./sessionActions";
import { useSessionAgents } from "./state/sessionAgents";
import { hasPendingPermission } from "./state/permissionPrompts";
import { hasUnsavedEditors } from "./editorChanges";
import { tileGitTarget } from "./tileGit";
import { rowAgent } from "./ui/LiveSessionIcon";
import { notify } from "./state/notifications";
import { sendPromptToTile } from "./terminal/broadcast";
import { tileTitle } from "./sessionMeta";
import { agentTakesPrompt, sessionAgent, sessionAgentMode, type SessionAgentChoice, type SessionAgentId } from "../server/lib/session-agents.js";
import { CARRY_AGENT_IDS, FOLDER_AGENT_IDS, READABLE_AGENT_IDS } from "../server/lib/handoff-agents.js";
import { launchAccount } from "./agentAccounts";
import { useTasks } from "./tasks/taskStore";

// Handing a terminal session over: to another device, another account,
// another agent, or any mix of them. A running process cannot change hands,
// so the handoff carries what the session is made of and starts it again:
// - the Git checkout it works in, when it changes device: branch, commits
//   origin lacks, and every uncommitted file (server/lib/session-move.js);
// - for the same Claude Code or Codex agent, the conversation itself, copied
//   into the target account folder and reopened by its id
//   (server/lib/session-carry.js);
// - for any other agent of the catalog, a handoff brief written on the
//   target device: the original request, the conversation so far as the
//   source agent's own store has it, the plan and the working tree's state,
//   or the end of the terminal's history when the store cannot be read
//   (server/lib/session-handoff.js). The new agent starts pointed at it.
// It waits for Claude Code to be idle between turns, so no turn, subagent or
// permission prompt is cut off. The original session is stopped only after
// the new one started, and only if nobody used it meanwhile; otherwise it is
// left running.

const SHELLS = new Set(["zsh", "bash", "fish", "sh", "dash", "ksh", "mksh", "tcsh", "csh", "nu", "xonsh", "elvish", "login"]);
const isShell = (command: string) => SHELLS.has((command || "").toLowerCase().replace(/^-/, "").split("/").pop() || "");

const carries = (agent: SessionAgentId | null): boolean => !!agent && CARRY_AGENT_IDS.includes(agent);
const readable = (agent: SessionAgentId | null): boolean => !!agent && READABLE_AGENT_IDS.includes(agent);
const readsFolder = (agent: SessionAgentId | null): boolean => !!agent && FOLDER_AGENT_IDS.includes(agent);

/** One conversation the source session can be handed over with. */
export interface HandoffConversation {
  id: string;
  /** Its summary or first prompt; empty when unknown. */
  title: string;
  /** Epoch ms of its last activity; 0 when unknown. */
  lastAt: number;
  /** The account folder it sits in (Claude Code and Codex); null for the default one. */
  account: string | null;
}

/** A session that can be handed over now, or is only waiting for its agent to finish. */
export interface HandoffPlan {
  tileId: string;
  session: string;
  /** The device it runs on ("" = this device). */
  host: string;
  folder: string;
  /** The agent running in it; null for a shell prompt. */
  agent: SessionAgentId | null;
  /** The catalog mode it runs in; null for a shell. */
  mode: string | null;
  /** The conversation it is in, when known (Claude Code reports it; others are read from their store). */
  conversation: HandoffConversation | null;
  /** The agent's recent conversations in this folder, newest first, to pick from when it is not reported. */
  conversations: HandoffConversation[];
  /** Whether the conversation was reported by the running agent itself. */
  reported: boolean;
  /** Why the same conversation cannot be carried in its own format; null when it can. */
  carryBlocked: string | null;
  /** Whether a handoff brief can include the conversation, not only the terminal's history. */
  readable: boolean;
  /** When Claude Code's idle status last changed, to tell later whether it was used. */
  statusSince: number | null;
  /** Why it has to wait (the agent is mid-turn or asking for permission); null when it can go now. */
  wait: string | null;
  /** False when PzzaCode cannot tell whether the agent is mid-turn (every agent but Claude Code). */
  idleKnown: boolean;
}

export type HandoffCheck = { ok: true; plan: HandoffPlan } | { ok: false; reason: string };

/** Where and to what a session is handed over. */
export interface HandoffTarget {
  device: Device;
  /** The agent that takes over; null keeps a shell. */
  agent: SessionAgentId | null;
  mode: string | null;
  /** The account on the target device (Claude Code and Codex); null for the default one. */
  account: Account | null;
  carry: HandoffCarry;
}

/** Devices a tile's session can move to: every enabled device except its own. */
export function moveTargets(tileId: string): Device[] {
  const state = useStore.getState();
  const tile = state.tiles.filter(isSessionTile).find((item) => item.id === tileId);
  if (!tile) return [];
  const host = tile.host ?? state.connection.host ?? "";
  return state.activeDevices.filter((device) => deviceHost(device) !== host);
}

/** Devices a tile's session can be handed to: every enabled device, its own included (for another agent or account). */
export function handoffDevices(): Device[] {
  return useStore.getState().activeDevices;
}

function conversationOf(row: { id: string; title?: string; lastAt?: number; account?: string }): HandoffConversation {
  return { id: row.id, title: row.title ?? "", lastAt: row.lastAt ?? 0, account: row.account ?? null };
}

/**
 * Whether a tile's session can be handed over, read fresh from its device:
 * one window with one pane, at a shell prompt or running a catalog agent, in
 * a known folder. For an agent that does not report its conversation, the
 * newest ones its store has for the folder are offered.
 */
export async function checkHandoff(tileId: string, signal?: AbortSignal): Promise<HandoffCheck> {
  const state = useStore.getState();
  const tile = state.tiles.filter(isSessionTile).find((item) => item.id === tileId);
  if (!tile) return { ok: false, reason: "This tile is no longer open." };
  const session = tile.session ?? tile.name;
  const host = tile.host ?? state.connection.host ?? "";
  if (!deviceForHost(state.activeDevices, host)) return { ok: false, reason: "This tile's device is turned off or no longer configured." };
  if (hasUnsavedEditors([tileId])) return { ok: false, reason: "Save or discard this tile's open editor changes first." };
  const target = tileGitTarget(tileId);
  if (!target) return { ok: false, reason: "This session's folder is not known yet. Try again in a moment." };

  let rows: SessionActivity[];
  try {
    rows = (await fetchSessionActivity(host, signal)).filter((row) => row.session === session);
  } catch {
    return { ok: false, reason: "Could not read what this session is running." };
  }
  if (!rows.length) return { ok: false, reason: "This session is not running on its device." };
  // Everything in the session stops on the source, so only what the handoff
  // can start again is allowed in it.
  if (rows.length > 1) return { ok: false, reason: `This session has ${rows.length} windows. Only a session with one window can be handed over; close the others first.` };
  const [row] = rows;
  if ((row.panes ?? 1) > 1) return { ok: false, reason: "This session's window is split into panes. Only a single-pane session can be handed over." };

  const base = { tileId, session, host, folder: target.folder };
  const agent = rowAgent(row) ?? null;
  if (!agent) {
    if (!isShell(row.command)) return { ok: false, reason: `This session is running ${row.command || "a program"}. Stop it first; only a coding agent or a shell prompt can be handed over.` };
    return {
      ok: true,
      plan: { ...base, agent: null, mode: null, conversation: null, conversations: [], reported: false, carryBlocked: "A shell has no conversation.", readable: false, statusSince: null, wait: null, idleKnown: true },
    };
  }

  const definition = sessionAgent(agent);
  const launch = row.launch;
  const remembered = useSessionAgents.getState().agents[tileId];
  const known = (mode: string | null | undefined): mode is string => !!mode && !!definition?.modes.some((item) => item.id === mode);
  const mode = known(launch?.mode) ? launch.mode : remembered?.id === agent && known(remembered.mode) ? remembered.mode : definition?.defaultMode ?? null;

  let conversation: HandoffConversation | null = null;
  let conversations: HandoffConversation[] = [];
  let reported = false;
  if (agent === "claude" && launch?.conversation) {
    conversation = { id: launch.conversation, title: "", lastAt: 0, account: launch.account ?? null };
    reported = true;
  } else if (readable(agent)) {
    // The agent does not say which conversation it is in: its store's newest
    // ones in this folder (the running one is normally the newest).
    try {
      const listed = await fetchAgentSessions(host, { agent, cwd: target.folder, limit: 8 }, signal);
      conversations = listed.sessions.filter((item) => item.agent === agent).map(conversationOf);
      conversation = conversations[0] ?? null;
    } catch {
      /* the brief then works from the terminal's history */
    }
  }

  const carryBlocked = !carries(agent) ? `${definition?.label ?? agent} keeps its conversations where they cannot be copied, so another agent or device picks it up from a handoff brief.`
    : launch?.accountUnusable ? `${definition?.label ?? agent} runs with an account folder PzzaCode cannot pass on.`
      : !conversation ? `${definition?.label ?? agent} has not reported a conversation yet. Send it a message first, or wait a moment.`
        : null;
  const idleKnown = agent === "claude" && !!launch?.conversation;
  const wait = hasPendingPermission(tileId) ? `${definition?.label ?? "The agent"} is waiting for a permission answer.`
    : idleKnown && launch?.status !== "idle" ? "Claude Code is in the middle of a turn." : null;
  return {
    ok: true,
    plan: {
      ...base, agent, mode, conversation, conversations, reported, carryBlocked,
      readable: readsFolder(agent) || (readable(agent) && !!conversation),
      statusSince: idleKnown ? launch?.statusSince ?? null : null, wait, idleKnown,
    },
  };
}

/** Resolves once the session can be handed over now (re-checked every few seconds), or with why it cannot. */
export async function waitUntilReady(tileId: string, signal: AbortSignal, onCheck?: (check: HandoffCheck) => void): Promise<HandoffCheck> {
  for (;;) {
    const check = await checkHandoff(tileId, signal);
    onCheck?.(check);
    if (!check.ok || !check.plan.wait) return check;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(resolve, 3000);
      signal.addEventListener("abort", () => { clearTimeout(timer); reject(new DOMException("Aborted", "AbortError")); }, { once: true });
    });
  }
}

/**
 * What a handoff runs with after the session was read again: the fresh plan,
 * with the conversation the user picked. An agent that reports its own
 * conversation is always handed over with the one it is in now (it can start
 * another while the handoff waits). Throws when something else runs there by
 * then, since every choice was made for `seen`.
 */
export function refreshPlan(seen: HandoffPlan, fresh: HandoffPlan): HandoffPlan {
  if (fresh.agent !== seen.agent) throw new Error("Something else runs in this session now. Close this and hand it over again.");
  if (fresh.reported || !seen.conversation) return fresh;
  const picked = seen.conversation;
  return { ...fresh, conversation: fresh.conversations.find((item) => item.id === picked.id) ?? picked };
}

/** The account folder name, as the target's account list must have it to keep the same account. */
const folderName = (dir: string | null) => (dir ? dir.slice(dir.lastIndexOf("/") + 1) : "");

/**
 * The account a target starts with when nothing was picked: for the same
 * agent, the folder of the same name on the target device when it has one;
 * otherwise the agent's default account.
 */
export function defaultTargetAccount(plan: HandoffPlan, agent: SessionAgentId | null, accounts: Account[]): Account | null {
  if (!agent || agent !== plan.agent || !plan.conversation?.account) return null;
  const name = folderName(plan.conversation.account);
  return accounts.find((account) => account.provider === agent && folderName(account.dir) === name && !/^\.(claude|codex)$/.test(name)) ?? null;
}

/** What can travel to a target, and why not when it cannot. */
export function carryChoices(plan: HandoffPlan, target: Omit<HandoffTarget, "carry">): Record<HandoffCarry, string | null> {
  const sameDevice = deviceHost(target.device) === plan.host;
  const sameAccount = (target.account?.dir ?? null) === (plan.conversation?.account ?? null);
  return {
    conversation: !plan.agent || target.agent !== plan.agent ? "Only the same agent can continue the same conversation."
      : plan.carryBlocked ?? (sameDevice && sameAccount ? "Choose another account or device to continue the conversation there." : null),
    brief: target.agent ? null : "Choose the agent that picks the session up.",
    none: plan.agent || target.agent ? "An agent session goes with its conversation or a handoff brief."
      : sameDevice ? "Choose another device to move the shell to." : null,
  };
}

/** The best way for a target: the same conversation when it can be carried, else a brief, else only the work. */
export function defaultCarry(plan: HandoffPlan, target: Omit<HandoffTarget, "carry">): HandoffCarry | null {
  const choices = carryChoices(plan, target);
  return (["conversation", "brief", "none"] as const).find((carry) => choices[carry] === null) ?? null;
}

/** `verify` starts once the new tile is open: nothing after it needs the user to wait. */
export type HandoffPhase = "work" | "start" | "verify" | "prompt" | "stop";

export interface HandoffOutcome {
  tileId: string;
  result: HandoffResult;
  /** False when the agent was not seen running in the new session: the original is then left alone. */
  started: boolean;
  /** False when the original session was left running: the new one is not under way, or the original was used meanwhile. */
  stopped: boolean;
  /** False when the handoff prompt could not be typed into an agent that takes no starting prompt. */
  prompted: boolean;
}

// The screen a session shows, to tell afterwards whether anyone used it
// while it was being handed over (agents other than Claude Code report no
// status). Null when it cannot be read.
async function screenOf(plan: HandoffPlan): Promise<string | null> {
  try {
    return (await fetchPaneLines(plan.session, undefined, plan.host || undefined)).join("\n");
  } catch {
    return null;
  }
}

// How long the new session's agent may take to come up: it can stop at a
// question of its own first (folder trust, a sign-in) that the user answers.
const TAKEOVER_MS = 3 * 60_000;
const TAKEOVER_POLL_MS = 1500;

/**
 * Whether one reading of the new session shows its agent has taken over:
 * Claude Code once it reports the conversation it is in (the carried one,
 * when one was carried), which it does only past its startup questions; any
 * other agent, which reports nothing, once it runs.
 */
export function takenOver(row: SessionActivity | undefined, agent: SessionAgentId, conversation: string | null): boolean {
  if (!row || rowAgent(row) !== agent) return false;
  if (agent !== "claude") return true;
  const reported = row.launch?.conversation;
  return !!reported && (conversation === null || reported.toLowerCase() === conversation.toLowerCase());
}

// Waits until the new session's agent has taken over. Two readings in a row
// must say so: a CLI that starts and exits at once never counts.
async function waitForTakeover(host: string, session: string, agent: SessionAgentId, conversation: string | null, signal?: AbortSignal): Promise<boolean> {
  const deadline = Date.now() + TAKEOVER_MS;
  let seen = 0;
  while (Date.now() < deadline && !signal?.aborted) {
    try {
      const row = (await fetchSessionActivity(host)).find((entry) => entry.session === session);
      seen = takenOver(row, agent, conversation) ? seen + 1 : 0;
      if (seen >= 2) return true;
    } catch {
      /* the next poll tries again */
    }
    await new Promise((resolve) => setTimeout(resolve, TAKEOVER_POLL_MS));
  }
  return false;
}

// An agent that takes no starting prompt is given the handoff prompt once it
// runs in its terminal: typed and submitted like a broadcast.
async function promptRunning(tileId: string, prompt: string): Promise<boolean> {
  // Give its interface a moment to draw its input box.
  await new Promise((resolve) => setTimeout(resolve, 2500));
  return sendPromptToTile(tileId, prompt).then(() => true, () => false);
}

/**
 * Hands a session that checkHandoff found ready over to `target`: its work,
 * conversation or brief, then a new session there, placed right after the
 * original tile in the same workspace with the same title. The original is
 * stopped only once the new session's agent is seen running, so a handoff
 * whose agent does not start never loses the session. Resolves to the new tile.
 */
export async function runHandoff(plan: HandoffPlan, target: HandoffTarget, onPhase?: (phase: HandoffPhase) => void, signal?: AbortSignal): Promise<HandoffOutcome> {
  if (plan.wait) throw new Error(plan.wait);
  const choice = carryChoices(plan, target)[target.carry];
  if (choice) throw new Error(choice);
  const to = deviceHost(target.device);
  const agent = target.agent ? sessionAgent(target.agent) : undefined;
  if (target.agent && !agent) throw new Error("Choose a supported agent.");
  if (target.account && target.account.provider !== target.agent) throw new Error("That account belongs to another agent.");
  const before = plan.idleKnown || !plan.agent ? null : await screenOf(plan);

  onPhase?.("work");
  const conversation = plan.conversation && (readable(plan.agent) || target.carry === "conversation") ? plan.conversation : null;
  const result = await handoffSession({
    from: plan.host, to, folder: plan.folder, session: plan.session, carry: target.carry,
    source: {
      agent: plan.agent,
      ...(conversation ? { conversation: conversation.id, ...(conversation.account && carries(plan.agent) ? { account: conversation.account } : {}) } : {}),
    },
    target: { agent: target.agent, ...(target.account ? { account: target.account.dir } : {}) },
  }, signal);

  onPhase?.("start");
  const state = useStore.getState();
  const source = state.tiles.find((tile) => tile.id === plan.tileId);
  const workspaceId = source ? tileWorkspaceId(state, source) : undefined;
  const name = uniqueSessionName(sessionNameBase(plan.session), await sessionNamesInUse(to));
  let launch: SessionAgentChoice | undefined;
  if (agent) {
    const mode = sessionAgentMode(agent, target.mode ?? undefined).id;
    // The agent takes its account folder on its command line (CLAUDE_CONFIG_DIR,
    // CODEX_HOME), so a restore or resume keeps it; the default one needs none.
    const account = launchAccount(agent.id, target.account?.dir);
    const agentAccount = account ? { account } : {};
    if (target.carry === "conversation" && result.conversation) launch = { id: agent.id, mode, session: result.conversation.id, ...agentAccount };
    else if (result.brief && agentTakesPrompt(agent)) launch = { id: agent.id, mode, prompt: result.brief.prompt, ...agentAccount };
    else launch = { id: agent.id, mode, ...agentAccount };
  }
  const tileId = await enqueueLaunch(() => createSessionInApp({
    name, deviceId: target.device.id, workspaceId, cwd: result.folder,
    ...(launch ? { agent: launch } : {}),
  }));
  placeAfter(tileId, plan.tileId);
  const title = useStore.getState().tileTitles[plan.tileId];
  if (title) useStore.getState().renameTile(tileId, title);

  onPhase?.("verify");
  const started = !agent || await waitForTakeover(to, name, agent.id, target.carry === "conversation" ? result.conversation?.id ?? null : null, signal);
  let prompted = true;
  if (agent && result.brief && !agentTakesPrompt(agent)) {
    onPhase?.("prompt");
    prompted = started && await promptRunning(tileId, result.brief.prompt);
  }
  if (!started || !prompted) return { tileId, result, started, stopped: false, prompted };

  onPhase?.("stop");
  const stopped = await stopIfUnused(plan, before, () => {
    // A task whose agent goes on in the same folder goes on with it.
    if (to !== plan.host || result.folder !== plan.folder) return;
    useTasks.getState().renameSession(to, plan.session, name, { [plan.tileId]: tileId }, launch ? { id: launch.id, mode: launch.mode, ...(launch.account ? { account: launch.account } : {}) } : undefined);
  });
  // The new session's own name can carry a number while the original held it.
  if (stopped && !title && name !== plan.session) useStore.getState().renameTile(tileId, tileTitle(plan.session));
  return { tileId, result, started, stopped, prompted };
}

// The original session is stopped only when it still sits where the handoff
// found it: Claude Code in the same conversation, idle since the same moment;
// another agent still running with the same screen; or a shell still at its
// prompt. Anything typed into it meanwhile keeps it running. `gone` runs once
// it has ended, right before its tile closes.
async function stopIfUnused(plan: HandoffPlan, screen: string | null, gone: () => void): Promise<boolean> {
  let row: SessionActivity | undefined;
  try {
    row = (await fetchSessionActivity(plan.host)).find((entry) => entry.session === plan.session);
  } catch {
    return false;
  }
  if (!row) {
    // Already gone: only its tile is left.
    gone();
    useStore.getState().closeTile(plan.tileId);
    return true;
  }
  let unchanged: boolean;
  if (!plan.agent) unchanged = !rowAgent(row) && isShell(row.command);
  else if (plan.idleKnown) unchanged = row.launch?.conversation === plan.conversation?.id && row.launch?.status === "idle" && (row.launch?.statusSince ?? null) === plan.statusSince;
  else unchanged = rowAgent(row) === plan.agent && screen !== null && (await screenOf(plan)) === screen;
  if (!unchanged || hasPendingPermission(plan.tileId)) return false;
  try {
    await killSession(plan.session, undefined, plan.host);
  } catch {
    // Its device did not answer: the session stays, and the notice says so.
    return false;
  }
  gone();
  useStore.getState().closeTile(plan.tileId);
  return true;
}

const accountLabel = (account: Account | null) => (account ? account.email ?? account.label : "the default account");

/** The notice after a handoff: where the session went, to what, and what came along. */
export function notifyHandoff(plan: HandoffPlan, target: HandoffTarget, outcome: HandoffOutcome): void {
  const { result } = outcome;
  const devices = useStore.getState().devices;
  const from = deviceNameFor(devices, plan.host || undefined);
  const sourceLabel = plan.agent ? sessionAgent(plan.agent)?.label ?? plan.agent : "the shell";
  const targetLabel = target.agent ? sessionAgent(target.agent)?.label ?? target.agent : "a shell";
  const moved = deviceHost(target.device) !== plan.host;
  const parts: string[] = [];
  if (target.carry === "conversation") {
    parts.push(`${plan.session} continues its ${targetLabel} conversation${moved ? ` on ${target.device.name}` : ""} under ${accountLabel(target.account)}.`);
  } else if (target.carry === "brief") {
    parts.push(`${targetLabel}${moved ? ` on ${target.device.name}` : ""}${target.account ? ` (${accountLabel(target.account)})` : ""} picks up ${plan.session} from ${sourceLabel}.`);
    parts.push(result.brief?.transcript ? `Its handoff has the conversation so far (${result.brief.turns} ${result.brief.turns === 1 ? "turn" : "turns"}) and the working tree.` : "Its handoff has the working tree and the end of the terminal's history.");
  } else {
    parts.push(`${plan.session} now runs on ${target.device.name}.`);
  }
  const work = result.work;
  if (work?.changes) parts.push(`${work.changes} uncommitted ${work.changes === 1 ? "file" : "files"} came along${work.branch ? ` on ${work.branch}` : ""}.`);
  if (work?.skipped) parts.push(`${work.skipped} untracked ${work.skipped === 1 ? "file was" : "files were"} too large to carry and stayed on ${from}.`);
  if (work?.backup) parts.push(`What the checkout on ${target.device.name} had of its own is saved as checkpoint ${work.backup}.`);
  if (work?.replaced) parts.push(`Its local ${work.branch} branch was replaced; the old one is kept at refs/pzzacode/move-replaced.`);
  if (!outcome.prompted) parts.push(`Its handoff prompt was not typed. Point it at ${result.brief?.path}.`);
  if (!outcome.started) {
    notify({
      category: "app", title: "Handoff needs a look", target: { tileId: outcome.tileId },
      body: `${targetLabel} was not seen running in the new session yet, so the original is still running on ${from}. Check the new tile, then close the one you don't need. ${parts.slice(1).join(" ")}`.trim(),
    });
    return;
  }
  if (!outcome.stopped) parts.push(outcome.prompted ? `The original session was used meanwhile or could not be stopped, so it is still running on ${from}.` : `The original session is still running on ${from}.`);
  notify({ category: "app", title: target.carry === "none" || (target.agent === plan.agent && moved && !target.account) ? "Session moved" : "Session handed over", body: parts.join(" "), target: { tileId: outcome.tileId } });
}
