import { useIntegrationHealth } from "../state/integrationHealth";
import { useStore } from "../state/store";
import { deviceHost, THIS_MAC, type Device } from "../devices";
import { AsyncButton } from "../ui/AsyncButton";
import { useEffect, useRef, useState } from "react";
import { confirmAction } from "../ui/ConfirmDialog";
import { Check, Copy, Download, RefreshCw } from "lucide-react";
import { useMcpSettings } from "../state/mcpSettings";
import { deviceControlAllowed, GRANTS_EVENT, readDeviceControlGrants, useAppControlLinks, writeDeviceControlGrants } from "../state/appControlAccess";

const ENABLED_KEY = "pzza.mcp.enabled";

// MCP dropdown: a switch to expose pzzacode-mcp to agents, per-device
// switches that let agents on other devices control this window, and
// per-framework add so each coding agent and editor in server/lib/mcp.js can
// reach it. Add runs the client's own `mcp add` command where one exists,
// otherwise it merges the entry into the client's config file (keeping a
// private backup); Copy is for setups where the app cannot write the file.
export function McpMenu() {
  const devices = useStore(state => state.activeDevices);
  const health = useIntegrationHealth(state => state.devices);
  const checkAll = useIntegrationHealth(state => state.checkAll);
  const checking = useIntegrationHealth(state => state.batch?.status === "running");
  const links = useAppControlLinks(state => state.links);
  const { config: cfg, notes: note, busy, loading, error: configError, load, install, copy } = useMcpSettings();
  const readEnabled = () => { try { return localStorage.getItem(ENABLED_KEY) === "1"; } catch { return false; } };
  const [enabled, setEnabled] = useState(readEnabled);
  const [grants, setGrants] = useState(readDeviceControlGrants);
  const [consentPending, setConsentPending] = useState(false);
  const [consentError, setConsentError] = useState("");
  const consenting = useRef(false);
  useEffect(() => {
    const refresh = () => { setEnabled(readEnabled()); setGrants(readDeviceControlGrants()); };
    window.addEventListener("storage", refresh);
    window.addEventListener("pzza:mcp-enabled-changed", refresh);
    window.addEventListener(GRANTS_EVENT, refresh);
    return () => { window.removeEventListener("storage", refresh); window.removeEventListener("pzza:mcp-enabled-changed", refresh); window.removeEventListener(GRANTS_EVENT, refresh); };
  }, []);
  useEffect(() => {
    const timer = setTimeout(() => { void load().catch(() => {}); }, 200);
    return () => clearTimeout(timer);
  }, [load]);

  const toggle = async () => {
    if (consenting.current) return;
    const next = !readEnabled();
    consenting.current = true;
    setConsentPending(true);
    setConsentError("");
    try {
      if (!await confirmAction({ title: next ? "Allow app window control?" : "Disable app window control?", message: next ? "Let connected tools control terminals, files, settings and sessions in this window?" : "Stop accepting app window commands?", note: next ? "Enable only for integrations you trust. Risky actions still ask here first." : "Sessions and file and device tools keep running. Tools can no longer end sessions.", confirmLabel: next ? "Allow window control" : "Disable window control", danger: !next })) return;
      localStorage.setItem(ENABLED_KEY, next ? "1" : "0");
      setEnabled(next);
      window.dispatchEvent(new CustomEvent("pzza:mcp-enabled-changed", { detail: { enabled: next } }));
    } catch { setConsentError("Could not save app window control preferences. Access was not changed."); }
    finally { consenting.current = false; setConsentPending(false); }
  };

  // Lets the tools of one other device control this window, through that
  // device's own agent. Asked like the main switch, and off by default.
  const toggleDevice = async (device: Device) => {
    if (consenting.current) return;
    const current = readDeviceControlGrants();
    const next = !deviceControlAllowed(device, current);
    consenting.current = true;
    setConsentPending(true);
    setConsentError("");
    try {
      if (!await confirmAction(next
        ? { title: `Allow window control from ${device.name}?`, message: `Let tools on ${device.name} control terminals, files, settings and sessions in this window?`, note: "They reach this window through the PzzaCode agent on that device, over SSH. Risky actions still ask here first.", confirmLabel: "Allow window control" }
        : { title: `Stop window control from ${device.name}?`, message: `Stop accepting app window commands from tools on ${device.name}?`, note: "Its sessions and file and device tools keep running.", confirmLabel: "Stop window control", danger: true })) return;
      const latest = { ...readDeviceControlGrants() };
      if (next) latest[device.id] = deviceHost(device);
      else delete latest[device.id];
      writeDeviceControlGrants(latest);
      setGrants(latest);
    } catch { setConsentError("Could not save app window control preferences. Access was not changed."); }
    finally { consenting.current = false; setConsentPending(false); }
  };
  const deviceStatus = (device: Device) => {
    if (!deviceControlAllowed(device, grants)) return "Off";
    if (!enabled) return "Allowed. Turn on app window control to connect.";
    const link = links[device.id];
    if (!link || link.state === "connecting") return "Connecting…";
    if (link.state === "connected") return "Connected";
    return `Unavailable: ${link.detail}`;
  };
  const otherDevices = devices.filter(device => device.id !== THIS_MAC.id);

  const frameworks = cfg ? Object.entries(cfg.frameworks) : [];

  return (
    <div className="settings-page mcp-settings">

      <div className="settings-row">
        <div className="settings-row-copy">
          <span>Allow app window control</span>
          <small>Control sessions, workspaces, editors, and app settings.</small>
        </div>
        <button
          className={`switch ${enabled ? "switch-on" : ""}`}
          onClick={() => void toggle()}
          disabled={consentPending}
          role="switch"
          aria-label="Allow app window control"
          aria-checked={enabled}
        >
          <span className="switch-knob" />
        </button>
      </div>

      {consentError ? <p className="set-note" role="alert">{consentError}</p> : null}
      <p className="set-note">File, device and session tools remain available when window control is off, except ending a session: the user confirms that in an app window with window control on.</p>
      {otherDevices.length ? <section className="settings-section" aria-label="Window control from other devices">
        <h3 className="set-title">Window control from other devices</h3>
        {otherDevices.map(device => {
          const allowed = deviceControlAllowed(device, grants);
          return <div key={device.id} className="settings-row">
            <div className="settings-row-copy"><span>{device.name}</span><small role="status">{deviceStatus(device)}</small></div>
            <button
              className={`switch ${allowed ? "switch-on" : ""}`}
              onClick={() => void toggleDevice(device)}
              disabled={consentPending}
              role="switch"
              aria-label={`Allow window control from ${device.name}`}
              aria-checked={allowed}
            >
              <span className="switch-knob" />
            </button>
          </div>;
        })}
        <p className="set-note">Tools on an allowed device control this window through that device's own PzzaCode agent, reached over SSH from here. The device needs Node.js and PzzaCode running; its credentials never leave it.</p>
      </section> : null}
      <section className="settings-section" aria-label="Integration health">
        <div className="settings-row"><div className="settings-row-copy"><span>Automatic startup repairs</span><small>Check installed server commands on each device every minute. Preserve configuration and private backups when a repair is needed.</small></div><AsyncButton className="btn btn-sm" icon={RefreshCw} loading={checking || devices.some(device => health[deviceHost(device)]?.checking)} onClick={() => { checkAll(devices.map(device => ({ host: deviceHost(device), name: device.name }))); }}>Check now</AsyncButton></div>
        {devices.map(device => {
          const value = health[deviceHost(device)];
          return <details key={device.id} className="settings-disclosure"><summary>{device.name} · {value?.checking ? "Checking…" : value?.error ? "Unavailable" : value?.results.some(result => result.status === "unresolved") ? "Needs attention" : value?.results.some(result => result.status === "repaired") ? "Repaired" : value?.results.length ? "Ready" : "No servers configured"}</summary>
            {value?.error ? <p role="alert">{value.error}</p> : value?.results.map((result, index) => <div key={`${result.file}:${result.server}:${index}`} className="settings-row"><div className="settings-row-copy"><span>{result.server || result.framework} · {result.status}</span><small>{result.message}</small><small>{result.file}{result.scope ? ` · ${result.scope}` : ""}{result.backup ? ` · Backup: ${result.backup}` : ""}</small></div></div>)}
          </details>;
        })}
      </section>
      <section className="settings-section" aria-label="Integrations">
      <h3 className="set-title">Integrations</h3>
      <div className="mcp-list">
        {!cfg ? (
          <div className="settings-empty" role={configError ? "alert" : "status"}>
            <p>{configError ?? "Reading integrations…"}</p>
            {configError ? <AsyncButton className="btn btn-sm" icon={RefreshCw} iconSize={13} loading={loading} onClick={() => { void load().catch(() => {}); }}>Try again</AsyncButton> : null}
          </div>
        ) : (
          frameworks.map(([key, fw]) => (
            <div key={key} className="settings-row mcp-row">
              <div className="settings-row-copy"><span>{fw.label}</span>{note[key] ? <small role="status">{note[key]}</small> : null}</div>
              <div className="settings-actions">
                <AsyncButton className="btn btn-accent btn-sm" onClick={() => install(key).catch(() => {})} loading={busy === key} disabled={busy !== null || !enabled} icon={Download} iconSize={13}>
                  Add
                </AsyncButton>
                <button
                  className="btn btn-sm"
                  onClick={() => { void copy(key).catch(() => {}); }}
                  title="Copy configuration" aria-label={`Copy ${fw.label} configuration`}
                >
                  <Copy size={13} strokeWidth={2} /> Copy
                </button>
              </div>
            </div>
          ))
        )}
      </div>

      </section>
      {cfg ? (
        <p className="set-note mcp-path" title={cfg.path}>
          <Check size={11} strokeWidth={2.5} /> server: {cfg.path}
        </p>
      ) : null}
    </div>
  );
}
