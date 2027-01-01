import { THIS_MAC } from "./devices";
import { installAgent, type DeviceSetupConnection } from "./serverApi";
import { createSessionInApp, creationIdle, enqueueLaunch, sessionNamesInUse, uniqueSessionName } from "./sessionActions";

// The line server/lib/install.js writes when sudo on the device needs a
// password: the install continues in a terminal, as the run it names, and the
// stream waits for it and ends as any install does.
export const NEEDS_TERMINAL = /^==> NEEDS TERMINAL ([0-9a-f]{32})\b/m;
/** The ssh host the device is reached by, when its port or key file needed a name of their own (server/lib/install.js). */
export const DEVICE_HOST = /^==> DEVICE HOST ([A-Za-z0-9._][A-Za-z0-9._@-]{0,127})$/m;
export const INSTALL_SUCCEEDED = /DONE - agent installed/;

/**
 * Opens a terminal tile on this machine that runs the agent install on the
 * device over an interactive ssh, for sudo to ask its password there.
 */
export async function openAgentInstallTerminal(connection: DeviceSetupConnection): Promise<void> {
  await enqueueLaunch(async () => {
    await creationIdle();
    const name = uniqueSessionName("agent-install", await sessionNamesInUse(""));
    return createSessionInApp({ name, deviceId: THIS_MAC.id, deviceSetup: { id: "agent-install", connection } });
  });
  window.dispatchEvent(new Event("pzza-notification-terminal"));
}

export interface AgentUpdateResult {
  ok: boolean;
  /** The install moved to a terminal (sudo asked for a password) and did not finish here. */
  terminal: boolean;
  /** Why it failed, from the install's own output. */
  error: string | null;
}

/**
 * Installs this app's agent on a device that already has one, keeping the
 * port and role it runs with (install.sh PZZA_UPDATE), and restarts it.
 * With `ask` off nothing opens for a password: the result then says `terminal`.
 */
export async function updateDeviceAgent(target: string, { ask = true }: { ask?: boolean } = {}): Promise<AgentUpdateResult> {
  let text = "";
  let terminal = false;
  const stop = new AbortController();
  try {
    await installAgent({ target, update: true }, (chunk) => {
      text += chunk;
      const needed = terminal ? null : NEEDS_TERMINAL.exec(text);
      if (!needed) return;
      terminal = true;
      if (!ask) { stop.abort(); return; }
      void openAgentInstallTerminal({ target, update: true, result: needed[1] }).catch(() => undefined);
    }, stop.signal);
  } catch (cause) {
    if (!stop.signal.aborted) return { ok: false, terminal, error: cause instanceof Error ? cause.message : String(cause) };
  }
  if (stop.signal.aborted) return { ok: false, terminal, error: null };
  if (INSTALL_SUCCEEDED.test(text)) return { ok: true, terminal, error: null };
  const reason = text.split("\n").reverse().find((line) => line.startsWith("ERROR:"));
  return { ok: false, terminal, error: reason ? reason.slice("ERROR:".length).trim() : "The update did not finish." };
}
