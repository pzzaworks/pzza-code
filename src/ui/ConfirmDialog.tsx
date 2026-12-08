import { useId, useLayoutEffect, useRef, useSyncExternalStore } from "react";
import { Modal } from "./Modal";
import { answerConfirmation, currentConfirmation, mountConfirmationHost, subscribeConfirmations, type ConfirmationRequest } from "../state/confirmations";
export { confirmAction, type ConfirmationOptions } from "../state/confirmations";

function Confirmation({ request }: { request: ConfirmationRequest }) {
  const cancel = useRef<HTMLButtonElement>(null);
  const description = useId();
  const rows = request.rows ?? [];
  return <Modal open onClose={() => answerConfirmation(request, false)} title={request.title} role="alertdialog" size={rows.length ? "md" : "sm"} describedBy={description} initialFocusRef={cancel}>
    {/* Lead question, then a compact list of facts, then a muted note. */}
    <div className="confirmation-content" id={description}>
      <p className="confirmation-message">{request.message}</p>
      {rows.length ? <ul className="confirmation-rows">
        {rows.map((row, index) => <li key={index}>
          <span>{row.label}</span>
          {row.on === undefined
            ? <span className="confirmation-row-value">{row.value}</span>
            : <span className={`state-badge ${row.on ? "is-on" : ""}`}>{row.on ? "On" : "Off"}</span>}
        </li>)}
      </ul> : null}
      {request.note ? <p className="confirmation-note">{request.note}</p> : null}
    </div>
    <div className="modal-actions">
      <button type="button" className="btn" ref={cancel} onClick={() => answerConfirmation(request, false)}>Cancel</button>
      <button type="button" className={`btn ${request.danger ? "btn-danger" : "btn-accent"}`} onClick={() => answerConfirmation(request, true)}>{request.confirmLabel ?? "Confirm"}</button>
    </div>
  </Modal>;
}

export function ConfirmationHost() {
  const request = useSyncExternalStore(subscribeConfirmations, currentConfirmation, () => null);
  useLayoutEffect(mountConfirmationHost, []);
  return request ? <Confirmation key={request.id} request={request} /> : null;
}
