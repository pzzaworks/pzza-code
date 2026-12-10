import { useEffect, useRef, useState } from "react";
import { Loader2, ServerCog, SquareTerminal } from "lucide-react";
import { Modal } from "../ui/Modal";
import { PathField } from "../ui/PathField";
import { useStore } from "../state/store";
import { notify } from "../state/notifications";
import { THIS_MAC, deviceHost } from "../devices";
import { fetchSshHosts, installAgent, type DeviceSetupConnection, type InstallOpts, type SshHost, type SshHosts } from "../serverApi";
import { createSessionInApp, creationIdle, enqueueLaunch, takenSessionNames, uniqueSessionName } from "../sessionActions";

// The line server/lib/install.js writes when sudo on the device needs a
// password: the install continues in a terminal, as the run it names, and the
// stream waits for it and ends as any install does.
const NEEDS_TERMINAL = /^==> NEEDS TERMINAL ([0-9a-f]{32})\b/m;
const SUCCEEDED = /DONE - agent installed/;

// Add a device: takes the SSH details of another machine the user can already
// reach, and installs the agent on it over that connection - the user handles
// SSH access, we only take the connection info and drive the install. One
// click does it all: missing tools are installed too, and when that needs the
// device's sudo password, a terminal on this machine opens on its own for
// sudo to ask in. Once the install is done the device is added. Setting up
// this machine is part of the onboarding tour.
export function SetupWizard({ open, onClose }: { open: boolean; onClose: () => void }) {
  const addDevice = useStore((s) => s.addDevice);

  const [name, setName] = useState("");
  const [target, setTarget] = useState("");
  const [port, setPort] = useState("");
  const [identity, setIdentity] = useState("");
  const [role, setRole] = useState<"source" | "client">("source");
  const [serverHost, setServerHost] = useState("");
  const [installing, setInstalling] = useState(false);
  const [log, setLog] = useState("");
  const [done, setDone] = useState(false);
  const logRef = useRef<HTMLPreElement>(null);

  // Auto-discovered SSH targets / identities from the local ~/.ssh, plus a file
  // picker for choosing an identity by hand.
  const [ssh, setSsh] = useState<SshHosts | null>(null);
  useEffect(() => {
    if (open && !ssh) {
      fetchSshHosts()
        .then(setSsh)
        .catch(() => setSsh({ dir: "", hosts: [], identities: [] }));
    }
  }, [open, ssh]);

  // Prefill the whole form from a detected ~/.ssh/config host.
  const applyHost = (h: SshHost) => {
    if (!name.trim()) setName(h.host);
    setTarget(h.host);
    setPort(h.port ? String(h.port) : "");
    if (h.identity) setIdentity(h.identity);
  };

  useEffect(() => {
    if (logRef.current) logRef.current.scrollTop = logRef.current.scrollHeight;
  }, [log]);

  // Opens a terminal tile on this machine that runs the install on the device
  // over an interactive ssh, then steps aside so the user can type the sudo
  // password there. The install stream keeps waiting for that run's result.
  const [opening, setOpening] = useState(false);
  const [terminalError, setTerminalError] = useState("");
  const [terminalRun, setTerminalRun] = useState<DeviceSetupConnection | null>(null);
  const openInstallTerminal = async (connection: DeviceSetupConnection) => {
    setOpening(true);
    setTerminalError("");
    try {
      await enqueueLaunch(async () => {
        await creationIdle();
        const name = uniqueSessionName("agent-install", takenSessionNames(""));
        return createSessionInApp({ name, deviceId: THIS_MAC.id, deviceSetup: { id: "agent-install", connection } });
      });
      onClose();
      window.dispatchEvent(new Event("pzza-notification-terminal"));
    } catch (e) {
      setTerminalError(e instanceof Error ? e.message : String(e));
    } finally {
      setOpening(false);
    }
  };

  // The install is done: the device is added (once, even when its host is
  // listed already) and the dialog is ready for the next one.
  const finishDevice = (label: string, host: string) => {
    const known = useStore.getState().devices.some((device) => device.host === host || deviceHost(device) === host);
    if (!known) addDevice(label, host);
    notify({ category: "app", event: "setup-installed", title: "Device added", body: `${label} is ready. Its sessions and ports show up in the app.` });
    setName("");
    setTarget("");
    setPort("");
    setIdentity("");
    setServerHost("");
    setLog("");
    setDone(false);
    setTerminalRun(null);
    onClose();
  };

  const runInstall = async () => {
    if (!target.trim() || installing) return;
    const sshPort = port.trim() ? Number(port.trim()) : undefined;
    if (sshPort !== undefined && (!Number.isInteger(sshPort) || sshPort < 1 || sshPort > 65535)) {
      setDone(true);
      setLog("[failed] The port must be a number from 1 to 65535.\n");
      return;
    }
    // This run's details, fixed now: the form may change while it runs.
    const request: InstallOpts = {
      target: target.trim(),
      port: sshPort,
      identity: identity.trim() || undefined,
      serverHost: role === "client" && serverHost.trim() ? serverHost.trim() : undefined,
    };
    const label = name.trim() || request.target;
    setInstalling(true);
    setDone(false);
    setTerminalRun(null);
    setTerminalError("");
    setLog("");
    let text = "";
    let handedOff = false;
    try {
      await installAgent(request, (chunk) => {
        text += chunk;
        setLog(text);
        // Sudo needs a password: the terminal opens on its own, once.
        const needed = handedOff ? null : NEEDS_TERMINAL.exec(text);
        if (!needed) return;
        handedOff = true;
        const connection: DeviceSetupConnection = { ...request, result: needed[1] };
        setTerminalRun(connection);
        void openInstallTerminal(connection);
      });
    } catch (e) {
      text += `\n[failed] ${e instanceof Error ? e.message : String(e)}\n`;
      setLog(text);
    }
    setInstalling(false);
    setDone(true);
    if (SUCCEEDED.test(text)) {
      finishDevice(label, request.target);
    } else if (handedOff) {
      // The dialog stepped aside for the terminal; say so where the user is.
      notify({ category: "app", event: "setup-failed", title: "Device not added", body: `The install on ${label} did not finish. Open Add a device to see why.` });
    }
  };

  const waitingForTerminal = installing && terminalRun !== null;

  return (
    <Modal open={open} onClose={onClose} title="Add a device" icon={ServerCog} size="md">
      <p className="sw-lead">
        Enter the SSH details of a Linux or macOS machine you can already reach. PzzaCode installs
        its agent and everything the agent needs there, then adds the device. If the machine asks
        for its password, a terminal opens for you to type it.
      </p>

      {ssh && ssh.hosts.length > 0 ? (
        <div className="sw-detected">
          <span className="sw-detected-label">From your ~/.ssh/config</span>
          <div className="sw-chips">
            {ssh.hosts.map((h) => (
              <button
                key={h.host}
                type="button"
                className={`sw-chip ${target === h.host ? "on" : ""}`}
                title={`${h.user ? `${h.user}@` : ""}${h.hostname ?? h.host}${h.port ? `:${h.port}` : ""}`}
                onClick={() => applyHost(h)}
              >
                {h.host}
              </button>
            ))}
          </div>
        </div>
      ) : null}

      <div className="sw-form">
        <label className="sw-field">
          <span>Device name</span>
          <input value={name} onChange={(e) => setName(e.target.value)} placeholder="My server" />
        </label>
        <label className="sw-field">
          <span>SSH target</span>
          <input
            value={target}
            onChange={(e) => setTarget(e.target.value)}
            placeholder="user@host or ssh alias"
            spellCheck={false}
          />
        </label>
        <div className="sw-field-row">
          <label className="sw-field">
            <span>Port</span>
            <input value={port} onChange={(e) => setPort(e.target.value)} placeholder="22" />
          </label>
          <label className="sw-field sw-grow">
            <span>Identity file (optional)</span>
            <PathField
              value={identity}
              mode="file"
              start={ssh?.dir || undefined}
              placeholder="~/.ssh/id_ed25519"
              title="Choose a key file"
              pickerTitle="SSH identity file"
              onChange={(p) => setIdentity(p)}
            />
          </label>
        </div>
        <div className="sw-role">
          <button
            className={`sw-role-opt ${role === "source" ? "on" : ""}`}
            onClick={() => setRole("source")}
          >
            Source <span>has tmux</span>
          </button>
          <button
            className={`sw-role-opt ${role === "client" ? "on" : ""}`}
            onClick={() => setRole("client")}
          >
            Client <span>forwards to a source</span>
          </button>
        </div>
        {role === "client" ? (
          <label className="sw-field">
            <span>Forwards to (source host)</span>
            <input
              value={serverHost}
              onChange={(e) => setServerHost(e.target.value)}
              placeholder="my-server"
              spellCheck={false}
            />
          </label>
        ) : null}
      </div>

      {log ? (
        <pre className="sw-log" ref={logRef}>
          {log}
        </pre>
      ) : null}

      {waitingForTerminal ? (
        <p className="sw-lead">
          The device needs its password to install. Type it in the terminal that opened; the device
          is added here on its own once the install finishes.
        </p>
      ) : null}
      {terminalError ? <p className="sw-lead sw-fail">{terminalError}</p> : null}

      <div className="modal-actions">
        {/* Only when the terminal could not open (or was closed): open it again for the same run. */}
        {waitingForTerminal && terminalError && terminalRun ? (
          <button className="btn" onClick={() => void openInstallTerminal(terminalRun)} disabled={opening}>
            {opening ? <Loader2 size={14} className="sw-spin" /> : <SquareTerminal size={14} />}
            Open the terminal
          </button>
        ) : null}
        <button
          className="btn btn-accent"
          onClick={runInstall}
          disabled={installing || !target.trim()}
        >
          {installing ? <Loader2 size={14} className="sw-spin" /> : <ServerCog size={14} />}
          {waitingForTerminal ? "Waiting for the terminal..." : installing ? "Installing..." : done ? "Try again" : "Add device"}
        </button>
      </div>
    </Modal>
  );
}
