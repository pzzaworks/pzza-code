import { AsyncButton } from "../ui/AsyncButton";
import { DeviceIcon } from "../ui/DeviceIcon";
import { useCallback, useEffect, useState } from "react";
import { create } from "zustand";
import { AppWindow, Monitor, RotateCcw, ServerCog, SquareTerminal } from "lucide-react";
import { useStore } from "../state/store";
import { notify } from "../state/notifications";
import { THIS_MAC, type Device } from "../devices";
import { rdpErrorCode, rdpErrorMessage, rdpFocus, rdpIsOpen, rdpLaunch, type DeviceDesktop } from "../rdp";
import { checkRemoteDesktop, pollTerminalSetup, rdpOptionsFor, setUpRemoteDesktop, setupErrorFor, setupPhaseFor, stopWaitingForTerminal, useRdpRequirements } from "../state/rdpRequirements";
import { installRequirement, refreshSetup, useSetup } from "../state/setup";
import { SetupRow, SmallButton, useFocusRecheck, type RowProps } from "../tour/SetupSteps";
import { visibleInterval } from "../visibility";
import "../tour/OnboardingTour.css";
import { executeAppControlRuntime } from "../appControlRuntime";
import { HAS_TAURI } from "../tauriEnv";
import { Select } from "../ui/Select";

const SERVER_KEY = "pzza.rdp.serverDev";
function savedServer() {
  try { return localStorage.getItem(SERVER_KEY) ?? ""; } catch { return ""; }
}
export const useRdpConnection = create<{ serverId: string; busy: boolean }>(() => ({ serverId: savedServer(), busy: false }));

// A disabled server is forgotten so remote desktop never opens a hidden device.
export function releaseDisabledRdpServer(devices: Device[]): void {
  if (!devices.some(device => device.id === useRdpConnection.getState().serverId && device.disabled)) return;
  try { localStorage.removeItem(SERVER_KEY); } catch { /* Storage can be unavailable in private browsing. */ }
  useRdpConnection.setState({ serverId: "" });
}

/**
 * Opens the saved server's desktop, or brings its window to the front when it
 * is already open. Without a saved remote server, Settings opens on the
 * Remote desktop page to choose one.
 */
export async function openSaved(): Promise<boolean> {
  if (useRdpConnection.getState().busy) return false;
  const { activeDevices: devices, setDeviceRdp } = useStore.getState();
  const server = devices.find(device => device.id === useRdpConnection.getState().serverId);
  if (!HAS_TAURI) {
    notify({ category: "app", title: "Remote desktop unavailable", body: "Open the desktop app to launch remote desktop." });
    return false;
  }
  if (!server || server.id === THIS_MAC.id || !server.host.trim()) {
    executeAppControlRuntime("open_settings", { section: "remote" });
    return false;
  }
  useRdpConnection.setState({ busy: true });
  try {
    const options = rdpOptionsFor(server);
    if (await rdpFocus(options.keychainService)) return true;
    const result = await rdpLaunch(options);
    setDeviceRdp(server.id, { user: options.user, keychainService: options.keychainService, port: result.port, mode: result.mode });
    return true;
  } catch (error) {
    notify({ category: "app", title: "Could not open remote desktop", body: rdpErrorMessage(error) });
    // What is missing is set up on the Remote desktop page, so open it there.
    const code = rdpErrorCode(error);
    if (code === "RDP_VIEWER_MISSING" || code === "RDP_SETUP_FAILED") executeAppControlRuntime("open_settings", { section: "remote" });
    return false;
  } finally { useRdpConnection.setState({ busy: false }); }
}

export function configureRemoteDesktop(serverId: string, user?: string): void {
  const { activeDevices: devices, deviceRdp, setDeviceRdp } = useStore.getState();
  const server = devices.find(device => device.id === serverId && device.id !== THIS_MAC.id);
  if (!server) throw new Error("Choose a configured remote device.");
  if (user !== undefined) {
    if (!/^[A-Za-z_][A-Za-z0-9_-]{0,63}$/.test(user)) throw new Error("Choose a valid remote desktop account.");
    const current = deviceRdp[serverId];
    setDeviceRdp(serverId, { ...current, user, keychainService: current?.keychainService ?? `pzzacode-rdp-${serverId}` });
  }
  localStorage.setItem(SERVER_KEY, serverId);
  useRdpConnection.setState({ serverId });
}

export function useRemoteDesktop() {
  const busy = useRdpConnection(state => state.busy);
  return { busy, openSaved };
}

export function RdpMenu({ close }: { close: () => void }) {
  const devices = useStore(state => state.activeDevices);
  const deviceRdp = useStore(state => state.deviceRdp);
  const serverId = useRdpConnection(state => state.serverId);
  const { busy, openSaved: launch } = useRemoteDesktop();
  const [alreadyOpen, setAlreadyOpen] = useState(false);
  const server = devices.find(device => device.id === serverId);
  const config = server ? deviceRdp[server.id] : undefined;
  const remote = !!server && server.id !== THIS_MAC.id;
  const keychainService = server ? config?.keychainService ?? `pzzacode-rdp-${server.id}` : "";
  useEffect(() => {
    setAlreadyOpen(false);
    if (!remote || !HAS_TAURI) return;
    let alive = true;
    void rdpIsOpen(keychainService).then(value => { if (alive) setAlreadyOpen(value); }).catch(() => undefined);
    return () => { alive = false; };
  }, [remote, keychainService, busy]);

  const pickServer = (id: string) => {
    configureRemoteDesktop(id);
  };
  return <div className="settings-page remote-settings">
    <section className="settings-section" aria-label="Saved connection">
      <div className="settings-form">
        <div className="settings-field"><span>Remote server</span><Select value={serverId} onChange={pickServer} placeholder="Choose a remote server" options={devices.filter(device => device.id !== THIS_MAC.id).map(device => ({ value: device.id, label: device.name, sub: device.host, icon: <DeviceIcon device={device} /> }))} /><small>Used by the Remote desktop toolbar button.</small></div>
      </div>
      <div className="settings-row"><div className="settings-row-copy"><span>Desktop viewer</span><small>Always opens on this device.</small></div><span>{devices.find(device => device.id === THIS_MAC.id)?.name ?? THIS_MAC.name}</span></div>
      <div className="settings-actions"><AsyncButton className="btn btn-accent btn-sm" loading={busy} icon={Monitor} disabled={!remote || alreadyOpen} onClick={async () => { if (await launch()) close(); }}>{alreadyOpen ? "Desktop open" : "Open desktop"}</AsyncButton><span className="set-hint">SSH-tunneled RDP</span></div>
    </section>
    {remote && HAS_TAURI ? <RemoteDesktopRequirements server={server} /> : null}
    {!remote ? <p className="settings-empty">{devices.some(device => device.id !== THIS_MAC.id) ? "Choose a remote server to save this connection." : "Add a remote device in Settings → Devices first."}</p> : config?.mode ? <div className="settings-row"><div className="settings-row-copy"><span>{server.name}</span><small>Configured · {config.mode} · Port {config.port}</small></div></div> : null}
  </div>;
}

// Copy for each reason the device is not ready yet.
const DEVICE_COPY: Record<DeviceDesktop["reason"], string> = {
  ready: "GNOME Remote Login",
  notInstalled: "Installs GNOME Remote Desktop and turns on Remote Login",
  notReadable: "Turns on Remote Login and lets PzzaCode read its account",
  notConfigured: "Turns on Remote Login with an account of its own",
  notLinux: "Remote desktop opens Linux devices running GNOME",
  noGdm: "Remote Login needs the GNOME desktop with GDM",
  noPackageManager: "Install gnome-remote-desktop on the device, then check again",
};

// What opening the desktop needs, like Settings → Security → Tools: the viewer
// on this Mac (installed with Homebrew, on its own once Homebrew is there) and
// Remote Login on the server (set up in one step, in Terminal when sudo asks
// for a password).
function RemoteDesktopRequirements({ server }: { server: Device }) {
  const setup = useSetup();
  const waiting = useRdpRequirements(state => setupPhaseFor(state, server.id) === "terminal");
  const check = useCallback(() => { void refreshSetup(); void checkRemoteDesktop(server); }, [server]);
  useEffect(check, [check]);
  useFocusRecheck(check);
  // Terminal runs the setup outside the app; keep looking until it lands.
  useEffect(() => waiting ? visibleInterval(() => pollTerminalSetup(server), 4000, { catchUp: false }) : undefined, [waiting, server]);
  // Like Node.js and tmux: the viewer installs itself once Homebrew is there.
  const viewerMissing = !!setup.status && !setup.status.freerdp;
  useEffect(() => {
    if (viewerMissing && setup.status?.homebrew && !setup.busy && !setup.attempted.includes("freerdp")) void installRequirement("freerdp");
  }, [viewerMissing, setup.status?.homebrew, setup.busy, setup.attempted]);

  return <section className="settings-section" aria-label="Requirements">
    <ul className="tour-list">
      <ViewerRow />
      <DeviceRow server={server} />
    </ul>
  </section>;
}

function ViewerRow() {
  const { status, busy, errors, attempted } = useSetup();
  const label = "Desktop viewer";
  if (!status) return <SetupRow icon={AppWindow} label={label} detail="FreeRDP on this Mac" pill={{ tone: "busy", text: "Checking" }} />;
  if (status.freerdp) return <SetupRow icon={AppWindow} label={label} detail={status.freerdp} pill={{ tone: "ok", text: "Ready" }} />;
  if (!status.homebrew) return <SetupRow icon={AppWindow} label={label} detail="FreeRDP installs with Homebrew"
    hint="Install Homebrew in Settings → Security → Tools first." pill={{ tone: "neutral", text: "Waiting" }}
    action={<SmallButton onClick={() => executeAppControlRuntime("open_settings", { section: "security", page: "tools" })}>Open Tools</SmallButton>} />;
  const error = errors.freerdp;
  const pill: RowProps["pill"] = busy === "freerdp" ? { tone: "busy", text: "Installing" }
    : error ? { tone: "fail", text: "Failed" }
    : attempted.includes("freerdp") ? { tone: "action", text: "Needs action" }
    : { tone: "neutral", text: "Queued" };
  return <SetupRow icon={AppWindow} label={label} detail="FreeRDP shows the desktop in its own window" hint={error} hintTone="fail" pill={pill}
    action={busy !== "freerdp" && (error || attempted.includes("freerdp"))
      ? <SmallButton icon={RotateCcw} disabled={busy !== null} onClick={() => void installRequirement("freerdp")}>Retry</SmallButton>
      : null} />;
}

function DeviceRow({ server }: { server: Device }) {
  const { status, checking, error } = useRdpRequirements();
  const setup = useRdpRequirements(state => setupPhaseFor(state, server.id));
  const setupError = useRdpRequirements(state => setupErrorFor(state, server.id));
  const otherSetupRunning = useRdpRequirements(state => state.setup?.phase === "running" && state.setup.serverId !== server.id);
  const label = `Remote Login on ${server.name}`;
  const recheck = <SmallButton icon={RotateCcw} loading={checking} onClick={() => void checkRemoteDesktop(server)}>Check again</SmallButton>;
  if (setup === "running") return <SetupRow icon={ServerCog} label={label} detail="Setting up over SSH" pill={{ tone: "busy", text: "Setting up" }} />;
  if (setup === "terminal") return <SetupRow icon={ServerCog} label={label} detail="Finish the setup in Terminal. This updates on its own."
    hint={`sudo asks for your password on ${server.name} there.`} pill={{ tone: "busy", text: "Waiting" }}
    action={<>
      <SmallButton icon={SquareTerminal} onClick={() => void setUpRemoteDesktop(server, true)}>Open again</SmallButton>
      <SmallButton onClick={stopWaitingForTerminal}>Cancel</SmallButton>
    </>} />;
  if (!status) return error
    ? <SetupRow icon={ServerCog} label={label} detail="Could not check the device" hint={error} hintTone="fail" pill={{ tone: "fail", text: "Failed" }} action={recheck} />
    : <SetupRow icon={ServerCog} label={label} detail={`Checking ${server.name}`} pill={{ tone: "busy", text: "Checking" }} />;
  if (status.state === "ready") return <SetupRow icon={ServerCog} label={label}
    detail={`GNOME Remote Login${status.port ? ` · port ${status.port}` : ""} · reached only through SSH`} pill={{ tone: "ok", text: "Ready" }} />;
  if (status.state === "unsupported") return <SetupRow icon={ServerCog} label={label} detail={DEVICE_COPY[status.reason]}
    pill={{ tone: "neutral", text: "Unavailable" }} action={recheck} />;
  const where = status.passwordlessSudo ? "Runs over SSH." : `Opens in Terminal, where sudo asks for your password on ${server.name}.`;
  return <SetupRow icon={ServerCog} label={label} detail={DEVICE_COPY[status.reason]}
    hint={setupError ?? `${where} Adds one sudo rule so PzzaCode can read the Remote Login account; the RDP port stays closed.`}
    hintTone={setupError ? "fail" : "muted"} pill={setupError ? { tone: "fail", text: "Failed" } : { tone: "action", text: "Needs setup" }}
    action={<>
      <SmallButton primary disabled={otherSetupRunning} onClick={() => void setUpRemoteDesktop(server)}>Set up</SmallButton>
      {setupError && status.passwordlessSudo ? <SmallButton icon={SquareTerminal} onClick={() => void setUpRemoteDesktop(server, true)}>Run in Terminal</SmallButton> : null}
    </>} />;
}
