import { useCallback, useEffect, useRef, useState } from "react";
import { RefreshCw, Trash2 } from "lucide-react";
import { isSessionTile, useStore } from "../../state/store";
import { deviceHost, type Device } from "../../devices";
import { killSession, scanDevice } from "../../serverApi";
import type { RemoteSession } from "../../connection";
import { sessionAge, sessionDisplayName } from "../../sessionMeta";
import { visibleInterval } from "../../visibility";
import { confirmEditorDiscard } from "../../editorChanges";
import { confirmAction } from "../../ui/ConfirmDialog";
import { IconButton } from "../../ui/IconButton";
import { LiveSessionIcon } from "../../ui/LiveSessionIcon";
import { Select } from "../../ui/Select";

// Every tmux session on one device, even ones this app never opened: add one
// to a workspace, move it, or end it. Scanned while the page shows it, and
// again whenever the app's sessions change on that device.

interface ScanState { loading: boolean; sessions: RemoteSession[]; error: string | null }

// The app's own window-view sessions stay out of the list.
const visible = (sessions: readonly RemoteSession[]) => sessions.filter((session) => !session.name.startsWith("pzza-v-"));

export function useDeviceSessions(device: Device, active: boolean) {
  const host = deviceHost(device);
  const [scan, setScan] = useState<ScanState>({ loading: active, sessions: [], error: null });
  const request = useRef<symbol | null>(null);
  const run = useCallback(() => {
    const ticket = Symbol();
    request.current = ticket;
    setScan((current) => ({ ...current, loading: true, error: null }));
    void scanDevice(host).then((sessions) => {
      if (request.current === ticket) setScan({ loading: false, sessions: visible(sessions), error: null });
    }).catch((error: unknown) => {
      if (request.current === ticket) setScan({ loading: false, sessions: [], error: error instanceof Error ? error.message : String(error) });
    });
  }, [host]);
  useEffect(() => {
    if (!active) return;
    run();
    const changed = (event: Event) => {
      const detail: unknown = event instanceof CustomEvent ? event.detail : undefined;
      if (detail && typeof detail === "object" && "host" in detail && (typeof detail.host === "string" ? detail.host : "") === host) run();
    };
    window.addEventListener("pzza:sessions-changed", changed);
    return () => { window.removeEventListener("pzza:sessions-changed", changed); request.current = null; };
  }, [active, host, run]);
  return { ...scan, rescan: run };
}

export function DeviceSessions({ device, active }: { device: Device; active: boolean }) {
  const host = deviceHost(device);
  const { loading, sessions, error, rescan } = useDeviceSessions(device, active);
  const tiles = useStore((s) => s.tiles);
  const tileTitles = useStore((s) => s.tileTitles);
  const sessionWs = useStore((s) => s.sessionWs);
  const workspaces = useStore((s) => s.workspaces);
  const connectionHost = useStore((s) => s.connection.host);
  const openSession = useStore((s) => s.openSession);
  const assignSession = useStore((s) => s.assignSession);
  const closeTile = useStore((s) => s.closeTile);
  const [ending, setEnding] = useState<string | null>(null);
  const [endError, setEndError] = useState<string | null>(null);
  const [now, setNow] = useState(Date.now);
  // Relative times ("3m") only tick while the window is visible.
  useEffect(() => (active ? visibleInterval(() => setNow(Date.now()), 30_000) : undefined), [active]);

  const options = [{ value: "", label: "Add to workspace..." }, ...workspaces.map((workspace) => ({ value: workspace.id, label: workspace.name }))];
  const end = async (session: string) => {
    if (ending) return;
    const tileId = host ? `${host}::${session}` : session;
    if (!await confirmAction({
      title: "End this session?",
      message: `End ${sessionDisplayName({ id: tileId, name: session }, tileTitles)} on ${device.name}?`,
      note: "Everything running in it stops. This cannot be undone.",
      confirmLabel: "End session",
      danger: true,
    })) return;
    setEnding(session);
    setEndError(null);
    try {
      const affected = tiles.filter(isSessionTile).filter((tile) => (tile.host ?? connectionHost ?? "") === host && (tile.session ?? tile.name) === session);
      if (!await confirmEditorDiscard(affected.map((tile) => tile.id))) return;
      await killSession(session, undefined, host);
      for (const tile of affected) closeTile(tile.id);
      rescan();
    } catch (cause) {
      setEndError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setEnding(null);
    }
  };

  return <>
    <div className="dv-card-tools">
      <span className="dv-muted">{loading ? "Scanning…" : error ? "Could not scan" : `${sessions.length} session${sessions.length === 1 ? "" : "s"}`}</span>
      <IconButton icon={RefreshCw} size={13} title={`Scan ${device.name} again`} loading={loading} onClick={rescan} />
    </div>
    {error ? <p className="dv-error" role="alert">{error}</p> : null}
    {endError ? <p className="dv-error" role="alert">{endError}</p> : null}
    {!loading && !error && sessions.length === 0 ? <p className="dv-empty">No tmux sessions on this device.</p> : null}
    {sessions.length ? <ul className="dv-list">
      {sessions.map((session) => {
        const tileId = host ? `${host}::${session.name}` : session.name;
        const isOpen = tiles.some((tile) => tile.id === tileId);
        return <li key={session.name} className="dv-list-row">
          <span className="dv-list-icon"><LiveSessionIcon session={session.name} host={host} size={13} /></span>
          <span className="dv-list-main">
            <span className="dv-list-title">{sessionDisplayName({ id: tileId, name: session.name }, tileTitles)}</span>
            <span className="dv-list-sub" title={session.createdAt && Number.isFinite(session.createdAt) && session.createdAt > 0 ? `Started ${new Date(session.createdAt).toLocaleString()}` : undefined}>
              {sessionAge(session.createdAt, now)}{session.attached ? " · live" : ""}{isOpen ? " · open" : ""}
            </span>
          </span>
          <span className="dv-list-select">
            <Select value={sessionWs[tileId] ?? ""} options={options} placeholder={isOpen ? "Move..." : "Add..."}
              onChange={(workspaceId) => { if (!workspaceId) return; openSession(session.name, undefined, host); assignSession(tileId, workspaceId); }} />
          </span>
          <IconButton icon={Trash2} size={13} danger title={`End ${session.name}`} loading={ending === session.name} onClick={() => void end(session.name)} />
        </li>;
      })}
    </ul> : null}
  </>;
}
