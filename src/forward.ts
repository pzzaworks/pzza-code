import { invoke } from "@tauri-apps/api/core";

// Forwarding defaults: never mirror ssh, the stub resolver, printing, the
// remote desktop listener, or the PzzaCode agent (5190 is already this Mac's own
// agent, so forwarding the devbox's would collide and mislead); ports below 1024
// need root locally.
export const DEFAULT_SKIP = [22, 53, 631, 3389, 5190];
export const DEFAULT_MIN_PORT = 1024;

export interface ForwardStatus {
  masterUp: boolean;
  remote: number[];
  wanted: number[];
  forwarded: number[];
}

export function forwardScan(
  host: string,
  skip: number[],
  minPort: number,
): Promise<ForwardStatus> {
  return invoke<ForwardStatus>("forward_scan", { host, skip, minPort });
}

export function forwardReconcile(
  host: string,
  skip: number[],
  minPort: number,
): Promise<ForwardStatus> {
  return invoke<ForwardStatus>("forward_reconcile", { host, skip, minPort });
}

export function forwardSet(
  host: string,
  port: number,
  enable: boolean,
): Promise<void> {
  return invoke("forward_set", { host, port, enable });
}

// Cancel every forward this app added on `host` without reconnecting to it.
export function forwardRelease(host: string): Promise<void> {
  return invoke("forward_release", { host });
}

/** How many forwards this app added are still reachable here; local only, never opens SSH. */
export function forwardLiveCount(): Promise<number> {
  return invoke<number>("forward_live_count");
}

export function openUrl(url: string): Promise<void> {
  return invoke("open_url", { url });
}
