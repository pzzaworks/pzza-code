import { useRef, useState } from "react";
import { ChevronDown, ChevronUp, ClipboardPaste, Copy, Download, LayoutGrid, Trash2, Upload } from "lucide-react";
import { useStore } from "../state/store";
import { useWorkspaceSnapshots } from "../state/workspaceSnapshots";
import { exportAllWorkspaces, importAllWorkspaces } from "../state/workspaceTransfer";
import { saveTextFile } from "../saveFile";
import { altBadge } from "../shortcuts";
import { tileWorkspaceId, visibleWorkspaces } from "../workspaces";
import { useWorkspaceIconSet } from "../workspaceIcons";
import { SnapshotSection } from "./WorkspaceSnapshots";
import { WorkspaceAvatar, WorkspaceLook, WorkspaceName, deleteWorkspace } from "./WorkspaceIdentity";

// Settings > General > Workspaces: which tabs show and in what order, every
// workspace's snapshots, and moving all of it to another machine.
export function WorkspacesSettings() {
  const workspaces = useStore((s) => s.workspaces);
  const sessionWs = useStore((s) => s.sessionWs);
  const defaultWorkspaceId = useStore((s) => s.defaultWorkspaceId);
  const tiles = useStore((s) => s.tiles);
  const snapshots = useWorkspaceSnapshots((s) => s.snapshots);
  const counts = new Map<string, number>();
  for (const tile of tiles) {
    const id = tileWorkspaceId({ sessionWs, defaultWorkspaceId }, tile);
    counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  const orphans = snapshots.filter((snapshot) => !workspaces.some((workspace) => workspace.id === snapshot.workspaceId));
  return <>
    <WorkspaceList counts={counts} />
    <section className="set-section settings-section" aria-label="Snapshots">
      <h4>Snapshots</h4>
      <div className="ws-set-snapshots">
        {workspaces.map((workspace) => <SnapshotSection key={workspace.id} title={workspace.name} files
          workspace={{ id: workspace.id, name: workspace.name, hasSessions: !!counts.get(workspace.id) }}
          snapshots={snapshots.filter((snapshot) => snapshot.workspaceId === workspace.id)} />)}
        {orphans.length ? <SnapshotSection title="Deleted workspaces" files snapshots={orphans} /> : null}
      </div>
    </section>
    <TransferSection />
  </>;
}

function ShowSwitch({ on, label, title, disabled, onToggle }: { on: boolean; label: string; title?: string; disabled?: boolean; onToggle: () => void }) {
  return <button type="button" className={`switch ${on ? "switch-on" : ""}`} role="switch" aria-checked={on} aria-label={label} title={title} disabled={disabled} onClick={onToggle}>
    <span className="switch-knob" />
  </button>;
}

function WorkspaceList({ counts }: { counts: ReadonlyMap<string, number> }) {
  const workspaces = useStore((s) => s.workspaces);
  const defaultWorkspaceId = useStore((s) => s.defaultWorkspaceId);
  const showAll = useStore((s) => s.showAllWorkspace);
  const setShowAll = useStore((s) => s.setShowAllWorkspace);
  const setHidden = useStore((s) => s.setWorkspaceHidden);
  const reorder = useStore((s) => s.reorderWorkspace);
  const [looking, setLooking] = useState<string | null>(null);
  useWorkspaceIconSet();
  const tabs = visibleWorkspaces(workspaces);
  const only = workspaces.length === 1;
  return <section className="set-section settings-section" aria-label="Workspaces">
    <h3 className="set-title">Workspaces</h3>
    <p className="set-note ws-set-intro">Turn a workspace off to take it out of the tabs and out of All. Its sessions keep running, and search still opens it.</p>
    <ul className="ws-set-list">
      <li className="ws-set-row">
        <div className="ws-set-line">
          <span className="ws-set-all-icon" aria-hidden="true"><LayoutGrid size={16} /></span>
          <div className="ws-set-copy">
            <span className="ws-set-all-name">All</span>
            <span className="set-hint">Every workspace turned on here, in one grid{showAll ? ` · ${altBadge(0)}` : ""}</span>
          </div>
          <ShowSwitch on={showAll} label="Show All in the tabs" onToggle={() => setShowAll(!showAll)} />
        </div>
      </li>
      {workspaces.map((workspace, index) => {
        const count = counts.get(workspace.id) ?? 0;
        const digit = tabs.indexOf(workspace) + 1;
        const lastVisible = !workspace.hidden && tabs.length === 1;
        return <li key={workspace.id} className={`ws-set-row ${workspace.hidden ? "is-hidden" : ""}`}>
          <div className="ws-set-line">
            <WorkspaceAvatar workspace={workspace} open={looking === workspace.id} onToggle={() => setLooking(looking === workspace.id ? null : workspace.id)} />
            <div className="ws-set-copy">
              <WorkspaceName workspace={workspace} />
              <span className="set-hint">
                {count} session{count === 1 ? "" : "s"}
                {workspace.id === defaultWorkspaceId ? <span title="Sessions without a workspace, and those of a deleted one, go here"> · Default</span> : null}
                {digit >= 1 && digit <= 9 ? ` · ${altBadge(digit)}` : ""}
              </span>
            </div>
            <div className="ws-set-actions">
              <button type="button" className="tile-btn" aria-label={`Move ${workspace.name} up`} title="Move up" disabled={index === 0} onClick={() => reorder(workspace.id, workspaces[index - 1].id, "before")}><ChevronUp size={14} aria-hidden="true" /></button>
              <button type="button" className="tile-btn" aria-label={`Move ${workspace.name} down`} title="Move down" disabled={index === workspaces.length - 1} onClick={() => reorder(workspace.id, workspaces[index + 1].id, "after")}><ChevronDown size={14} aria-hidden="true" /></button>
              <button type="button" className="tile-btn" aria-label={`Delete ${workspace.name}`} title={only ? "The last workspace stays" : "Delete"} disabled={only} onClick={() => void deleteWorkspace(workspace.id)}><Trash2 size={13} aria-hidden="true" /></button>
            </div>
            <ShowSwitch on={!workspace.hidden} label={`Show ${workspace.name} in the tabs`} title={lastVisible ? "One workspace always stays visible" : undefined} disabled={lastVisible} onToggle={() => setHidden(workspace.id, !workspace.hidden)} />
          </div>
          {looking === workspace.id ? <WorkspaceLook workspace={workspace} /> : null}
        </li>;
      })}
    </ul>
  </section>;
}

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

function TransferSection() {
  const [note, setNote] = useState<{ text: string; failed: boolean } | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const run = async (task: () => Promise<string | null>, fallback: string) => {
    setNote(null);
    try {
      const text = await task();
      if (text) setNote({ text, failed: false });
    } catch (error) {
      // Native commands reject with their message as plain text; a browser's own errors (clipboard, file) are not for reading.
      setNote({ text: typeof error === "string" ? error : error instanceof Error && error.name === "Error" ? error.message : fallback, failed: true });
    }
  };
  const add = (text: string) => {
    const { workspaces, snapshots, leftOut } = importAllWorkspaces(text);
    return `Added ${workspaces.join(", ")} with ${plural(snapshots, "snapshot")}.${snapshots ? " Restore one above to start its sessions." : ""}${leftOut ? ` ${plural(leftOut, "snapshot")} did not fit: the limit of saved snapshots is reached.` : ""}`;
  };
  return <section className="set-section settings-section" aria-label="Export and import">
    <h4>Export and import</h4>
    <div className="settings-row">
      <div className="settings-row-copy"><span>Export workspaces</span><span className="set-hint">Names, icons, columns, current sessions and saved snapshots. Includes folder paths and device addresses, never terminal output.</span></div>
      <div className="settings-actions">
        <button type="button" className="btn btn-sm" onClick={() => void run(async () => { await navigator.clipboard.writeText(exportAllWorkspaces()); return "Copied every workspace. Paste it in PzzaCode on another machine."; }, "Could not copy the workspaces.")}><Copy size={13} aria-hidden="true" />Copy</button>
        <button type="button" className="btn btn-sm" onClick={() => void run(async () => (await saveTextFile("PzzaCode workspaces.json", exportAllWorkspaces()) ? "Exported every workspace." : null), "Could not export the workspaces.")}><Download size={13} aria-hidden="true" />Export file</button>
      </div>
    </div>
    <div className="settings-row">
      <div className="settings-row-copy"><span>Import workspaces</span><span className="set-hint">Adds them next to yours. Nothing is replaced, and nothing starts.</span></div>
      <div className="settings-actions">
        <button type="button" className="btn btn-sm" onClick={() => void run(async () => add(await navigator.clipboard.readText()), "Could not read the clipboard.")}><ClipboardPaste size={13} aria-hidden="true" />Paste</button>
        <button type="button" className="btn btn-sm" onClick={() => fileInput.current?.click()}><Upload size={13} aria-hidden="true" />Import file</button>
        <input ref={fileInput} type="file" accept=".json,application/json" hidden onChange={(event) => {
          const file = event.target.files?.[0];
          event.target.value = "";
          if (file) void run(async () => add(await file.text()), "Could not read the file.");
        }} />
      </div>
    </div>
    {note ? <p className="settings-feedback" role={note.failed ? "alert" : "status"}>{note.text}</p> : null}
  </section>;
}
