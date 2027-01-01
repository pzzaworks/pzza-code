import { useCallback, useDeferredValue, useMemo, useRef, useState } from "react";
import { ArrowDown, ArrowUp, CircleSlash, Ellipsis, ListX, Pause, Play, PhoneOff, Search, Skull, Square, SquareActivity, RefreshCw } from "lucide-react";
import type { DeviceProcess, ProcessSignal } from "../deviceHubTypes";
import { deviceHost, type Device } from "../devices";
import { fetchDeviceProcesses, signalDeviceProcess } from "../serverApi";
import { liveStatsAllowed, useDeviceHubPrefs } from "../state/deviceHubPrefs";
import { confirmAction } from "../ui/ConfirmDialog";
import { IconButton } from "../ui/IconButton";
import { HubLoading, HubMessage, LiveOff, LiveOffBar } from "./HubStates";
import { formatBytes, formatDuration, formatInterval } from "./hubFormat";
import { RowMenu, type RowMenuAnchor, type RowMenuItem } from "./RowMenu";
import { useHubPoll } from "./useHubPoll";

// Every process on the device: sortable, filterable, with signals behind a
// confirmation. The list polls only while this tab is open and live stats are
// on for the device; at most PAGE rows render at a time, so hundreds of
// processes stay smooth.

/** Every process a device plausibly runs, so a filter or another sort order never misses an idle one. */
const PROCESS_LIMIT = 5000;
const PAGE = 150;
const MIN_INTERVAL = 2500;

type SortKey = "cpu" | "memory" | "rss" | "name" | "user" | "pid" | "elapsed";
const COLUMNS: readonly { key: SortKey; label: string; numeric: boolean; className: string }[] = [
  { key: "name", label: "Name", numeric: false, className: "dh-col-name" },
  { key: "pid", label: "PID", numeric: true, className: "dh-col-num" },
  { key: "user", label: "User", numeric: false, className: "dh-col-user" },
  { key: "cpu", label: "CPU", numeric: true, className: "dh-col-num" },
  { key: "memory", label: "Mem", numeric: true, className: "dh-col-num" },
  { key: "rss", label: "RSS", numeric: true, className: "dh-col-num" },
  { key: "elapsed", label: "Elapsed", numeric: true, className: "dh-col-num" },
];

const SIGNALS: Record<ProcessSignal, { label: string; icon: RowMenuItem["icon"]; lead: (name: string) => string; note: string; confirm: string; danger?: boolean }> = {
  TERM: { label: "Terminate", icon: Square, lead: name => `Ask ${name} to quit?`, note: "It can save its work and clean up first.", confirm: "Terminate" },
  INT: { label: "Interrupt", icon: CircleSlash, lead: name => `Interrupt ${name}?`, note: "The same as pressing Ctrl+C in its terminal.", confirm: "Interrupt" },
  HUP: { label: "Hang up", icon: PhoneOff, lead: name => `Send hang up to ${name}?`, note: "Many services reload their settings on hang up; others quit.", confirm: "Hang up" },
  STOP: { label: "Pause", icon: Pause, lead: name => `Pause ${name}?`, note: "It stays paused until you continue it.", confirm: "Pause" },
  CONT: { label: "Continue", icon: Play, lead: name => `Continue ${name}?`, note: "", confirm: "Continue" },
  KILL: { label: "Kill", icon: Skull, lead: name => `Force ${name} to quit?`, note: "It cannot save its work or clean up.", confirm: "Kill", danger: true },
};
const MENU_ORDER: readonly ProcessSignal[] = ["TERM", "INT", "HUP", "STOP", "CONT", "KILL"];

// Unknown values (a process's CPU on its first sample) sort last in both directions.
function compare(a: DeviceProcess, b: DeviceProcess, key: SortKey, descending: boolean): number {
  const left = a[key];
  const right = b[key];
  if (left === null || right === null) return left === right ? a.pid - b.pid : left === null ? 1 : -1;
  const order = typeof left === "string" && typeof right === "string" ? left.localeCompare(right) : Number(left) - Number(right);
  return (descending ? -order : order) || a.pid - b.pid;
}

export function ProcessesTab({ device }: { device: Device }) {
  const host = deviceHost(device);
  const allowed = useDeviceHubPrefs(prefs => liveStatsAllowed(prefs, device.id));
  const interval = useDeviceHubPrefs(prefs => Math.max(prefs.interval, MIN_INTERVAL));
  const [held, setHeld] = useState(false);
  // Rows keep still while a row's menu is open, so the menu never points at a moved row.
  const [menu, setMenu] = useState<(RowMenuAnchor & { process: DeviceProcess }) | null>(null);
  const load = useCallback((signal: AbortSignal) => fetchDeviceProcesses(host, PROCESS_LIMIT, signal), [host]);
  const poll = useHubPoll(`processes:${host}`, load, { live: allowed && !held && !menu, interval });

  const [sort, setSort] = useState<{ key: SortKey; descending: boolean }>({ key: "cpu", descending: true });
  const [query, setQuery] = useState("");
  const filter = useDeferredValue(query.trim().toLowerCase());
  const [limit, setLimit] = useState(PAGE);
  const [notice, setNotice] = useState<{ text: string; error: boolean } | null>(null);
  const root = useRef<HTMLDivElement>(null);

  const rows = useMemo(() => {
    const list = poll.data?.processes ?? [];
    const matched = filter ? list.filter(process => process.name.toLowerCase().includes(filter) || process.user.toLowerCase().includes(filter) || String(process.pid).startsWith(filter)) : list;
    return [...matched].sort((a, b) => compare(a, b, sort.key, sort.descending));
  }, [poll.data, filter, sort]);

  const toggleSort = (key: SortKey, numeric: boolean) => {
    setSort(current => current.key === key ? { key, descending: !current.descending } : { key, descending: numeric });
    setLimit(PAGE);
  };

  const closeMenu = useCallback(() => setMenu(null), []);
  const send = async (process: DeviceProcess, signal: ProcessSignal) => {
    setMenu(null);
    const spec = SIGNALS[signal];
    if (signal !== "CONT") {
      const accepted = await confirmAction({
        title: `${spec.label} process`,
        message: spec.lead(process.name),
        rows: [{ label: "Name", value: process.name }, { label: "PID", value: String(process.pid) }, { label: "User", value: process.user }],
        note: spec.note,
        confirmLabel: spec.confirm,
        danger: spec.danger === true,
      });
      if (!accepted) return;
    }
    try {
      await signalDeviceProcess(host, process.pid, process.name, signal);
      setNotice({ text: `Sent ${spec.label.toLowerCase()} to ${process.name} (${process.pid}).`, error: false });
      poll.refresh();
    } catch (error) {
      setNotice({ text: error instanceof Error ? error.message : String(error), error: true });
    }
  };

  if (!poll.data) {
    if (!allowed) return <div className="dh-page"><LiveOff device={device} what="The process list" onRefresh={poll.refresh} refreshing={poll.busy} /></div>;
    if (poll.error) return <div className="dh-page"><HubMessage icon={ListX} tone="danger" title="Processes are unavailable" detail={poll.error}>
      <button type="button" className="btn btn-sm" onClick={poll.refresh}>Try again</button>
    </HubMessage></div>;
    return <div className="dh-page"><HubLoading label="Listing processes" /></div>;
  }

  const total = poll.data.total;
  const shown = rows.slice(0, limit);
  return <div className="dh-page dh-proc" ref={root}>
    {!allowed ? <LiveOffBar device={device} onRefresh={poll.refresh} refreshing={poll.busy} /> : null}
    <div className="dh-toolbar">
      <label className="dh-search">
        <Search size={14} strokeWidth={1.9} aria-hidden="true" />
        <input type="search" value={query} placeholder="Filter by name, user or PID" aria-label="Filter processes" spellCheck={false}
          onChange={event => { setQuery(event.target.value); setLimit(PAGE); }} onKeyDown={event => { if (event.key === "Escape" && query) { event.preventDefault(); setQuery(""); } }} />
      </label>
      <span className="dh-toolbar-meta">
        {filter ? `${rows.length.toLocaleString()} of ` : ""}{total.toLocaleString()} processes
        {allowed ? <span className="dh-dim">{held ? " · paused" : ` · every ${formatInterval(interval)}`}</span> : null}
      </span>
      {allowed ? <IconButton icon={held ? Play : Pause} title={held ? "Resume updates" : "Pause updates"} active={held} onClick={() => setHeld(value => !value)} size={15} /> : null}
      <IconButton icon={RefreshCw} title="Refresh" onClick={poll.refresh} loading={poll.busy} allowWhileLoading size={15} />
    </div>
    {poll.error ? <p className="dh-warnbar" role="status">Last update failed. {poll.error}</p> : null}
    {notice ? <p className={notice.error ? "dh-inline-error" : "dh-inline-ok"} role={notice.error ? "alert" : "status"}>{notice.text}</p> : null}

    <div className="dh-table-scroll">
      <table className="dh-table">
        <thead>
          <tr>
            {COLUMNS.map(column => {
              const active = sort.key === column.key;
              return <th key={column.key} className={column.className} aria-sort={active ? (sort.descending ? "descending" : "ascending") : "none"} scope="col">
                <button type="button" className={`dh-sort ${active ? "is-active" : ""}`} onClick={() => toggleSort(column.key, column.numeric)}>
                  {column.label}
                  {active ? (sort.descending ? <ArrowDown size={11} strokeWidth={2.2} aria-hidden="true" /> : <ArrowUp size={11} strokeWidth={2.2} aria-hidden="true" />) : null}
                </button>
              </th>;
            })}
            <th className="dh-col-actions" aria-label="Actions" />
          </tr>
        </thead>
        <tbody>
          {shown.map(process => <tr key={process.pid} className={process.protected ? "is-protected" : undefined}>
            <td className="dh-col-name"><span className="dh-proc-name" title={process.name}>{process.name}</span>{process.threads && process.threads > 1 ? <span className="dh-dim dh-threads" title={`${process.threads} threads`}>{process.threads}</span> : null}</td>
            <td className="dh-col-num">{process.pid}</td>
            <td className="dh-col-user" title={process.user}>{process.user}</td>
            <td className="dh-col-num">{process.cpu === null
              ? <span className="dh-dim" title="Measured from the next update">–</span>
              : <span className={process.cpu >= 90 ? "dh-hot" : process.cpu >= 50 ? "dh-warm" : undefined}>{process.cpu.toFixed(1)}</span>}</td>
            <td className="dh-col-num">{process.memory.toFixed(1)}</td>
            <td className="dh-col-num">{formatBytes(process.rss)}</td>
            <td className="dh-col-num">{formatDuration(process.elapsed)}</td>
            <td className="dh-col-actions">
              <button type="button" className="dh-row-action" aria-haspopup="menu" aria-expanded={menu?.key === String(process.pid)}
                disabled={process.protected} title={process.protected ? "Protected: the agent and PID 1 cannot be signalled" : `Actions for ${process.name}`}
                onClick={event => {
                  const trigger = event.currentTarget;
                  setMenu(current => current?.key === String(process.pid) ? null : { key: String(process.pid), rect: trigger.getBoundingClientRect(), trigger, process });
                }}>
                <Ellipsis size={15} strokeWidth={1.9} aria-hidden="true" />
              </button>
            </td>
          </tr>)}
        </tbody>
      </table>
      {!rows.length ? <HubMessage icon={SquareActivity} title={filter ? "No process matches" : "No processes"} detail={filter ? "Try another name, user or PID." : undefined} /> : null}
      {rows.length > limit ? <div className="dh-more">
        <button type="button" className="btn btn-sm" onClick={() => setLimit(value => value + PAGE)}>Show {Math.min(PAGE, rows.length - limit)} more</button>
        <span className="dh-dim">{limit.toLocaleString()} of {rows.length.toLocaleString()} shown</span>
      </div> : null}
      {total > (poll.data.processes.length) && !filter ? <p className="dh-note dh-more">The {poll.data.processes.length.toLocaleString()} busiest processes are listed.</p> : null}
    </div>

    {menu ? <RowMenu anchor={menu} within={root} label={`Actions for ${menu.process.name}`} onClose={closeMenu}
      items={MENU_ORDER.map(signal => ({ id: signal, label: SIGNALS[signal].label, icon: SIGNALS[signal].icon, hint: signal, danger: SIGNALS[signal].danger }))}
      onPick={id => { void send(menu.process, id as ProcessSignal); }} /> : null}
  </div>;
}
