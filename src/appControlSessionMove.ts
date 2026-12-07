import { registerAppControlHandler, registerAppControlState } from "./appControlRuntime";
import { useStore } from "./state/store";
import { checkMove, moveSession, moveTargets, notifyMoved, waitUntilMovable } from "./sessionMove";

// App control for moving a session to another device. A move can outlast an
// app command, so the command starts it and returns; its progress is read
// from get_state runtime.sessionMoves (the newest few, newest first).

type MoveStatus = "waiting" | "moving" | "moved" | "failed" | "cancelled";
interface MoveRecord { moveId: string; tileId: string; deviceId: string; status: MoveStatus; newTileId?: string; originalStopped?: boolean; error?: string }

const KEEP = 10;
const moves: MoveRecord[] = [];
const running = new Map<string, AbortController>();

function update(moveId: string, patch: Partial<MoveRecord>): void {
  const record = moves.find((item) => item.moveId === moveId);
  if (record) Object.assign(record, patch);
}

/** Why a tile cannot move to a device right now, checked before the user is asked. */
export function moveRequestBlocker(tileId: string, deviceId: string): string | null {
  if (!useStore.getState().tiles.some((tile) => tile.id === tileId)) return "Unknown open tile.";
  if ([...running.keys()].some((id) => moves.find((item) => item.moveId === id)?.tileId === tileId)) return "This tile is already being moved.";
  if (!moveTargets(tileId).some((device) => device.id === deviceId)) return "Choose another enabled device than the tile's own.";
  return null;
}

export function initSessionMoveAppControlHandlers(): () => void {
  const cleanups = [
    registerAppControlState("sessionMoves", () => moves.map((item) => ({ ...item }))),
    registerAppControlHandler("move_session_to_device", async (args) => {
      const tileId = args.tileId as string;
      const deviceId = args.deviceId as string;
      const blocked = moveRequestBlocker(tileId, deviceId);
      if (blocked) throw new Error(blocked);
      // Refused up front unless the caller asked to wait: nothing starts that cannot finish.
      const first = await checkMove(tileId);
      if (!first.ok) throw new Error(first.reason);
      if (first.plan.wait && args.waitForIdle !== true) throw new Error(`${first.plan.wait} Pass waitForIdle to move once it is idle.`);
      const moveId = crypto.randomUUID();
      const controller = new AbortController();
      running.set(moveId, controller);
      moves.unshift({ moveId, tileId, deviceId, status: first.plan.wait ? "waiting" : "moving" });
      moves.splice(KEEP);
      void (async () => {
        try {
          const ready = first.plan.wait ? await waitUntilMovable(tileId, controller.signal) : first;
          if (!ready.ok) throw new Error(ready.reason);
          const device = useStore.getState().activeDevices.find((item) => item.id === deviceId);
          if (!device) throw new Error("That device is turned off or no longer configured.");
          update(moveId, { status: "moving" });
          const outcome = await moveSession(ready.plan, device, undefined, controller.signal);
          notifyMoved(ready.plan, device, outcome);
          update(moveId, { status: "moved", newTileId: outcome.tileId, originalStopped: outcome.stopped });
        } catch (error) {
          update(moveId, controller.signal.aborted ? { status: "cancelled" } : { status: "failed", error: error instanceof Error ? error.message : "Could not move the session." });
        } finally {
          running.delete(moveId);
        }
      })();
      return { accepted: true, moveId };
    }),
  ];
  return () => {
    cleanups.forEach((cleanup) => cleanup());
    running.forEach((controller) => controller.abort());
  };
}
