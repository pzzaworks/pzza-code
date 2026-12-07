import { useEffect, useRef, useState } from "react";
import { ArrowRightLeft, Folder, Loader2 } from "lucide-react";
import { Modal } from "../ui/Modal";
import { AsyncButton } from "../ui/AsyncButton";
import { DeviceIcon } from "../ui/DeviceIcon";
import { useStore } from "../state/store";
import { deviceHost, deviceNameFor } from "../devices";
import { checkMove, moveSession, notifyMoved, waitUntilMovable, type MoveCheck, type MovePhase } from "../sessionMove";
import { sessionAgent } from "../../server/lib/session-agents.js";

const modeLabel = (mode: string) => sessionAgent("claude")?.modes.find((item) => item.id === mode)?.label ?? mode;

const PHASES: Record<MovePhase, string> = {
  work: "Copying the work and conversation…",
  start: "Starting the session on the new device…",
  stop: "Stopping the original session…",
};

/**
 * Move a tile's session to another device: what moves and what does not,
 * laid out like Settings, then the move itself. A busy agent is waited for
 * ("Move when idle") instead of being cut off mid-turn.
 */
export function MoveSessionDialog({ tileId, deviceId, onClose }: { tileId: string; deviceId: string; onClose: () => void }) {
  const device = useStore((s) => s.activeDevices.find((item) => item.id === deviceId));
  const devices = useStore((s) => s.devices);
  const title = useStore((s) => s.tileTitles[tileId]);
  const [check, setCheck] = useState<MoveCheck | null>(null);
  const [waiting, setWaiting] = useState(false);
  const [phase, setPhase] = useState<MovePhase | null>(null);
  const [error, setError] = useState<string | null>(null);
  const controller = useRef<AbortController | null>(null);
  const busy = waiting || phase !== null;

  useEffect(() => {
    const abort = new AbortController();
    controller.current = abort;
    void checkMove(tileId, abort.signal).then((result) => { if (!abort.signal.aborted) setCheck(result); }).catch(() => {
      if (!abort.signal.aborted) setCheck({ ok: false, reason: "Could not read what this session is running." });
    });
    return () => abort.abort();
  }, [tileId]);

  const run = async () => {
    if (!device || !check?.ok) return;
    const abort = new AbortController();
    controller.current = abort;
    setError(null);
    try {
      let ready: MoveCheck = check;
      if (check.plan.wait) {
        setWaiting(true);
        ready = await waitUntilMovable(tileId, abort.signal, setCheck);
        setWaiting(false);
        if (!ready.ok) { setCheck(ready); return; }
      }
      const outcome = await moveSession(ready.plan, device, setPhase, abort.signal);
      notifyMoved(ready.plan, device, outcome);
      onClose();
    } catch (failure) {
      if (abort.signal.aborted) return;
      setError(failure instanceof Error ? failure.message : "Could not move the session.");
    } finally {
      setWaiting(false);
      setPhase(null);
    }
  };

  // Waiting can be called off; a move that is copying or starting runs to the end.
  const cancel = () => {
    if (phase !== null) return;
    controller.current?.abort();
    onClose();
  };

  const plan = check?.ok ? check.plan : null;
  const from = plan ? deviceNameFor(devices, plan.host || undefined) : "";
  return (
    <Modal open onClose={cancel} pending={phase !== null} title="Move session" icon={ArrowRightLeft} className="settings-dialog">
      <div className="settings-hub-content">
        {!check ? (
          <p className="pj-scan-status" role="status"><Loader2 size={14} className="sw-spin" /> Checking the session…</p>
        ) : !check.ok ? (
          <p className="set-note" role="alert">{check.reason}</p>
        ) : plan && device ? (
          <>
            <section className="settings-section">
              <h3>{title ?? plan.session}</h3>
              <div className="settings-row">
                <div className="settings-row-copy">
                  <span>Device</span>
                  <span className="sync-devices">
                    <span><DeviceIcon host={plan.host} /> {from}</span>
                    <span aria-hidden="true">→</span>
                    <span><DeviceIcon host={deviceHost(device)} /> {device.name}</span>
                  </span>
                </div>
              </div>
              <div className="settings-row">
                <div className="settings-row-copy"><span><Folder aria-hidden="true" /> {plan.folder}</span><small>The same place in the home folder on {device.name}. It is cloned there if it is missing.</small></div>
              </div>
            </section>
            <section className="settings-section">
              <h3>What moves</h3>
              <div className="settings-row">
                <div className="settings-row-copy"><span>Branch, commits and uncommitted files</span><small>Including untracked files. Ignored files such as .env stay; Project Sync copies those.</small></div>
              </div>
              {plan.conversation ? (
                <div className="settings-row">
                  <div className="settings-row-copy"><span>Claude Code conversation</span><small>With its subagent transcripts, tool output and file history, resumed in {modeLabel(plan.conversation.mode)} mode.</small></div>
                </div>
              ) : null}
              <p className="set-note">
                Anything {device.name}'s checkout has of its own is saved as a checkpoint first. The original session stops once the new one runs, unless it was used meanwhile.
                {plan.conversation ? " Background commands Claude Code started in it stop with it." : ""}
              </p>
            </section>
            {plan.wait ? (
              <p className="set-note" role="status">{plan.wait} {waiting ? "Waiting for it to finish…" : "Move when idle waits for it to finish, so no turn or subagent is cut off."}</p>
            ) : null}
          </>
        ) : (
          <p className="set-note" role="alert">That device is turned off or no longer configured.</p>
        )}
        {phase ? <p className="pj-scan-status" role="status"><Loader2 size={14} className="sw-spin" /> {PHASES[phase]}</p> : null}
        {error ? <p className="set-note" role="alert">{error}</p> : null}
      </div>
      <div className="settings-hub-content settings-dialog-actions">
        <div className="modal-actions">
          <button type="button" className="btn" disabled={phase !== null} onClick={cancel}>{waiting ? "Stop waiting" : "Cancel"}</button>
          {plan && device ? (
            <AsyncButton className="btn btn-accent" loading={busy} disabled={busy} icon={ArrowRightLeft} onClick={() => void run()}>
              {plan.wait ? "Move when idle" : `Move to ${device.name}`}
            </AsyncButton>
          ) : null}
        </div>
      </div>
    </Modal>
  );
}
