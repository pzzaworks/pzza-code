import { create } from "zustand";
import { notify } from "./notifications";
import { deviceHost, type Device } from "../devices";
import { rdpDeviceSetup, rdpDeviceStatus, rdpErrorMessage, type DeviceDesktop, type RdpOptions } from "../rdp";
import { useStore } from "./store";

// What the saved remote server needs before its desktop opens: GNOME Remote
// Login set up on the device. (The viewer on this Mac is a setup item, see
// state/setup.) One server is tracked at a time, the one Settings shows.

export const RDP_USER = "pzzacode";

/** The connection options for a remote server, as every launch and check uses them. */
export function rdpOptionsFor(server: Device): RdpOptions {
  const config = useStore.getState().deviceRdp[server.id];
  return {
    host: deviceHost(server),
    user: config?.user ?? RDP_USER,
    keychainService: config?.keychainService ?? `pzzacode-rdp-${server.id}`,
  };
}

export type SetupPhase = "idle" | "running" | "terminal";

// A setup belongs to the server it was started for, so switching servers in
// Settings never shows (or polls, or reopens Terminal for) the wrong one.
interface DeviceSetup { serverId: string; phase: "running" | "terminal"; since: number }

interface RdpRequirements {
  serverId: string | null;
  status: DeviceDesktop | null;
  checking: boolean;
  error: string | null;
  setup: DeviceSetup | null;
  setupError: { serverId: string; message: string } | null;
}

export const useRdpRequirements = create<RdpRequirements>(() => ({
  serverId: null, status: null, checking: false, error: null, setup: null, setupError: null,
}));

/** The setup phase of one server: idle unless a setup for it is running or waiting in Terminal. */
export function setupPhaseFor(state: RdpRequirements, serverId: string): SetupPhase {
  return state.setup?.serverId === serverId ? state.setup.phase : "idle";
}

export function setupErrorFor(state: RdpRequirements, serverId: string): string | null {
  return state.setupError?.serverId === serverId ? state.setupError.message : null;
}

// Terminal runs outside the app: after this long without a result, the row
// stops waiting and offers the setup again.
const TERMINAL_WAIT_MS = 15 * 60_000;

// Only the newest check applies, so a slow answer for a server the user has
// since switched away from never shows for the new one.
let sequence = 0;

export async function checkRemoteDesktop(server: Device): Promise<void> {
  const ticket = ++sequence;
  const switched = useRdpRequirements.getState().serverId !== server.id;
  useRdpRequirements.setState(switched
    ? { serverId: server.id, status: null, checking: true, error: null }
    : { checking: true });
  try {
    const status = await rdpDeviceStatus(rdpOptionsFor(server));
    if (ticket !== sequence) return;
    const finishedInTerminal = setupPhaseFor(useRdpRequirements.getState(), server.id) === "terminal" && status.state === "ready";
    useRdpRequirements.setState({ status, error: null, ...(finishedInTerminal ? { setup: null } : {}) });
    if (finishedInTerminal) announceReady(server);
  } catch (error) {
    if (ticket === sequence) useRdpRequirements.setState({ error: rdpErrorMessage(error) });
  } finally {
    if (ticket === sequence) useRdpRequirements.setState({ checking: false });
  }
}

/** One look while the setup waits in Terminal; never overlaps a running check. */
export function pollTerminalSetup(server: Device): void {
  const state = useRdpRequirements.getState();
  if (setupPhaseFor(state, server.id) !== "terminal" || state.checking) return;
  if (state.setup && Date.now() - state.setup.since > TERMINAL_WAIT_MS) {
    stopWaitingForTerminal();
    return;
  }
  void checkRemoteDesktop(server);
}

/** Stops waiting for a setup left in Terminal; Set up offers it again. */
export function stopWaitingForTerminal(): void {
  if (useRdpRequirements.getState().setup?.phase === "terminal") useRdpRequirements.setState({ setup: null });
}

function announceReady(server: Device): void {
  notify({
    event: "setup-installed", category: "app", source: "Remote desktop", dedupeKey: `rdp-ready:${server.id}`,
    title: "Remote Login is ready",
    body: `${server.name} can open its desktop now.`,
  });
}

/**
 * Sets up Remote Login on the server. Passwordless sudo finishes it here;
 * otherwise Terminal opens and the check that follows the user back to the
 * app picks up the result. One setup runs at a time.
 */
export async function setUpRemoteDesktop(server: Device, terminal = false): Promise<void> {
  if (useRdpRequirements.getState().setup?.phase === "running") return;
  useRdpRequirements.setState({ setup: { serverId: server.id, phase: "running", since: Date.now() }, setupError: null });
  try {
    const { outcome } = await rdpDeviceSetup(rdpOptionsFor(server), terminal);
    if (outcome === "terminal") {
      useRdpRequirements.setState({ setup: { serverId: server.id, phase: "terminal", since: Date.now() } });
      return;
    }
    // The setup only reports done once Remote Login listens.
    useRdpRequirements.setState({ setup: null });
    announceReady(server);
    if (useRdpRequirements.getState().serverId === server.id) await checkRemoteDesktop(server);
  } catch (error) {
    useRdpRequirements.setState({ setup: null, setupError: { serverId: server.id, message: rdpErrorMessage(error) } });
  }
}
