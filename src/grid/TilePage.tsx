import { useEffect, useRef, useState, type FormEvent } from "react";
import { ExternalLink, RotateCw, Smartphone } from "lucide-react";
import { confirmEditorDiscard } from "../editorChanges";
import { openPortManager } from "../hub/hubActions";
import { fetchPageCheck } from "../serverApi";
import { useForwardStatus } from "../state/forwarding";
import { useStore } from "../state/store";
import { openWebPage } from "../tileGit";
import { AsciiBackdrop } from "../ui/AsciiBackdrop";
import { visibleTimeout } from "../visibility";
import { CodeLayoutButtons } from "./CodeLayoutButtons";
import { onThisDevice, pageAddress, pagePort, portPage, shortAddress } from "./pageAddress";
import { refreshSessionPorts, useSessionPorts } from "./sessionPorts";
import "./TilePage.css";

const ALIVE_MS = 5000;
const STARTING_MS = 1500;
/** A page that never finishes loading is shown as far as it got. */
const COVER_MAX_MS = 8000;

/** Shows a page beside the tile's terminal, where the editor would be; unsaved edits there are asked about first. */
export async function showTilePage(tileId: string, page = ""): Promise<void> {
  if (await confirmEditorDiscard([tileId])) useStore.getState().openTilePage(tileId, page);
}

/**
 * The web page a session serves, or any other, beside its terminal. Without an
 * address it waits for the session's server and opens it by itself. A server
 * that stops and comes back loads its page again.
 */
export function TilePage({ tileId, host, session, deviceName, active }: { tileId: string; host: string; session: string; deviceName: string; active: boolean }) {
  const page = useStore((state) => state.tileCode[tileId]?.page ?? "");
  const open = useStore((state) => state.openTilePage);
  const ports = useSessionPorts(host, session, page ? "shown" : "waiting");
  const own = !!page && onThisDevice(page);
  // Another device's page is reached through its forwarded port. Unknown in a window of its own, where asking the port has to do.
  const away = useForwardStatus((state) => !!host && own && state.revision > 0 && !(state.host === host && state.forwarded.includes(pagePort(page))));
  const [up, setUp] = useState<boolean | null>(null);
  const [framable, setFramable] = useState(true);
  const [shown, setShown] = useState(false);
  const [load, setLoad] = useState(0);
  // The load that has something to show. Until then the panel keeps its own ground: a page that is still empty is a white one.
  const [drawn, setDrawn] = useState(0);
  const covered = !shown || drawn !== load;
  useEffect(() => {
    if (!shown || !covered) return;
    const timer = setTimeout(() => setDrawn(load), COVER_MAX_MS);
    return () => clearTimeout(timer);
  }, [shown, covered, load]);
  // Load again asks the server anew: it may have been started differently meanwhile.
  const [round, setRound] = useState(0);
  const again = () => setRound((count) => count + 1);
  const [phone, setPhone] = useState(false);
  const [draft, setDraft] = useState<string | null>(null);
  const [bad, setBad] = useState(false);
  const field = useRef<HTMLInputElement>(null);

  const only = ports.length === 1 ? ports[0] : undefined;
  useEffect(() => { if (!page && only !== undefined) open(tileId, portPage(only)); }, [page, only, open, tileId]);

  useEffect(() => {
    setUp(null);
    setShown(false);
    setDraft(null);
    setBad(false);
  }, [page, away]);
  useEffect(() => {
    if (!page || away) return;
    const controller = new AbortController();
    let cancel: (() => void) | undefined;
    let known: boolean | null = null;
    const look = async () => {
      const result = await fetchPageCheck(page, known !== true, controller.signal).catch(() => null);
      if (controller.signal.aborted) return;
      if (result && result.up !== known) {
        known = result.up;
        setUp(known);
        if (known) { setFramable(result.framable); setShown(true); setLoad((count) => count + 1); refreshSessionPorts(host); }
      }
      // A site on the web is not watched once it is there.
      if (own || !known) cancel = visibleTimeout(() => void look(), known || !own ? ALIVE_MS : STARTING_MS);
    };
    void look();
    return () => { controller.abort(); cancel?.(); };
  }, [page, own, away, round, host]);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (draft === null) { again(); return; }
    const next = pageAddress(draft, page);
    setBad(!next);
    if (!next) return;
    setDraft(null);
    open(tileId, next);
    field.current?.blur();
  };
  const name = page ? shortAddress(page) : "";
  const external = page ? <button type="button" className="btn btn-sm" onClick={() => openWebPage(page)}><ExternalLink size={13} aria-hidden="true" />Open in your browser</button> : null;

  // What stands in the page's place; over a page that loads, until it is drawn.
  const framed = !!page && !away && (up !== false || shown) && !(shown && !framable);
  const message = !page ? <>
    <h3>{ports.length ? "Which page?" : "Nothing is served here yet"}</h3>
    {ports.length ? <div className="tile-page-ports">{ports.map((port) => <button key={port} type="button" className="btn btn-sm" onClick={() => open(tileId, portPage(port))}>localhost:{port}</button>)}</div>
      : <p>Start your dev server in this terminal and its page opens here. Or type a port or a web address above.</p>}
  </> : away ? <>
    <h3>{name} runs on {deviceName}</h3>
    <p>Forward that device's ports to this one, and the page opens here.</p>
    <button type="button" className="btn btn-sm" onClick={openPortManager}>Open Ports</button>
  </> : framed ? (covered ? <h3>Opening {name}</h3> : null) : up === false ? <>
    <h3>{name} does not answer</h3>
    <p>{own ? "The page opens here as soon as its server runs." : "Check the address and your connection. The page opens here once it answers."}</p>
  </> : <>
    <h3>{name} can only open in your browser</h3>
    <p>The page does not allow being shown inside another window.</p>
    {external}
  </>;

  return <div className="tile-code tile-page">
    <div className="tile-code-bar">
      <button type="button" className="tile-btn" title="Load again" aria-label="Load again" disabled={!page || away} onMouseDown={(event) => event.stopPropagation()} onClick={again}><RotateCw size={13} /></button>
      <form className="tile-page-address" onSubmit={submit}>
        <input ref={field} value={draft ?? name} placeholder="Port or web address" aria-label="Address" aria-invalid={bad || undefined} title={bad ? "Type a port, like 3000, or a web address" : undefined}
          spellCheck={false} autoComplete="off" onMouseDown={(event) => event.stopPropagation()} onFocus={(event) => event.currentTarget.select()}
          onChange={(event) => { setDraft(event.target.value); setBad(false); }} onBlur={() => { if (!bad) setDraft(null); }}
          onKeyDown={(event) => { if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); setDraft(null); setBad(false); } }} />
      </form>
      <button type="button" className={`tile-btn tile-page-width ${phone ? "tile-btn-on" : ""}`} title={phone ? "Full width" : "Phone width"} aria-label="Phone width" aria-pressed={phone} onMouseDown={(event) => event.stopPropagation()} onClick={() => setPhone(!phone)}><Smartphone size={13} /></button>
      <button type="button" className="tile-btn" title="Open in your browser" aria-label="Open in your browser" disabled={!page} onMouseDown={(event) => event.stopPropagation()} onClick={() => openWebPage(page)}><ExternalLink size={13} /></button>
      <CodeLayoutButtons tileId={tileId} />
    </div>
    {framed && up === false ? <p className="tile-page-note" role="status">The server stopped. The page loads again once it is back.</p> : null}
    <div className="tile-page-body">
      {framed ? <div className={`tile-page-view ${phone ? "tile-page-phone" : ""} ${active ? "" : "tile-page-idle"} ${covered ? "is-covered" : ""}`} aria-busy={covered || undefined}>
        {/* No popups and no way to take over the window; its own origin keeps its storage and sign-ins. */}
        {shown ? <iframe key={load} src={page} title={`Page on ${name}`} sandbox="allow-scripts allow-same-origin allow-forms allow-downloads" referrerPolicy="no-referrer" onLoad={() => setDrawn(load)} /> : null}
      </div> : null}
      {message ? <div className="tile-page-stage">
        <AsciiBackdrop theme="graphite" seed={21} scrim="even" />
        <div className="tile-page-empty" role="status"><img src="/pzzacode.svg" alt="" className="tile-page-logo" />{message}</div>
      </div> : null}
    </div>
  </div>;
}
