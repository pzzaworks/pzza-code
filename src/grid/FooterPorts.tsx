import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ChevronUp, ExternalLink, Globe, PanelRight, Settings2 } from "lucide-react";
import { deviceNameFor } from "../devices";
import { openPortManager } from "../hub/hubActions";
import { PortRow, StopServiceButton, usePortDetails } from "../panels/PortsMenu";
import { useForwardStatus } from "../state/forwarding";
import { useStore } from "../state/store";
import { openWebPage } from "../tileGit";
import { useExclusiveMenu } from "../ui/menuBus";
import { moveInMenu, useMenuFocus } from "../ui/menuKeyboard";
import { portPage } from "./pageAddress";
import { lastPortDetails, refreshSessionPorts, servedBy } from "./sessionPorts";
import { stripPanelStyle } from "./stripPanel";
import { showTilePage } from "./TilePage";

const WIDTH = 360;

/**
 * What a session serves, as one button in its tile's status bar: the port, or
 * how many there are. It opens them as the Port manager lists them, each to
 * show beside the terminal, open in the browser or stop.
 */
export function FooterPorts({ tileId, host, session, ports }: { tileId: string; host: string; session: string; ports: readonly number[] }) {
  const [anchor, setAnchor] = useState<DOMRect | null>(null);
  const button = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const close = useCallback(() => setAnchor(null), []);
  const open = anchor !== null;
  useExclusiveMenu(`tile-ports:${tileId}`, open, close);
  useMenuFocus(open, panel);

  useEffect(() => {
    if (!open) return;
    // The question before a service is stopped belongs to this panel.
    const asking = () => !!document.querySelector(".modal[role='alertdialog']");
    const onDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (button.current?.contains(target) || panel.current?.contains(target) || asking()) return;
      close();
    };
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape" && !asking()) close(); };
    const place = () => setAnchor(button.current?.getBoundingClientRect() ?? null);
    document.addEventListener("mousedown", onDown, true);
    document.addEventListener("keydown", onKey, true);
    window.addEventListener("resize", place);
    return () => {
      document.removeEventListener("mousedown", onDown, true);
      document.removeEventListener("keydown", onKey, true);
      window.removeEventListener("resize", place);
    };
  }, [open, close]);

  const label = ports.length === 1 ? `This session serves port ${ports[0]}` : `This session serves ${ports.length} ports: ${ports.join(", ")}`;
  return <>
    <button ref={button} type="button" className={`tile-strip-usage tile-strip-ports ${open ? "is-open" : ""}`} title={label} aria-label={label} aria-haspopup="dialog" aria-expanded={open}
      onMouseDown={(event) => event.stopPropagation()} onClick={() => setAnchor(open ? null : button.current?.getBoundingClientRect() ?? null)}>
      <Globe size={11} aria-hidden="true" />
      <b>{ports.length === 1 ? ports[0] : `${ports.length} ports`}</b>
      <ChevronUp size={10} aria-hidden="true" />
    </button>
    {anchor ? createPortal(
      <div ref={panel} className="menu menu-panel menu-compact tile-ports-menu" role="dialog" aria-label={`Ports of ${session}`} tabIndex={-1} style={stripPanelStyle(anchor, WIDTH)} onKeyDown={moveInMenu} onMouseDown={(event) => event.stopPropagation()}>
        <SessionPortList tileId={tileId} host={host} session={session} close={close} />
      </div>, document.body) : null}
  </>;
}

function SessionPortList({ tileId, host, session, close }: { tileId: string; host: string; session: string; close: () => void }) {
  const deviceName = useStore((state) => deviceNameFor(state.devices, host));
  const [round, setRound] = useState(0);
  const [error, setError] = useState("");
  const { details, loading } = usePortDetails(host, true, round);
  // Another device's port opens here once it is forwarded.
  const away = useForwardStatus((state) => (host && state.revision > 0 ? (state.host === host ? state.forwarded : []) : null));
  // The status bar has read them already: they show at once.
  const entries = (loading && !details.length ? lastPortDetails(host) : details).filter((entry) => servedBy(entry, session)).sort((a, b) => a.port - b.port);
  return <div className="menu-body">
    <div className="menu-head-title">Ports</div>
    <div className="ports-box">
      {entries.length ? entries.map((entry) => {
        const reachable = !away || away.includes(entry.port);
        const show = () => { close(); void showTilePage(tileId, portPage(entry.port)); };
        return <PortRow key={entry.port} entry={entry} session={session} onPick={show} actions={<>
          <button type="button" className="tile-btn" title="Show beside the terminal" aria-label={`Show localhost:${entry.port} beside the terminal`} onClick={show}><PanelRight size={13} aria-hidden="true" /></button>
          <button type="button" className="tile-btn" title={reachable ? "Open in your browser" : `Forward ${deviceName}'s ports to open this one in your browser`} aria-label={`Open localhost:${entry.port} in the browser`} disabled={!reachable}
            onClick={() => { close(); openWebPage(portPage(entry.port)); }}><ExternalLink size={13} aria-hidden="true" /></button>
          <StopServiceButton port={entry.port} host={host} hostName={deviceName} containers={entry.containers ?? []} processes={entry.processes} onError={setError}
            onStopped={() => { setRound((count) => count + 1); refreshSessionPorts(host); }} />
        </>} />;
      }) : <p className="settings-empty">Nothing is served here any more.</p>}
    </div>
    {error ? <p className="tile-ports-error" role="alert">{error}</p> : null}
    <button type="button" className="menu-item" onClick={() => { close(); openPortManager(); }}><Settings2 size={15} aria-hidden="true" />Port manager</button>
  </div>;
}
