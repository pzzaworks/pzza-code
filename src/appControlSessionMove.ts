import { registerAppControlHandler, registerAppControlState } from "./appControlRuntime";
import { useStore } from "./state/store";
import { deviceHost } from "./devices";
import { fetchAccounts, type HandoffCarry } from "./serverApi";
import {
  carryChoices, checkHandoff, defaultCarry, defaultTargetAccount, notifyHandoff, refreshPlan, runHandoff, waitUntilReady,
  type HandoffCheck, type HandoffTarget,
} from "./sessionMove";
import { sessionAgent, sessionAgentMode, type SessionAgentId } from "../server/lib/session-agents.js";
import { ACCOUNT_FOLDERS } from "../server/lib/handoff-agents.js";

// App control for handing a session over to another device, agent or
// account. A handoff can outlast an app command, so the command starts it and
// returns; its progress is read from get_state runtime.sessionHandoffs (the
// newest few, newest first).

type HandoffStatus = "waiting" | "running" | "done" | "failed" | "cancelled";
interface HandoffRecord {
  handoffId: string;
  tileId: string;
  deviceId: string;
  agent: SessionAgentId | null;
  carry: HandoffCarry;
  status: HandoffStatus;
  newTileId?: string;
  agentStarted?: boolean;
  originalStopped?: boolean;
  error?: string;
}

const KEEP = 10;
const handoffs: HandoffRecord[] = [];
const running = new Map<string, AbortController>();

function update(handoffId: string, patch: Partial<HandoffRecord>): void {
  const record = handoffs.find((item) => item.handoffId === handoffId);
  if (record) Object.assign(record, patch);
}

/** The tile's own device when the command names none. */
function tileDeviceId(tileId: string): string | undefined {
  const state = useStore.getState();
  const tile = state.tiles.find((item) => item.id === tileId);
  const host = tile?.host ?? state.connection.host ?? "";
  return state.activeDevices.find((device) => deviceHost(device) === host)?.id;
}

/** Why a tile cannot be handed to a device right now, checked before the user is asked. */
export function handoffRequestBlocker(tileId: string, deviceId: string | undefined): string | null {
  if (!useStore.getState().tiles.some((tile) => tile.id === tileId)) return "Unknown open tile.";
  if ([...running.keys()].some((id) => handoffs.find((item) => item.handoffId === id)?.tileId === tileId)) return "This tile is already being handed over.";
  const target = deviceId ?? tileDeviceId(tileId);
  if (!target || !useStore.getState().activeDevices.some((device) => device.id === target)) return "Choose an enabled device.";
  return null;
}

/**
 * The target a command asks for, filled in the way the dialog does: the
 * tile's device, the same agent and mode, the account of the same name on
 * the target, and the best way to carry it.
 */
async function resolveTarget(check: Extract<HandoffCheck, { ok: true }>, args: Record<string, unknown>): Promise<HandoffTarget> {
  const { plan } = check;
  const deviceId = (args.deviceId as string | undefined) ?? tileDeviceId(plan.tileId);
  const device = useStore.getState().activeDevices.find((item) => item.id === deviceId);
  if (!device) throw new Error("That device is turned off or no longer configured.");
  const agent = args.agent === undefined ? plan.agent : args.agent === "terminal" ? null : sessionAgent(args.agent)?.id ?? null;
  if (args.agent !== undefined && args.agent !== "terminal" && !agent) throw new Error("Choose a supported agent.");
  const definition = agent ? sessionAgent(agent) : undefined;
  const modeArg = args.mode as string | undefined;
  if (modeArg !== undefined && !definition?.modes.some((item) => item.id === modeArg)) throw new Error(`Choose one of ${definition?.label ?? "the agent"}'s modes.`);
  const mode = definition ? sessionAgentMode(definition, modeArg ?? (agent === plan.agent ? plan.mode : undefined)).id : null;
  let account = null;
  if (agent && Object.prototype.hasOwnProperty.call(ACCOUNT_FOLDERS, agent)) {
    const accounts = await fetchAccounts(deviceHost(device)).catch(() => []);
    if (typeof args.account === "string" && args.account) {
      account = accounts.find((item) => item.provider === agent && item.dir === args.account) ?? null;
      if (!account) {
        const known = accounts.filter((item) => item.provider === agent).map((item) => item.dir);
        throw new Error(`${device.name} has no ${definition?.label} account at ${args.account}. ${known.length ? `Its accounts: ${known.join(", ")}.` : "It has none besides the default one."}`);
      }
    } else if (args.account === undefined) {
      account = defaultTargetAccount(plan, agent, accounts);
    }
  } else if (typeof args.account === "string" && args.account) {
    throw new Error(`${definition?.label ?? "This agent"} has no accounts to choose from.`);
  }
  const partial = { device, agent, mode, account };
  const carry = (args.carry as HandoffCarry | undefined) ?? defaultCarry(plan, partial);
  if (!carry) throw new Error("Choose another device, agent or account to hand the session to.");
  const blocked = carryChoices(plan, partial)[carry];
  if (blocked) throw new Error(blocked);
  return { ...partial, carry };
}

export function initSessionMoveAppControlHandlers(): () => void {
  const cleanups = [
    registerAppControlState("sessionHandoffs", () => handoffs.map((item) => ({ ...item }))),
    registerAppControlHandler("hand_off_session", async (args) => {
      const tileId = args.tileId as string;
      const blocked = handoffRequestBlocker(tileId, args.deviceId as string | undefined);
      if (blocked) throw new Error(blocked);
      // Refused up front unless the caller asked to wait: nothing starts that cannot finish.
      const first = await checkHandoff(tileId);
      if (!first.ok) throw new Error(first.reason);
      if (typeof args.conversationId === "string") {
        const picked = first.plan.conversations.find((item) => item.id === args.conversationId);
        if (!picked) throw new Error("That conversation is not one of this folder's recent ones for the agent.");
        first.plan.conversation = picked;
      }
      if (first.plan.wait && args.waitForIdle !== true) throw new Error(`${first.plan.wait} Pass waitForIdle to hand it over once it is idle.`);
      const target = await resolveTarget(first, args);
      const handoffId = crypto.randomUUID();
      const controller = new AbortController();
      running.set(handoffId, controller);
      handoffs.unshift({ handoffId, tileId, deviceId: target.device.id, agent: target.agent, carry: target.carry, status: first.plan.wait ? "waiting" : "running" });
      handoffs.splice(KEEP);
      void (async () => {
        try {
          const ready = first.plan.wait ? await waitUntilReady(tileId, controller.signal) : first;
          if (!ready.ok) throw new Error(ready.reason);
          const plan = refreshPlan(first.plan, ready.plan);
          update(handoffId, { status: "running" });
          const outcome = await runHandoff(plan, target, undefined, controller.signal);
          notifyHandoff(plan, target, outcome);
          update(handoffId, { status: "done", newTileId: outcome.tileId, agentStarted: outcome.started, originalStopped: outcome.stopped });
        } catch (error) {
          update(handoffId, controller.signal.aborted ? { status: "cancelled" } : { status: "failed", error: error instanceof Error ? error.message : "Could not hand the session over." });
        } finally {
          running.delete(handoffId);
        }
      })();
      return { accepted: true, handoffId, deviceId: target.device.id, agent: target.agent, account: target.account?.dir ?? null, carry: target.carry };
    }),
  ];
  return () => {
    cleanups.forEach((cleanup) => cleanup());
    running.forEach((controller) => controller.abort());
  };
}
