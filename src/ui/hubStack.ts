import { useLayoutEffect, useRef } from "react";

// The hubs: the windows people work in rather than answer (Tasks, Bots, Agent
// sessions, Devices, Settings). One is open at a time, and going to a session
// or a workspace closes it.

interface OpenHub { close(): void; busy(): boolean }
const hubs: OpenHub[] = [];

export const hubOnScreen = (): boolean => hubs.length > 0;

/** Back to the terminals. A hub in the middle of something stays. */
export function closeHubs(except?: OpenHub): void {
  for (const hub of [...hubs]) if (hub !== except && !hub.busy()) hub.close();
}

/** Counts as the hub on screen while `open`; the one before it closes. */
export function useHubStack(open: boolean, onClose: () => void, pending: boolean): void {
  const latest = useRef({ onClose, pending });
  latest.current = { onClose, pending };
  useLayoutEffect(() => {
    if (!open) return;
    const hub: OpenHub = { close: () => latest.current.onClose(), busy: () => latest.current.pending };
    hubs.push(hub);
    closeHubs(hub);
    return () => { hubs.splice(hubs.indexOf(hub), 1); };
  }, [open]);
}
