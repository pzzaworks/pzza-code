import { useEffect, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { create } from "zustand";
import { THIS_MAC, deviceHost, type Device } from "../devices";
import { FORWARD_STATUS_EVENT, forwardCheck, forwardKeep, type ForwardStatus } from "../forward";
import { HAS_TAURI } from "../tauriEnv";
import { visibleTimeout } from "../visibility";
import { useStore } from "./store";

// Port forwarding from one remote device to this Mac. The native keeper
// (src-tauri/src/forward) owns the forwards and keeps them working the whole
// time the app is open; this module only tells it which device to forward,
// and mirrors its status for the views.

const load = (key: string, fallback: string): string => {
  try {
    return localStorage.getItem(key) ?? fallback;
  } catch {
    return fallback;
  }
};
const save = (key: string, value: string): void => {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* Storage unavailable: applies for this session only. */
  }
};

export interface ForwardConfig {
  /** The source device; empty means the first enabled remote one. */
  serverId: string;
  /** The receiving device. The native build can only forward to this one. */
  clientId: string;
  enabled: boolean;
}

export const useForwardConfig = create<ForwardConfig>(() => ({
  serverId: load("pzza.fwd.serverDev", ""),
  clientId: load("pzza.fwd.clientDev", THIS_MAC.id),
  enabled: load("pzza.fwd.enabled", "1") !== "0",
}));

/** Saves the choice; the keeper follows it. */
export function updateForwardConfig(patch: Partial<ForwardConfig>): void {
  const next = { ...useForwardConfig.getState(), ...patch };
  save("pzza.fwd.serverDev", next.serverId);
  save("pzza.fwd.clientDev", next.clientId);
  save("pzza.fwd.enabled", next.enabled ? "1" : "0");
  useForwardConfig.setState(next);
}

/** The device whose ports are forwarded here: the saved source, else the first enabled remote device. */
export function forwardingSourceId(serverId: string, devices: readonly Device[]): string {
  return serverId && devices.some((device) => device.id === serverId) ? serverId : devices.find((device) => device.id !== THIS_MAC.id)?.id ?? "";
}

/** The host to forward from with this choice and these enabled devices, null for none. */
export function forwardingHost(config: ForwardConfig, devices: readonly Device[]): string | null {
  if (!config.enabled || config.clientId !== THIS_MAC.id) return null;
  const id = forwardingSourceId(config.serverId, devices);
  const source = devices.find((device) => device.id === id);
  return source ? deviceHost(source) || null : null;
}

/** A disabled source falls back to the next enabled remote, a disabled receiver to this device. */
export function releaseDisabledForwardDevices(devices: Device[]): void {
  const off = (id: string) => devices.some((device) => device.id === id && device.disabled);
  const { serverId, clientId } = useForwardConfig.getState();
  if (off(serverId) || off(clientId)) updateForwardConfig({ serverId: off(serverId) ? "" : serverId, clientId: off(clientId) ? THIS_MAC.id : clientId });
}

export const useForwardStatus = create<ForwardStatus>(() => ({ revision: 0, host: null, masterUp: false, remote: [], wanted: [], forwarded: [] }));

/**
 * How many ports are forwarded right now, for the top bar chip; null until
 * known. Published from the keeper's status, or from the agent's forward state
 * in the browser build.
 */
export const useForwardedPorts = create<{ count: number | null }>(() => ({ count: null }));

function publish(status: ForwardStatus): ForwardStatus {
  // An answer can arrive after the event of a later change.
  if (status.revision >= useForwardStatus.getState().revision) {
    useForwardStatus.setState(status);
    useForwardedPorts.setState({ count: status.forwarded.length });
  }
  return useForwardStatus.getState();
}

// Set while the forwards are let go for a moment (see withForwardsReleased).
let released = false;
// What the keeper was last told, and its answer. Each message waits for the one
// before it: native commands run side by side, so two could swap places.
// Undefined after a message that failed, so the next call sends it again.
let told: string | null | undefined = null;
let latest: Promise<ForwardStatus> = Promise.resolve(useForwardStatus.getState());

const currentHost = () => (released ? null : forwardingHost(useForwardConfig.getState(), useStore.getState().activeDevices));

/** Brings the keeper in line with the saved choice; resolves once it is, with the current status. */
export function applyForwarding(): Promise<ForwardStatus> {
  const host = currentHost();
  if (host !== told) {
    told = host;
    const sent = latest.catch(() => undefined).then(() => forwardKeep(host)).then(publish);
    latest = sent;
    void sent.catch(() => { if (latest === sent) told = undefined; });
  }
  return latest.then(() => useForwardStatus.getState());
}

/** Checks the forwards right now. */
export function checkForwarding(): Promise<ForwardStatus> {
  return applyForwarding().then(forwardCheck).then(publish);
}

/** Lets go of the forwards while `work` replaces the connection they ride on. */
export async function withForwardsReleased<T>(work: () => Promise<T>): Promise<T> {
  released = true;
  try {
    await applyForwarding().catch(() => undefined);
    return await work();
  } finally {
    released = false;
    void applyForwarding().catch(() => undefined);
  }
}

/** Runs forwarding for as long as the main window is open. Returns a stop. */
export function startForwarding(): () => void {
  if (!HAS_TAURI) return () => undefined;
  const follow = () => { void applyForwarding().catch(() => undefined); };
  const events = listen<ForwardStatus>(FORWARD_STATUS_EVENT, ({ payload }) => { publish(payload); });
  // Without the events the views still learn each result they ask for.
  void events.catch(() => undefined);
  const stops = [
    useForwardConfig.subscribe(follow),
    useStore.subscribe((state, previous) => { if (state.activeDevices !== previous.activeDevices) follow(); }),
  ];
  follow();
  return () => {
    for (const stop of stops) stop();
    void events.then((stop) => stop()).catch(() => undefined);
  };
}

// While a view shows the forwards, new ports appear sooner than the keeper's own pace.
const WATCHED_MS = 4000;

/** The keeper's status for `host`, checked at once and then often while `active`. */
export function useForwardingStatus(host: string | null, active: boolean, refreshToken = 0) {
  const enabled = useForwardConfig((state) => state.enabled);
  const current = useForwardStatus();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const watching = !!host && active && enabled;
  useEffect(() => {
    setError("");
    setLoading(watching);
    if (!watching) return;
    let alive = true;
    let cancelTimer: (() => void) | undefined;
    const check = async () => {
      try {
        await checkForwarding();
        if (alive) setError("");
      } catch {
        if (alive) setError("Could not update forwarding. Check the source device and SSH connection. Retrying…");
      } finally {
        if (alive) { setLoading(false); wait(); }
      }
    };
    const wait = () => {
      cancelTimer = visibleTimeout(() => {
        // The keeper paces its own attempts at a device it cannot reach.
        if (useForwardStatus.getState().masterUp) void check();
        else wait();
      }, WATCHED_MS);
    };
    void check();
    return () => { alive = false; cancelTimer?.(); };
  }, [host, watching, refreshToken]);
  return { status: host !== null && current.host === host ? current : null, loading, error, enabled };
}
