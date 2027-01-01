import { useEffect, useRef, useState } from "react";
import { ChevronRight, ClipboardPaste, Copy, Download, RotateCcw, Save, Trash2, Upload } from "lucide-react";
import { AsyncButton } from "../ui/AsyncButton";
import { confirmAction } from "../ui/ConfirmDialog";
import { deleteWorkspaceSnapshot, exportWorkspaceSnapshot, importWorkspaceSnapshot, relaunchWorkspaceSnapshot, renameWorkspaceSnapshot, saveWorkspaceSnapshot, snapshotPreview, scanSnapshotSessions, useWorkspaceSnapshots, type PreviewEntry, type PreviewStatus, type RelaunchResult, type SnapshotScan } from "../state/workspaceSnapshots";
import type { WorkspaceSnapshot } from "../workspaceSnapshots";
import { fileNamePart, saveTextFile } from "../saveFile";

function relaunchSummary(result: RelaunchResult): string {
  const parts = [
    result.createdWorkspace ? `Recreated the ${result.createdWorkspace} workspace` : "",
    result.started.length ? `Started ${result.started.join(", ")}` : "",
    result.moved.length ? `moved here: ${result.moved.join(", ")}` : "",
    result.opened.length ? `opened here: ${result.opened.join(", ")}` : "",
    result.resumed.length ? `continued the agent in ${result.resumed.join(", ")}` : "",
    result.running.length ? `already running: ${result.running.join(", ")}` : "",
    result.failed.length ? `failed: ${result.failed.map(item => `${item.session} (${item.error})`).join("; ")}` : "",
    result.branches.length ? `now on another branch: ${result.branches.map(item => `${item.session} is on ${item.now} (saved on ${item.saved})`).join(", ")}` : "",
  ].filter(Boolean);
  return parts.length ? `${parts.join("; ")}.` : "Nothing to relaunch.";
}

const PREVIEW_LABELS: Record<PreviewStatus, string> = { start: "Will start", resume: "Agent restarts", running: "Running", move: "Moves here", open: "Opens here", "no-device": "Device missing" };
const previewLabel = (entry: PreviewEntry) => (entry.status === "resume" && entry.moves ? "Agent restarts here" : PREVIEW_LABELS[entry.status]);
// Whether restoring does anything to the session, so it can be ticked.
const canRestore = (entry: PreviewEntry) => entry.status !== "running" && entry.status !== "no-device";

// What restoring a snapshot will do, session by session, with a checkbox for
// each one that would change; nothing runs until Restore is pressed.
function SnapshotPreview({ snapshotId, onDone, onCancel }: { snapshotId: string; onDone: (result: RelaunchResult) => void; onCancel: () => void }) {
  const relaunching = useWorkspaceSnapshots((s) => s.relaunching);
  const [continueChats, setContinueChats] = useState(true);
  // Null until the devices said which sessions run.
  const [scan, setScan] = useState<SnapshotScan | null>(null);
  useEffect(() => {
    let current = true;
    void scanSnapshotSessions(snapshotId).then((found) => { if (current) setScan(found); });
    return () => { current = false; };
  }, [snapshotId]);
  const entries = snapshotPreview(snapshotId, continueChats, scan ?? undefined);
  const [unchecked, setUnchecked] = useState<Set<string>>(() => new Set());
  const chosen = entries.filter((entry) => canRestore(entry) && !unchecked.has(entry.key));
  const toggle = (key: string) => setUnchecked((current) => { const next = new Set(current); if (next.has(key)) next.delete(key); else next.add(key); return next; });
  const run = async () => onDone(await relaunchWorkspaceSnapshot(snapshotId, { continueChats, only: chosen.map((entry) => entry.key) }));
  return (
    <div className="snap-preview" role="group" aria-label="Restore preview">
      {entries.map((entry) => {
        const can = canRestore(entry);
        return (
          <label key={entry.key} className={`snap-preview-row ${can ? "" : "is-off"}`}>
            <input type="checkbox" checked={can && !unchecked.has(entry.key)} disabled={!can || relaunching !== null} onChange={() => toggle(entry.key)} aria-label={`Restore ${entry.session}`} />
            <span className="snap-preview-name">{entry.session}</span>
            <span className={`snap-preview-status is-${entry.status}`}>{previewLabel(entry)}</span>
            {entry.agent || entry.branch ? <span className="snap-preview-meta">{[entry.agent, entry.branch ? `⎇ ${entry.branch}` : ""].filter(Boolean).join(" · ")}</span> : null}
          </label>
        );
      })}
      <label className="snap-preview-option">
        <input type="checkbox" checked={continueChats} onChange={() => setContinueChats(!continueChats)} disabled={relaunching !== null} />
        Continue agent conversations
      </label>
      <div className="snap-preview-actions">
        <button type="button" className="btn btn-sm" onClick={onCancel} disabled={relaunching !== null}>Cancel</button>
        <AsyncButton className="btn btn-sm btn-accent" icon={RotateCcw} iconSize={13} loading={relaunching === snapshotId || scan === null} disabled={relaunching !== null || scan === null || chosen.length === 0} onClick={() => void run()}>
          {scan === null ? "Checking sessions" : chosen.length ? `Restore ${chosen.length}` : "Nothing to restore"}
        </AsyncButton>
      </div>
    </div>
  );
}

// One snapshot: its name (click to rename), what it holds, and its actions.
function SnapshotRow({ snapshot, open, busy, onToggle, onCopy, onExport, onError }: { snapshot: WorkspaceSnapshot; open: boolean; busy: boolean; onToggle: () => void; onCopy: () => void; onExport?: () => void; onError: (message: string) => void }) {
  const [renaming, setRenaming] = useState(false);
  const [draft, setDraft] = useState(snapshot.name);
  const finish = (save: boolean) => {
    try {
      if (save) renameWorkspaceSnapshot(snapshot.id, draft);
    } catch (error) {
      onError(error instanceof Error ? error.message : "Could not rename the snapshot.");
    }
    setRenaming(false);
  };
  const remove = async () => {
    if (await confirmAction({ title: "Delete this snapshot?", message: `Delete ${snapshot.name}?`, note: "Its sessions keep running. This cannot be undone.", confirmLabel: "Delete snapshot", danger: true })) deleteWorkspaceSnapshot(snapshot.id);
  };
  const when = new Date(snapshot.createdAt).toLocaleString([], snapshot.auto ? { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" } : { month: "short", day: "numeric" });
  return (
    <div className="snap-row">
      <div className="snap-row-copy">
        {renaming ? (
          <input className="snap-rename" aria-label="Snapshot name" autoFocus data-own-escape="" maxLength={80} value={draft}
            onChange={(e) => setDraft(e.target.value)} onBlur={() => finish(true)}
            onKeyDown={(e) => { if (e.key === "Enter") finish(true); else if (e.key === "Escape") finish(false); }} />
        ) : (
          <button type="button" className="snap-name" title="Rename" onClick={() => { setDraft(snapshot.name); setRenaming(true); }}>{snapshot.name}</button>
        )}
        <span className="snap-meta" title={snapshot.sessions.map((entry) => entry.session).join(", ")}>
          {snapshot.auto ? "Auto · " : ""}{snapshot.sessions.length} session{snapshot.sessions.length === 1 ? "" : "s"} · {when}
        </span>
      </div>
      <button type="button" className={`snap-icon ${open ? "is-on" : ""}`} title="Restore" aria-label={`Restore ${snapshot.name}`} aria-expanded={open} disabled={busy} onClick={onToggle}><RotateCcw size={14} /></button>
      <button type="button" className="snap-icon" title="Copy to share" aria-label={`Copy ${snapshot.name}`} onClick={onCopy}><Copy size={14} /></button>
      {onExport ? <button type="button" className="snap-icon" title="Export to a file" aria-label={`Export ${snapshot.name}`} onClick={onExport}><Download size={14} /></button> : null}
      <button type="button" className="snap-icon" title="Delete" aria-label={`Delete ${snapshot.name}`} disabled={busy} onClick={() => void remove()}><Trash2 size={14} /></button>
    </div>
  );
}

// Snapshots of a workspace, folded away until needed: each one keeps its
// sessions (device, folder, agent, branch) and layout, plus one kept up to
// date automatically. Restore previews what it will do first; snapshots are
// shared by copying and pasting them, with no text to handle, or as files
// (`files`, in Settings, where there is room for it).
export function SnapshotSection({ workspace, snapshots, title = "Snapshots", files = false }: {
  /** Where new and imported snapshots go; absent for those of deleted workspaces. */
  workspace?: { id: string; name: string; hasSessions: boolean };
  snapshots: readonly WorkspaceSnapshot[];
  title?: string;
  files?: boolean;
}) {
  const relaunching = useWorkspaceSnapshots((s) => s.relaunching);
  const fileInput = useRef<HTMLInputElement>(null);
  const [expanded, setExpanded] = useState(false);
  const [previewing, setPreviewing] = useState<string | null>(null);
  const [note, setNote] = useState<{ text: string; failed: boolean } | null>(null);
  useEffect(() => {
    if (!note || note.failed) return;
    const timer = window.setTimeout(() => setNote(null), 5000);
    return () => window.clearTimeout(timer);
  }, [note]);

  const save = () => {
    if (!workspace) return;
    let snapshot: WorkspaceSnapshot | null;
    try {
      snapshot = saveWorkspaceSnapshot(workspace.id, `${workspace.name} · ${new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`);
    } catch (error) {
      setNote({ text: error instanceof Error ? error.message : "Could not save the snapshot.", failed: true });
      return;
    }
    setNote(snapshot ? { text: `Saved ${snapshot.name}. Click its name to rename it.`, failed: false } : { text: "This workspace has no sessions to save.", failed: true });
  };
  const copy = async (snapshot: WorkspaceSnapshot) => {
    try {
      await navigator.clipboard.writeText(exportWorkspaceSnapshot(snapshot.id));
      setNote({ text: `Copied ${snapshot.name}. Use Paste snapshot in PzzaCode on any device.`, failed: false });
    } catch {
      setNote({ text: "Could not copy the snapshot.", failed: true });
    }
  };
  const exportFile = async (snapshot: WorkspaceSnapshot) => {
    try {
      if (await saveTextFile(`${fileNamePart(snapshot.name)}.json`, exportWorkspaceSnapshot(snapshot.id))) setNote({ text: `Exported ${snapshot.name}.`, failed: false });
    } catch (error) {
      setNote({ text: typeof error === "string" ? error : "Could not export the snapshot.", failed: true });
    }
  };
  const add = async (read: () => Promise<string>, notOne: string) => {
    if (!workspace) return;
    try {
      const snapshot = importWorkspaceSnapshot(await read(), workspace.id);
      setNote({ text: `Added ${snapshot.name} with ${snapshot.sessions.length} session${snapshot.sessions.length === 1 ? "" : "s"}.`, failed: false });
    } catch (error) {
      setNote({ text: error instanceof Error ? error.message.replace("Paste a snapshot copied from PzzaCode.", notOne) : "Could not read the snapshot.", failed: true });
    }
  };

  const paste = () => add(() => navigator.clipboard.readText(), "Copy a snapshot in PzzaCode first, then paste it here.");

  return (
    <div className="field snap-section">
      <button type="button" className="snap-head" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
        <ChevronRight size={13} className="snap-chevron" aria-hidden="true" />
        <span className="snap-head-title">{title}</span>
        {snapshots.length ? <span className="field-hint">{snapshots.length}</span> : null}
      </button>
      {expanded ? (
        <div className="snap-body">
          {workspace ? <div className="snap-actions">
            <button type="button" className="btn btn-sm" onClick={save} disabled={!workspace.hasSessions} title={workspace.hasSessions ? "Save this workspace's sessions and layout" : "Add sessions to this workspace first"}>
              <Save size={13} strokeWidth={2} />
              Save current
            </button>
            <button type="button" className="btn btn-sm" onClick={() => void paste()} title="Add a snapshot copied in PzzaCode">
              <ClipboardPaste size={13} />
              Paste snapshot
            </button>
            {files ? <>
              <button type="button" className="btn btn-sm" onClick={() => fileInput.current?.click()} title="Add a snapshot exported to a file">
                <Upload size={13} />
                Import file
              </button>
              <input ref={fileInput} type="file" accept=".json,application/json" hidden onChange={(event) => {
                const file = event.target.files?.[0];
                event.target.value = "";
                if (file) void add(() => file.text(), "That file is not a snapshot exported from PzzaCode.");
              }} />
            </> : null}
          </div> : null}
          {snapshots.length ? (
            <div className="snap-list">
              {snapshots.map((snapshot) => (
                <div key={snapshot.id} className="snap-item">
                  <SnapshotRow snapshot={snapshot} open={previewing === snapshot.id} busy={relaunching !== null} onError={(text) => setNote({ text, failed: true })}
                    onToggle={() => { setNote(null); setPreviewing(previewing === snapshot.id ? null : snapshot.id); }} onCopy={() => void copy(snapshot)}
                    onExport={files ? () => void exportFile(snapshot) : undefined} />
                  {previewing === snapshot.id ? (
                    <SnapshotPreview snapshotId={snapshot.id} onCancel={() => setPreviewing(null)}
                      onDone={(result) => { setPreviewing(null); setNote({ text: relaunchSummary(result), failed: result.failed.length > 0 }); }} />
                  ) : null}
                </div>
              ))}
            </div>
          ) : <p className="snap-empty">Save this workspace to bring its sessions and layout back later. One is also kept automatically.</p>}
          {note ? <p className={`snap-note ${note.failed ? "is-error" : ""}`} role="status">{note.text}</p> : null}
        </div>
      ) : null}
    </div>
  );
}
