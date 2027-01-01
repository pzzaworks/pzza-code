import { Loader2 } from "lucide-react";
import { useStore } from "../state/store";
import { deviceNameFor } from "../devices";
import type { TileLink } from "./tileReconnect";

/** One line over the last screen of a tile with nothing attached: why, and the way back. */
export function TileLinkNote({ link, host, onRetry }: { link: TileLink; host?: string; onRetry: () => void }) {
  const device = useStore((state) => (host ? deviceNameFor(state.devices, host) : ""));
  const text = link.phase === "reconnecting" ? (device ? `Reconnecting to ${device}…` : "Reconnecting…")
    : link.phase === "lost" ? (device ? `${device} can't be reached.` : "The connection to this session was lost.")
    : link.phase === "ended" ? "This session has ended."
    : link.phase === "detached" ? "Detached. The session keeps running."
    : link.message;
  const action = link.phase === "reconnecting" ? (link.waiting ? "Try now" : null)
    : link.phase === "ended" ? "Start again"
    : link.phase === "detached" ? "Attach" : "Try again";
  return (
    <div className="term-link" role="status">
      {link.phase === "reconnecting" ? <Loader2 size={13} className="sw-spin" aria-hidden="true" /> : null}
      <span>{text}</span>
      {action ? <button type="button" className="btn btn-sm" onMouseDown={(event) => event.stopPropagation()} onClick={onRetry}>{action}</button> : null}
    </div>
  );
}
