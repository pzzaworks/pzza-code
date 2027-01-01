import { Loader2, X } from "lucide-react";
import { useStore } from "../state/store";
import { deviceNameFor } from "../devices";

/** What is on its way to the session's device, and the way to stop it. */
export interface TileCopy { what: string; cancel(): void }

/** One line over a tile while pasted or dropped files are copied to its device. */
export function TileCopyNote({ copy, host }: { copy: TileCopy; host?: string }) {
  const device = useStore((state) => (host ? deviceNameFor(state.devices, host) : ""));
  return (
    <div className="term-link" role="status">
      <Loader2 size={13} className="sw-spin" aria-hidden="true" />
      <span>{device ? `Copying ${copy.what} to ${device}…` : `Copying ${copy.what}…`}</span>
      <button type="button" className="btn btn-sm" onMouseDown={(event) => event.stopPropagation()} onClick={copy.cancel}>Cancel</button>
    </div>
  );
}

/** Why what was pasted or dropped here did not arrive, where the user is looking. */
export function TileInputError({ message, onClose }: { message: string; onClose: () => void }) {
  return (
    <div className="term-link" role="alert">
      <span>{message}</span>
      <button type="button" className="tile-btn" title="Dismiss" aria-label="Dismiss" onMouseDown={(event) => event.stopPropagation()} onClick={onClose}><X size={13} /></button>
    </div>
  );
}
