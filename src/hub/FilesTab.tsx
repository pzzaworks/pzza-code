import { useCallback, useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import {
  ChevronRight,
  Copy,
  ExternalLink,
  FilePlus,
  FileText,
  Folder,
  FolderOpen,
  FolderPlus,
  Home,
  Info,
  LayoutGrid,
  Pencil,
  RefreshCw,
  Trash2,
} from "lucide-react";
import { deviceHost, type Device } from "../devices";
import { FolderTree } from "../grid/FileTree";
import { beginFileMutation, notifyFileMutation, remapFilePath } from "../editorChanges";
import { editorRoot, targetWorkspace } from "../openFiles";
import { createFsEntry, deleteFile, fetchFileStat, fetchGitChanges, listDir, moveFile, type FsStat } from "../serverApi";
import { confirmAction } from "../state/confirmations";
import { useDeviceHub } from "../state/deviceHub";
import { IS_MAC } from "../shortcuts";
import { fileBaseName, fileFolder, useStore } from "../state/store";
import { AsyncButton } from "../ui/AsyncButton";
import { Modal } from "../ui/Modal";
import { formatBytes } from "./hubFormat";
import { HubLoading, HubMessage } from "./HubStates";
import "./FilesTab.css";

// The Devices hub's Files tab: one device's home folder as a tree on the left
// and the picked item's details and actions on the right. Everything goes
// through the agent's guarded file routes, so another device is reached over
// ssh and only inside its home folder (this Mac also opens folders the user
// opened with PzzaCode). Open hands the item to a file or folder tile on the
// same device and closes the hub.

interface Item {
  path: string;
  name: string;
  isDir: boolean;
  link?: boolean;
}

type Dialog =
  | { kind: "move"; item: Item }
  | { kind: "file" | "folder"; folder: string };

interface Status {
  text: string;
  failed?: boolean;
}

const GIT_ROOT_TIMEOUT_MS = 5000;
const join = (dir: string, name: string) => (dir.endsWith("/") ? dir + name : `${dir}/${name}`);
const failure = (error: unknown, fallback: string) => (error instanceof Error && error.message ? error.message : fallback);
const statusOf = (error: unknown): number | undefined => {
  const status = error && typeof error === "object" && "status" in error ? error.status : undefined;
  return typeof status === "number" ? status : undefined;
};
// Command on macOS, Ctrl elsewhere.
const isMod = (event: KeyboardEvent) => (IS_MAC ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey);
const KEYS = IS_MAC
  ? { open: "⌘↩", copy: "⇧⌘C", remove: "⌘⌫" }
  : { open: "Ctrl Enter", copy: "Ctrl Shift C", remove: "Del" };

/** A single file or folder name: no separators, control characters, "." or "..". */
function validEntryName(name: string): boolean {
  return !!name.trim() && name !== "." && name !== ".." && name.length <= 255 && !/[/\\\u0000-\u001f\u007f]/.test(name);
}

/** A destination path the move route accepts: absolute or ~-relative, with no empty, "." or ".." parts. */
function validDestination(path: string): boolean {
  if (!(path.startsWith("/") || path.startsWith("~/")) || /[\u0000-\u001f\u007f]/.test(path)) return false;
  return path.split("/").slice(1).every((part) => part && part !== "." && part !== "..");
}

/** The breadcrumb for `root`: "~" and the folders under home, else "/" and every folder. */
function crumbsOf(root: string, home: string): { label: string; path: string }[] {
  const inHome = root === home || root.startsWith(`${home}/`);
  const base = inHome ? { label: "~", path: home } : { label: "/", path: "/" };
  const rest = (inHome ? root.slice(home.length) : root).split("/").filter(Boolean);
  return [base, ...rest.map((label, index) => ({ label, path: join(base.path, rest.slice(0, index + 1).join("/")) }))];
}

function typeLabel(stat: FsStat): string {
  if (stat.type === "dir") return "Folder";
  if (stat.type === "link") return "Link";
  if (stat.type === "other") return "Special file";
  const dot = stat.name.lastIndexOf(".");
  return dot > 0 ? `${stat.name.slice(dot + 1).toUpperCase()} file` : "File";
}

const modifiedLabel = (ms: number) => new Date(ms).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });

export function FilesTab({ device }: { device: Device }): JSX.Element {
  // Everything (home, folder, selection) belongs to one device: another device starts fresh.
  return <FileManager key={device.id} device={device} />;
}

function FileManager({ device }: { device: Device }) {
  const host = deviceHost(device);
  const [home, setHome] = useState<string | null>(null);
  const [homeError, setHomeError] = useState("");
  const [projects, setProjects] = useState<string | null>(null);
  const [root, setRoot] = useState<string | null>(null);
  const [selected, setSelected] = useState<Item | null>(null);
  const [details, setDetails] = useState<{ path: string; stat?: FsStat; items?: number; error?: string } | null>(null);
  const [control, setControl] = useState<{ revision: number; path?: string; expanded?: boolean }>({ revision: 0 });
  const [goTo, setGoTo] = useState("");
  const [note, setNote] = useState("");
  const [status, setStatus] = useState<Status | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [loadNonce, setLoadNonce] = useState(0);
  const selectedRef = useRef<Item | null>(null);
  // Only the folder asked for last is shown, however late an earlier answer comes.
  const browsing = useRef(0);
  selectedRef.current = selected;

  // Picking the item already picked (a second click, a double click) keeps its details.
  const pick = useCallback((item: Item) => setSelected((current) => (current?.path === item.path && current.isDir === item.isDir ? current : item)), []);

  // The device's home folder, then its Projects folder when it has one.
  useEffect(() => {
    let alive = true;
    setHomeError("");
    listDir("~", host)
      .then((result) => {
        if (!alive) return;
        setHome(result.path);
        setRoot(result.path);
        setSelected({ path: result.path, name: fileBaseName(result.path) || result.path, isDir: true });
        return listDir(join(result.path, "Projects"), host).then(
          (found) => { if (alive) setProjects(found.path); },
          () => { if (alive) setProjects(null); },
        );
      })
      .catch((error: unknown) => { if (alive) setHomeError(failure(error, "The home folder could not be read.")); });
    return () => { alive = false; };
  }, [host, loadNonce]);

  // Size, type and date of the picked item, and how many items a folder holds.
  useEffect(() => {
    if (!selected) return;
    const controller = new AbortController();
    setDetails({ path: selected.path });
    Promise.all([
      fetchFileStat(selected.path, host, controller.signal),
      selected.isDir ? listDir(selected.path, host, controller.signal).then((result) => result.entries.length, () => undefined) : Promise.resolve(undefined),
    ])
      .then(([stat, items]) => { if (!controller.signal.aborted) setDetails({ path: selected.path, stat, items }); })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        setDetails({ path: selected.path, error: statusOf(error) === 404 ? "This item is gone. Refresh the tree." : failure(error, "Details are unavailable.") });
      });
    return () => controller.abort();
  }, [selected, host, control.revision]);

  // Status lines fade after a while; failures stay until the next action.
  useEffect(() => {
    if (!status || status.failed) return;
    const timer = window.setTimeout(() => setStatus(null), 4000);
    return () => window.clearTimeout(timer);
  }, [status]);

  const refresh = (path?: string) => setControl((current) => ({ revision: current.revision + 1, ...(path ? { path, expanded: true } : {}) }));

  const outsideNote = host
    ? "Only folders inside your home folder can be opened on this device."
    : "Folders outside your home folder open here only after you open them with PzzaCode.";

  // Shows `target` (absolute or ~-relative) as the tree's root.
  const browse = async (target: string): Promise<void> => {
    const requested = target.trim();
    if (!home || !requested || (busy && busy !== "browse")) return;
    if (!(requested.startsWith("/") || requested === "~" || requested.startsWith("~/"))) {
      setNote("Enter an absolute path or one that starts with ~.");
      return;
    }
    const request = ++browsing.current;
    setBusy("browse");
    try {
      const result = await listDir(requested, host);
      if (request !== browsing.current) return;
      // This Mac lists home in place of a folder outside it rather than refusing.
      const expanded = requested === "~" ? home : requested.startsWith("~/") ? home + requested.slice(1) : requested;
      const wanted = expanded.replace(/\/+$/, "") || "/";
      if (!host && result.path === home && wanted !== home) {
        setNote(outsideNote);
        return;
      }
      setNote("");
      setRoot(result.path);
      setSelected({ path: result.path, name: fileBaseName(result.path) || result.path, isDir: true });
      setGoTo("");
    } catch (error) {
      if (request !== browsing.current) return;
      const code = statusOf(error);
      setNote(code === 403 ? outsideNote : code === 404 ? `${requested} does not exist on ${device.name}.` : failure(error, `${requested} could not be opened.`));
    } finally {
      if (request === browsing.current) setBusy(null);
    }
  };

  const openItem = async (item: Item): Promise<void> => {
    if (busy) return;
    setBusy("open");
    try {
      const state = useStore.getState();
      if (item.isDir) state.openFolderTile(item.path, targetWorkspace(), host);
      else {
        // The editor starts at the file's Git repository when it has one, as files opened from Finder do.
        const folder = fileFolder(item.path);
        const repository = await fetchGitChanges(host, folder, AbortSignal.timeout(GIT_ROOT_TIMEOUT_MS)).then((changes) => changes.root, () => null);
        useStore.getState().openFileTile(item.path, editorRoot(folder, repository), targetWorkspace(), host);
      }
      useDeviceHub.getState().closeHub();
    } catch (error) {
      setStatus({ text: failure(error, `${item.name} could not be opened.`), failed: true });
    } finally {
      setBusy(null);
    }
  };

  const remove = async (item: Item): Promise<void> => {
    if (!home || busy) return;
    const accepted = await confirmAction({
      title: item.link ? "Delete link?" : item.isDir ? "Delete folder?" : "Delete file?",
      message: item.link ? "Delete this link? The folder it leads to stays." : item.isDir ? "Delete this folder and everything in it?" : "Delete this file?",
      rows: [
        { label: "Name", value: item.name },
        { label: "Folder", value: fileFolder(item.path) },
        { label: "Device", value: device.name },
      ],
      note: item.link ? "This cannot be undone." : "This cannot be undone. Unsaved edits to it are lost.",
      confirmLabel: "Delete",
      danger: true,
    });
    if (!accepted) return;
    setBusy("delete");
    let release: (() => void) | undefined;
    try {
      release = beginFileMutation({ host, path: item.path }, { allowDirty: false });
      await deleteFile(home, item.path, host);
      notifyFileMutation({ host, path: item.path });
      const parent = fileFolder(item.path);
      // A deleted root (or the folder holding it) leaves the tree on its parent.
      if (root && remapFilePath(root, item.path) === undefined) setRoot(parent);
      setSelected({ path: parent, name: fileBaseName(parent) || parent, isDir: true });
      setStatus({ text: `Deleted ${item.name}.` });
    } catch (error) {
      setStatus({ text: failure(error, `${item.name} could not be deleted.`), failed: true });
      refresh();
    } finally {
      release?.();
      setBusy(null);
    }
  };

  const copyPath = (path: string) => {
    void navigator.clipboard.writeText(path).then(
      () => setStatus({ text: "Path copied." }),
      () => setStatus({ text: "The path could not be copied.", failed: true }),
    );
  };

  // The folder new items go into: the picked folder, or the one holding the picked file.
  const targetFolder = selected ? (selected.isDir ? selected.path : fileFolder(selected.path)) : root;
  const isHome = (item: Item | null) => !!item && item.path === home;
  // Links are removed but never moved (the file routes refuse that).
  const isLink = (item: Item) => item.link === true || (details?.path === item.path && details.stat?.type === "link");

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const target = event.target instanceof Element ? event.target : null;
    // Typing in a field, a dialog or a menu (portals bubble here too) keeps its keys.
    if (event.defaultPrevented || target?.closest("input, textarea, select, [role='dialog'], [role='alertdialog'], [role='menu']")) return;
    const item = selectedRef.current;
    if (event.key === "F5") {
      event.preventDefault();
      refresh();
    } else if (item && isMod(event) && event.key === "Enter") {
      event.preventDefault();
      void openItem(item);
    } else if (item && event.key === "F2" && !isHome(item) && !isLink(item)) {
      event.preventDefault();
      setDialog({ kind: "move", item });
    } else if (item && !isHome(item) && (event.key === "Delete" || (isMod(event) && event.key === "Backspace"))) {
      event.preventDefault();
      void remove(item);
    } else if (item && isMod(event) && event.shiftKey && event.key.toLowerCase() === "c") {
      event.preventDefault();
      copyPath(item.path);
    }
  };

  // Up and Down walk the tree's rows; Home and End jump to its ends.
  const onTreeKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    const rows = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>(".ft-row:not(:disabled)"));
    if (!rows.length) return;
    event.preventDefault();
    const index = rows.indexOf(document.activeElement as HTMLButtonElement);
    const next = event.key === "Home" ? 0 : event.key === "End" ? rows.length - 1
      : index < 0 ? 0 : Math.max(0, Math.min(rows.length - 1, index + (event.key === "ArrowDown" ? 1 : -1)));
    rows[next].focus();
  };

  if (homeError) {
    return <div className="dh-page"><HubMessage icon={Info} tone="danger" title={`Files on ${device.name} are unavailable`} detail={homeError}>
      <button type="button" className="btn btn-sm" onClick={() => setLoadNonce((value) => value + 1)}><RefreshCw size={13} aria-hidden="true" />Try again</button>
    </HubMessage></div>;
  }
  if (!home || !root) return <div className="dh-page"><HubLoading label={`Reading ${device.name}…`} /></div>;

  const crumbs = crumbsOf(root, home);
  const stat = details?.path === selected?.path ? details?.stat : undefined;
  return <div className="fm" onKeyDown={onKeyDown}>
    <div className="fm-bar">
      <div className="fm-roots" role="group" aria-label="Quick folders">
        <button type="button" aria-pressed={root === home} onClick={() => void browse(home)}><Home size={13} aria-hidden="true" />Home</button>
        {projects ? <button type="button" aria-pressed={root === projects} onClick={() => void browse(projects)}><Folder size={13} aria-hidden="true" />Projects</button> : null}
      </div>
      <form className="fm-go" onSubmit={(event: FormEvent) => { event.preventDefault(); void browse(goTo); }}>
        <input
          className="field-input"
          value={goTo}
          onChange={(event) => setGoTo(event.target.value)}
          placeholder="Go to a folder, like ~/code"
          aria-label="Folder path"
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
        />
        <AsyncButton className="btn btn-sm" type="submit" loading={busy === "browse"} disabled={!goTo.trim()} icon={ChevronRight}>Go</AsyncButton>
      </form>
      <button type="button" className="btn btn-sm fm-icon-btn" title="Refresh (F5)" aria-label="Refresh" onClick={() => refresh()}><RefreshCw size={13} aria-hidden="true" /></button>
    </div>
    <nav className="fm-crumbs" aria-label="Folder path">
      {crumbs.map((crumb, index) => <span key={crumb.path} className="fm-crumb">
        {index ? <ChevronRight size={12} className="fm-crumb-sep" aria-hidden="true" /> : null}
        <button type="button" aria-current={index === crumbs.length - 1 ? "location" : undefined} title={crumb.path} onClick={() => void browse(crumb.path)}>{crumb.label}</button>
      </span>)}
    </nav>
    {note ? <p className="fm-note" role="status"><Info size={13} aria-hidden="true" />{note}</p> : null}
    <div className="fm-panes">
      <div className="fm-tree" onKeyDown={onTreeKeyDown}
        onDoubleClick={(event) => {
          // A double click opens a file; on a folder it only opens and closes it in the tree.
          const item = selectedRef.current;
          if (item && !item.isDir && event.target instanceof Element && event.target.closest(".ft-row:not(.ft-root)")) void openItem(item);
        }}>
        <FolderTree
          showAll
          root={root}
          host={host}
          activePath={selected?.path}
          control={control}
          onOpenFile={(path) => pick({ path, name: fileBaseName(path), isDir: false })}
          onSelectDir={(path, name, link) => pick({ path, name, isDir: true, link })}
          onPickRoot={() => pick({ path: root, name: fileBaseName(root) || root, isDir: true })}
        />
      </div>
      <aside className="fm-details" aria-label="Details">
        {selected ? <>
          <div className="fm-title">
            {selected.isDir ? <FolderOpen size={18} className="fm-title-icon" aria-hidden="true" /> : <FileText size={18} className="fm-title-icon" aria-hidden="true" />}
            <div>
              <strong>{selected.name}</strong>
              <span className="fm-path" title={selected.path}>{selected.path}</span>
            </div>
          </div>
          <dl className="fm-rows">
            <div className="fm-row"><dt>Type</dt><dd>{selected.link ? "Link to a folder" : stat ? typeLabel(stat) : selected.isDir ? "Folder" : "File"}</dd></div>
            {selected.isDir
              ? <div className="fm-row"><dt>Items</dt><dd>{details?.items ?? "-"}</dd></div>
              : <div className="fm-row"><dt>Size</dt><dd>{stat ? formatBytes(stat.size) : "-"}</dd></div>}
            <div className="fm-row"><dt>Modified</dt><dd>{stat ? modifiedLabel(stat.modified) : "-"}</dd></div>
            <div className="fm-row"><dt>Device</dt><dd>{device.name}</dd></div>
          </dl>
          {details?.error ? <p className="fm-status" role="alert">{details.error}</p> : null}
          <div className="fm-actions">
            {selected.isDir
              ? <>
                <AsyncButton className="btn btn-sm btn-accent" loading={busy === "open"} disabled={!!busy && busy !== "open"} icon={LayoutGrid} title={`Open this folder in a tile (${KEYS.open})`} onClick={() => void openItem(selected)}>Open as tile</AsyncButton>
                {selected.path !== root ? <button type="button" className="btn btn-sm" title="Show this folder as the tree's top" onClick={() => void browse(selected.path)}><FolderOpen size={13} aria-hidden="true" />Browse</button> : null}
              </>
              : <AsyncButton className="btn btn-sm btn-accent" loading={busy === "open"} disabled={!!busy && busy !== "open"} icon={ExternalLink} title={`Open in a tile (${KEYS.open} or double-click)`} onClick={() => void openItem(selected)}>Open</AsyncButton>}
            <button type="button" className="btn btn-sm" disabled={!!busy || isHome(selected) || isLink(selected)} title={isLink(selected) ? "Links cannot be renamed or moved" : "Rename or move (F2)"} onClick={() => setDialog({ kind: "move", item: selected })}><Pencil size={13} aria-hidden="true" />Rename or move</button>
            <button type="button" className="btn btn-sm" title={`Copy path (${KEYS.copy})`} onClick={() => copyPath(selected.path)}><Copy size={13} aria-hidden="true" />Copy path</button>
          </div>
          <div className="fm-actions">
            <button type="button" className="btn btn-sm" disabled={!!busy || !targetFolder} title={`New file in ${targetFolder ?? ""}`} onClick={() => targetFolder && setDialog({ kind: "file", folder: targetFolder })}><FilePlus size={13} aria-hidden="true" />New file</button>
            <button type="button" className="btn btn-sm" disabled={!!busy || !targetFolder} title={`New folder in ${targetFolder ?? ""}`} onClick={() => targetFolder && setDialog({ kind: "folder", folder: targetFolder })}><FolderPlus size={13} aria-hidden="true" />New folder</button>
            <AsyncButton className="btn btn-sm btn-danger" loading={busy === "delete"} disabled={(!!busy && busy !== "delete") || isHome(selected)} icon={Trash2} title={`Delete (${KEYS.remove})`} onClick={() => void remove(selected)}>Delete</AsyncButton>
          </div>
        </> : <p className="fm-status">Pick a file or folder.</p>}
        {status ? <p className="fm-status" role={status.failed ? "alert" : "status"}>{status.text}</p> : null}
      </aside>
    </div>
    {dialog ? <NameDialog
      key={dialog.kind === "move" ? `move:${dialog.item.path}` : `${dialog.kind}:${dialog.folder}`}
      dialog={dialog}
      host={host}
      home={home}
      onClose={() => setDialog(null)}
      onDone={(result) => {
        setDialog(null);
        if (dialog.kind === "move") {
          // A moved root (or the folder holding it) takes the tree along.
          const moved = remapFilePath(root, dialog.item.path, result);
          if (moved && moved !== root) setRoot(moved);
          setSelected({ path: result, name: fileBaseName(result), isDir: dialog.item.isDir });
          setStatus({ text: `Moved to ${result}.` });
        } else {
          setSelected({ path: result, name: fileBaseName(result), isDir: dialog.kind === "folder" });
          setStatus({ text: `Created ${fileBaseName(result)}.` });
        }
        refresh(fileFolder(result));
      }}
    /> : null}
  </div>;
}

// Rename or move one item (its full new path), or name a new file or folder.
function NameDialog({ dialog, host, home, onClose, onDone }: {
  dialog: Dialog; host: string; home: string; onClose: () => void; onDone: (path: string) => void;
}) {
  const moving = dialog.kind === "move";
  const [value, setValue] = useState(moving ? dialog.item.path : "");
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  // Renaming is the usual case: the name is selected, ready to type over.
  useEffect(() => {
    if (!moving) return;
    const field = input.current;
    const start = dialog.item.path.lastIndexOf("/") + 1;
    const dot = dialog.item.isDir ? -1 : dialog.item.name.lastIndexOf(".");
    field?.setSelectionRange(start, dot > 0 ? start + dot : dialog.item.path.length);
  }, [moving, dialog]);

  const submit = async () => {
    if (pending) return;
    const text = value.trim();
    setError("");
    let release: (() => void) | undefined;
    try {
      if (dialog.kind === "move") {
        const destination = (text.startsWith("~/") ? home + text.slice(1) : text).replace(/\/+$/, "");
        if (!validDestination(destination)) { setError("Enter a full path, like ~/code/new-name."); return; }
        if (destination === dialog.item.path) { onClose(); return; }
        setPending(true);
        release = beginFileMutation({ host, path: dialog.item.path });
        const result = await moveFile(home, dialog.item.path, destination, host);
        notifyFileMutation({ host, path: dialog.item.path, destination: result.path });
        onDone(result.path);
      } else {
        if (!validEntryName(value)) { setError("Enter a single name without slashes."); return; }
        setPending(true);
        const result = await createFsEntry(home, join(dialog.folder, value), dialog.kind, host);
        onDone(result.path);
      }
    } catch (cause) {
      setError(statusOf(cause) === 409 && dialog.kind !== "move" ? "Something with that name is already there." : failure(cause, "The file operation failed."));
    } finally {
      release?.();
      setPending(false);
    }
  };

  const title = moving ? `Rename or move ${dialog.item.isDir ? "folder" : "file"}` : dialog.kind === "folder" ? "New folder" : "New file";
  return <Modal open onClose={onClose} title={title} size="sm" pending={pending} initialFocusRef={input}>
    <form className="fm-dialog" onSubmit={(event) => { event.preventDefault(); void submit(); }}>
      <label className="fm-field">
        <span>{moving ? "New path" : "Name"}</span>
        <input ref={input} className="field-input" value={value} disabled={pending} spellCheck={false} autoCapitalize="off" autoCorrect="off"
          onChange={(event) => setValue(event.target.value)} placeholder={moving ? "" : dialog.kind === "folder" ? "new-folder" : "notes.md"} />
      </label>
      <p className="fm-dialog-hint">{moving ? "Change the name to rename it, or the folders to move it. Nothing is replaced." : `In ${dialog.folder}`}</p>
      {error ? <p className="fm-dialog-error" role="alert">{error}</p> : null}
      <div className="modal-actions">
        <button className="btn" type="button" disabled={pending} onClick={onClose}>Cancel</button>
        <AsyncButton className="btn btn-accent" type="submit" loading={pending} icon={moving ? Pencil : dialog.kind === "folder" ? FolderPlus : FilePlus}>{moving ? "Save" : "Create"}</AsyncButton>
      </div>
    </form>
  </Modal>;
}
