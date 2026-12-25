import { invoke } from "@tauri-apps/api/core";

// Forwarding defaults: never mirror ssh, the stub resolver, printing, the
// remote desktop listener, or the PzzaCode agent (5190 is already this Mac's own
// agent, so forwarding the devbox's would collide and mislead); ports below 1024
// need root locally.
export const DEFAULT_SKIP = [22, 53, 631, 3389, 5190];
export const DEFAULT_MIN_PORT = 1024;

/** The native event that carries every change of the ForwardStatus. */
export const FORWARD_STATUS_EVENT = "forward-status";

/** What the native keeper forwards right now (src-tauri/src/forward/keeper.rs); all empty while it is off. */
export interface ForwardStatus {
  /** Grows with every change. */
  revision: number;
  /** The source device, null while forwarding is off. */
  host: string | null;
  masterUp: boolean;
  remote: number[];
  wanted: number[];
  forwarded: number[];
}

/** Keeps every eligible port of `host` forwarded from now on, or stops forwarding (null). */
export function forwardKeep(host: string | null): Promise<ForwardStatus> {
  return invoke<ForwardStatus>("forward_keep", {
    source: host === null ? null : { host, skip: DEFAULT_SKIP, minPort: DEFAULT_MIN_PORT },
  });
}

/** Has the keeper check right now instead of at its next turn. */
export function forwardCheck(): Promise<ForwardStatus> {
  return invoke<ForwardStatus>("forward_check");
}

export function openUrl(url: string): Promise<void> {
  return invoke("open_url", { url });
}
