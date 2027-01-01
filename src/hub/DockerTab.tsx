import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { Box, Container, Ellipsis, FileText, HardDrive, Layers, Loader2, Network as NetworkIcon, Pause, Play, PlugZap, RefreshCw, RotateCcw, ShieldAlert, Square, Trash2, X } from "lucide-react";
import type { DockerContainer, DockerContainerAction, DockerOverview } from "../deviceHubTypes";
import { deviceHost, type Device } from "../devices";
import { dockerContainerAction, fetchDockerLogs, fetchDockerOverview } from "../serverApi";
import { liveStatsAllowed, useDeviceHubPrefs } from "../state/deviceHubPrefs";
import { confirmAction } from "../ui/ConfirmDialog";
import { IconButton } from "../ui/IconButton";
import { Segmented } from "../ui/Segmented";
import { Switch } from "../ui/Switch";
import { HubLoading, HubMessage, LiveOff, LiveOffBar } from "./HubStates";
import { formatBytes, formatInterval, formatPercent } from "./hubFormat";
import { RowMenu, type RowMenuAnchor, type RowMenuItem } from "./RowMenu";
import { useHubPoll } from "./useHubPoll";
import { forwardsFrom, reconnectDeviceSession } from "./hubActions";
import { AsyncButton } from "../ui/AsyncButton";

// Docker on one device: containers grouped by Compose project with their
// actions and logs, and read-only lists of images, volumes and networks. It
// loads only while this tab is open and the Docker view is on, and refreshes
// only while live stats are on for the device.

const MIN_INTERVAL = 2500;
const LOG_LINES = 400;

type Section = "containers" | "images" | "volumes" | "networks";

const ACTIONS: Record<DockerContainerAction, { label: string; done: string; icon: RowMenuItem["icon"]; danger?: boolean }> = {
  start: { label: "Start", done: "Started", icon: Play },
  stop: { label: "Stop", done: "Stopped", icon: Square },
  restart: { label: "Restart", done: "Restarted", icon: RotateCcw },
  pause: { label: "Pause", done: "Paused", icon: Pause },
  unpause: { label: "Unpause", done: "Unpaused", icon: Play },
  remove: { label: "Remove", done: "Removed", icon: Trash2, danger: true },
};

function actionsFor(state: DockerContainer["state"]): DockerContainerAction[] {
  switch (state) {
    case "running": return ["stop", "restart", "pause"];
    case "paused": return ["unpause", "stop"];
    case "restarting": return ["stop"];
    case "exited": case "created": case "dead": return ["start", "remove"];
    default: return [];
  }
}

const STATE_TONE: Record<DockerContainer["state"], string> = {
  running: "ok", paused: "warn", restarting: "warn", removing: "warn", created: "idle", exited: "idle", dead: "danger",
};

function DockerOff() {
  return <HubMessage icon={Container} title="The Docker view is off" detail="Turn it on to see containers, images, volumes and networks on this device.">
    <span className="dh-switch-row"><Switch on={false} onToggle={() => useDeviceHubPrefs.getState().update({ docker: true })} title="Show Docker" />Show Docker</span>
  </HubMessage>;
}

/**
 * Docker access granted after the shared SSH connection opened (a new docker
 * group membership) applies once that connection is replaced: reconnect
 * retires it, sets this app's port forwards from the device up again, and
 * asks Docker once more.
 */
function Reconnect({ device, onDone }: { device: Device; onDone: (problem: string | null) => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const reconnect = async () => {
    const forwards = forwardsFrom(device);
    const accepted = await confirmAction({
      title: "Reconnect",
      message: `Reconnect to ${device.name}?`,
      note: `Open terminals stay open. The next request signs in again.${forwards ? " Port forwards from this device are set up again." : ""}`,
      confirmLabel: "Reconnect",
    });
    if (!accepted) return;
    setBusy(true);
    setError(null);
    try {
      const outcome = await reconnectDeviceSession(device);
      // Reported by the tab, so the note stays once Docker answers and this state is gone.
      onDone(outcome.forwardsError ? `Reconnected, but port forwards could not be set up again. ${outcome.forwardsError}` : null);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setBusy(false);
    }
  };
  return <>
    <AsyncButton className="btn btn-accent btn-sm" icon={PlugZap} loading={busy} onClick={() => { void reconnect(); }}>Reconnect</AsyncButton>
    {error ? <p className="dh-inline-error" role="alert">{error}</p> : null}
  </>;
}

function Unavailable({ device, overview, onRefresh, onReconnected, busy }: { device: Device; overview: DockerOverview; onRefresh: () => void; onReconnected: (problem: string | null) => void; busy: boolean }) {
  const availability = overview.availability;
  if (availability.state === "missing") return <HubMessage icon={Box} title="Docker is not installed" detail="Install Docker on the device, then refresh.">
    <button type="button" className="btn btn-sm" disabled={busy} onClick={onRefresh}>Refresh</button>
  </HubMessage>;
  if (availability.state === "permission") return <HubMessage icon={ShieldAlert} tone="danger" title="No permission to use Docker" detail={availability.detail}>
    {availability.reconnect ? <Reconnect device={device} onDone={onReconnected} /> : null}
  </HubMessage>;
  if (availability.state === "stopped") return <HubMessage icon={PlugZap} title="Docker is not running" detail={<>{availability.detail ? <>{availability.detail}<br /></> : null}Start Docker on the device, then refresh.</>}>
    <button type="button" className="btn btn-sm" disabled={busy} onClick={onRefresh}>Refresh</button>
  </HubMessage>;
  return null;
}

// ---------------------------------------------------------------- logs

function LogsDrawer({ device, container, live, interval, onClose }: { device: Device; container: DockerContainer; live: boolean; interval: number; onClose: () => void }) {
  const host = deviceHost(device);
  const load = useCallback((signal: AbortSignal) => fetchDockerLogs(host, container.id, LOG_LINES, signal), [host, container.id]);
  const logs = useHubPoll(`logs:${host}:${container.id}`, load, { live, interval });
  const body = useRef<HTMLPreElement>(null);
  const close = useRef<HTMLButtonElement>(null);
  // Follows the end of the log unless the user scrolled up to read.
  const pinned = useRef(true);
  useEffect(() => { close.current?.focus({ preventScroll: true }); }, []);
  // Without live updates the drawer still loads once when it opens.
  const startedLive = useRef(live);
  const { refresh } = logs;
  useEffect(() => { if (!startedLive.current) refresh(); }, [refresh]);
  useLayoutEffect(() => {
    const element = body.current;
    if (element && pinned.current) element.scrollTop = element.scrollHeight;
  }, [logs.data]);
  const onKey = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key !== "Escape") return;
    event.preventDefault();
    event.stopPropagation();
    onClose();
  };
  const lines = logs.data ?? [];
  return <aside className="dh-drawer" aria-label={`Logs of ${container.name}`} onKeyDown={onKey} data-own-escape="">
    <header className="dh-drawer-head">
      <FileText size={14} strokeWidth={1.9} aria-hidden="true" />
      <div className="dh-drawer-title"><strong>{container.name}</strong><span className="dh-dim">Last {LOG_LINES} lines{live ? ` · every ${formatInterval(interval)}` : ""}</span></div>
      {/* Plain buttons: they keep Escape for the drawer (data-own-escape) instead of closing the hub. */}
      <button type="button" className="icon-btn" data-own-escape="" title="Refresh logs" aria-label="Refresh logs" aria-busy={logs.busy} onClick={logs.refresh}>{logs.busy ? <Loader2 size={15} className="async-spinner" /> : <RefreshCw size={15} strokeWidth={1.9} />}</button>
      <button ref={close} type="button" className="icon-btn" data-own-escape="" title="Close logs" aria-label="Close logs" onClick={onClose}><X size={15} strokeWidth={1.9} /></button>
    </header>
    {logs.error && !logs.data ? <HubMessage tone="danger" title="Logs are unavailable" detail={logs.error} />
      : !logs.data ? <HubLoading label="Reading logs" />
      : <pre ref={body} className="dh-logs" tabIndex={0} data-own-escape="" aria-label="Log lines"
        onScroll={event => { const element = event.currentTarget; pinned.current = element.scrollHeight - element.scrollTop - element.clientHeight < 24; }}>
        {lines.length ? lines.join("\n") : <span className="dh-dim">No log lines yet.</span>}
      </pre>}
    {logs.error && logs.data ? <p className="dh-warnbar" role="status">Last refresh failed. {logs.error}</p> : null}
  </aside>;
}

// ---------------------------------------------------------- containers

function ContainerRow({ container, pending, menuOpen, onMenu, onLogs }: {
  container: DockerContainer; pending: boolean; menuOpen: boolean;
  onMenu: (trigger: HTMLButtonElement) => void; onLogs: (trigger: HTMLButtonElement) => void;
}) {
  const actions = actionsFor(container.state);
  const memory = container.memoryUsed !== null ? `${formatBytes(container.memoryUsed)}${container.memoryLimit ? ` / ${formatBytes(container.memoryLimit)}` : ""}` : null;
  return <li className="dh-ctr">
    <span className={`dh-pill dh-pill-${STATE_TONE[container.state]}`}>{container.state}</span>
    <div className="dh-ctr-main">
      <strong title={container.name}>{container.name}</strong>
      <span className="dh-dim" title={container.image}>{container.image}</span>
    </div>
    <div className="dh-ctr-meta">
      {container.ports ? <span className="dh-ports" title={container.ports}>{container.ports}</span> : <span className="dh-dim">{container.status}</span>}
      {container.cpu !== null || memory ? <span className="dh-ctr-usage">
        {container.cpu !== null ? <span>CPU {formatPercent(container.cpu)}</span> : null}
        {memory ? <span>Mem {memory}</span> : null}
      </span> : null}
    </div>
    <div className="dh-ctr-actions">
      <button type="button" className="btn btn-sm" onClick={event => onLogs(event.currentTarget)}><FileText size={13} strokeWidth={1.9} aria-hidden="true" />Logs</button>
      <button type="button" className="dh-row-action" aria-haspopup="menu" aria-expanded={menuOpen} disabled={!actions.length || pending}
        title={pending ? "Working" : actions.length ? `Actions for ${container.name}` : "No actions while it changes state"} onClick={event => onMenu(event.currentTarget)}>
        <Ellipsis size={15} strokeWidth={1.9} aria-hidden="true" />
      </button>
    </div>
  </li>;
}

function Containers({ containers, pending, menuKey, onMenu, onLogs }: {
  containers: readonly DockerContainer[]; pending: ReadonlySet<string>; menuKey: string | null;
  onMenu: (container: DockerContainer, trigger: HTMLButtonElement) => void; onLogs: (container: DockerContainer, trigger: HTMLButtonElement) => void;
}) {
  const groups = useMemo(() => {
    const byProject = new Map<string, DockerContainer[]>();
    for (const container of containers) {
      const list = byProject.get(container.composeProject) ?? [];
      list.push(container);
      byProject.set(container.composeProject, list);
    }
    return [...byProject.entries()]
      .sort(([a], [b]) => (a ? 0 : 1) - (b ? 0 : 1) || a.localeCompare(b))
      .map(([project, list]) => ({ project, list: list.sort((a, b) => a.name.localeCompare(b.name)) }));
  }, [containers]);
  if (!containers.length) return <HubMessage icon={Container} title="No containers" detail="Containers on this device show up here." />;
  return <div className="dh-groups">
    {groups.map(group => <section key={group.project || "-"} className="dh-group" aria-label={group.project || "Standalone containers"}>
      <h4 className="dh-group-head">
        {group.project ? <Layers size={13} strokeWidth={1.9} aria-hidden="true" /> : <Box size={13} strokeWidth={1.9} aria-hidden="true" />}
        {group.project || "Standalone"}
        <span className="dh-dim">{group.list.filter(item => item.state === "running").length} of {group.list.length} running</span>
      </h4>
      <ul className="dh-ctr-list">
        {group.list.map(container => <ContainerRow key={container.id} container={container} pending={pending.has(container.id)} menuOpen={menuKey === container.id}
          onMenu={trigger => onMenu(container, trigger)} onLogs={trigger => onLogs(container, trigger)} />)}
      </ul>
    </section>)}
  </div>;
}

function ReadOnlyList({ overview, section }: { overview: DockerOverview; section: Exclude<Section, "containers"> }) {
  if (section === "images") return overview.images.length ? <table className="dh-table dh-table-plain">
    <thead><tr><th scope="col">Image</th><th scope="col">ID</th><th scope="col" className="dh-col-num">Size</th><th scope="col">Created</th><th scope="col">In use</th></tr></thead>
    <tbody>{overview.images.map(image => <tr key={`${image.id}:${image.repository}:${image.tag}`}>
      <td className="dh-col-name" title={`${image.repository}:${image.tag}`}>{image.repository}<span className="dh-dim">:{image.tag}</span></td>
      <td className="dh-mono">{image.id.replace(/^sha256:/, "").slice(0, 12)}</td>
      <td className="dh-col-num">{formatBytes(image.size)}</td>
      <td className="dh-dim">{image.createdAt}</td>
      <td><span className={`state-badge ${image.inUse ? "is-on" : ""}`}>{image.inUse ? "Yes" : "No"}</span></td>
    </tr>)}</tbody>
  </table> : <HubMessage icon={Layers} title="No images" />;
  if (section === "volumes") return overview.volumes.length ? <table className="dh-table dh-table-plain">
    <thead><tr><th scope="col">Volume</th><th scope="col">Driver</th><th scope="col">Mount point</th><th scope="col">In use</th></tr></thead>
    <tbody>{overview.volumes.map(volume => <tr key={volume.name}>
      <td className="dh-col-name" title={volume.name}>{volume.name}</td>
      <td>{volume.driver}</td>
      <td className="dh-mono dh-dim" title={volume.mountpoint}>{volume.mountpoint}</td>
      <td><span className={`state-badge ${volume.inUse ? "is-on" : ""}`}>{volume.inUse ? "Yes" : "No"}</span></td>
    </tr>)}</tbody>
  </table> : <HubMessage icon={HardDrive} title="No volumes" />;
  return overview.networks.length ? <table className="dh-table dh-table-plain">
    <thead><tr><th scope="col">Network</th><th scope="col">ID</th><th scope="col">Driver</th><th scope="col">Scope</th></tr></thead>
    <tbody>{overview.networks.map(network => <tr key={network.id}>
      <td className="dh-col-name">{network.name}</td>
      <td className="dh-mono">{network.id.slice(0, 12)}</td>
      <td>{network.driver}</td>
      <td>{network.scope}</td>
    </tr>)}</tbody>
  </table> : <HubMessage icon={NetworkIcon} title="No networks" />;
}

// ----------------------------------------------------------------- tab

export function DockerTab({ device }: { device: Device }) {
  const host = deviceHost(device);
  const enabled = useDeviceHubPrefs(prefs => prefs.docker);
  const allowed = useDeviceHubPrefs(prefs => liveStatsAllowed(prefs, device.id));
  const interval = useDeviceHubPrefs(prefs => Math.max(prefs.interval, MIN_INTERVAL));
  const [section, setSection] = useState<Section>("containers");
  const [menu, setMenu] = useState<(RowMenuAnchor & { container: DockerContainer }) | null>(null);
  const [logs, setLogs] = useState<{ container: DockerContainer; trigger: HTMLElement } | null>(null);
  // Actions on several containers can run side by side.
  const [pending, setPending] = useState<ReadonlySet<string>>(new Set());
  const [notice, setNotice] = useState<{ text: string; error: boolean } | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const load = useCallback((signal: AbortSignal) => fetchDockerOverview(host, signal), [host]);
  // The list holds still while a menu is open, and rests while logs are read.
  const poll = useHubPoll(`docker:${host}`, load, { live: allowed && !menu && !logs, interval, enabled });
  const closeMenu = useCallback(() => setMenu(null), []);
  const closeLogs = () => { logs?.trigger.focus({ preventScroll: true }); setLogs(null); };

  const run = async (container: DockerContainer, action: DockerContainerAction) => {
    setMenu(null);
    if (action === "stop" || action === "remove") {
      const accepted = await confirmAction({
        title: action === "stop" ? "Stop container" : "Remove container",
        message: action === "stop" ? `Stop ${container.name}?` : `Remove ${container.name}?`,
        rows: [{ label: "Container", value: container.name }, { label: "Image", value: container.image }, ...(container.composeProject ? [{ label: "Project", value: container.composeProject }] : [])],
        note: action === "stop" ? "It can be started again later." : "Its writable layer is deleted. Volumes are kept.",
        confirmLabel: ACTIONS[action].label,
        danger: action === "remove",
      });
      if (!accepted) return;
    }
    setPending(current => new Set(current).add(container.id));
    setNotice(null);
    try {
      await dockerContainerAction(host, container.id, action);
      setNotice({ text: `${ACTIONS[action].done} ${container.name}.`, error: false });
      poll.refresh();
    } catch (error) {
      setNotice({ text: error instanceof Error ? error.message : String(error), error: true });
    } finally {
      setPending(current => new Set([...current].filter(id => id !== container.id)));
    }
  };

  if (!enabled) return <div className="dh-page"><DockerOff /></div>;
  const overview = poll.data;
  if (!overview) {
    if (!allowed) return <div className="dh-page"><LiveOff device={device} what="Docker" onRefresh={poll.refresh} refreshing={poll.busy} /></div>;
    if (poll.error) return <div className="dh-page"><HubMessage icon={Container} tone="danger" title="Docker is unavailable" detail={poll.error}>
      <button type="button" className="btn btn-sm" onClick={poll.refresh}>Try again</button>
    </HubMessage></div>;
    return <div className="dh-page"><HubLoading label="Asking Docker" /></div>;
  }
  const reconnected = (problem: string | null) => { setNotice(problem ? { text: problem, error: true } : null); poll.refresh(); };
  const noticeLine = notice ? <p className={notice.error ? "dh-inline-error" : "dh-inline-ok"} role={notice.error ? "alert" : "status"}>{notice.text}</p> : null;
  if (overview.availability.state !== "ready") return <div className="dh-page">{noticeLine}<Unavailable device={device} overview={overview} onRefresh={poll.refresh} onReconnected={reconnected} busy={poll.busy} /></div>;

  const running = overview.containers.filter(container => container.state === "running").length;
  return <div className="dh-page dh-docker" ref={root}>
    {!allowed ? <LiveOffBar device={device} onRefresh={poll.refresh} refreshing={poll.busy} /> : null}
    <div className="dh-toolbar">
      <Segmented<Section> ariaLabel="Docker section" value={section} onChange={setSection} options={[
        { value: "containers", label: `Containers ${overview.containers.length}` },
        { value: "images", label: `Images ${overview.images.length}` },
        { value: "volumes", label: `Volumes ${overview.volumes.length}` },
        { value: "networks", label: `Networks ${overview.networks.length}` },
      ]} />
      <span className="dh-toolbar-meta">{running} running<span className="dh-dim"> · Docker {overview.availability.version}</span></span>
      <IconButton icon={RefreshCw} title="Refresh" onClick={poll.refresh} loading={poll.busy} allowWhileLoading size={15} />
    </div>
    {poll.error ? <p className="dh-warnbar" role="status">Last update failed. {poll.error}</p> : null}
    {noticeLine}
    <div className="dh-table-scroll">
      {section === "containers"
        ? <Containers containers={overview.containers} pending={pending} menuKey={menu?.key ?? null}
          onMenu={(container, trigger) => setMenu(current => current?.key === container.id ? null : { key: container.id, rect: trigger.getBoundingClientRect(), trigger, container })}
          onLogs={(container, trigger) => setLogs({ container, trigger })} />
        : <ReadOnlyList overview={overview} section={section} />}
    </div>
    {menu ? <RowMenu anchor={menu} within={root} label={`Actions for ${menu.container.name}`} onClose={closeMenu}
      items={actionsFor(menu.container.state).map(action => ({ id: action, label: ACTIONS[action].label, icon: ACTIONS[action].icon, danger: ACTIONS[action].danger }))}
      onPick={id => { void run(menu.container, id as DockerContainerAction); }} /> : null}
    {logs ? <LogsDrawer key={logs.container.id} device={device} container={logs.container} live={allowed} interval={interval} onClose={closeLogs} /> : null}
  </div>;
}
