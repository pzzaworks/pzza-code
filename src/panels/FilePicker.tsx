import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  ArrowUp,
  ChevronRight,
  Clock,
  Eye,
  EyeOff,
  File,
  FileCode2,
  FileImage,
  FileKey,
  FileText,
  Folder,
  FolderOpen,
  House,
  Loader2,
  Pencil,
  Search,
  Star,
  X,
} from "lucide-react";
import { Modal } from "../ui/Modal";
import { Select } from "../ui/Select";
import { listDir, type DirEntry } from "../serverApi";
import { useStore } from "../state/store";
import { deviceForHost } from "../devices";
import { folderLabel, readFavoriteFolders, readRecentFolders, toggleFavoriteFolder } from "../folderShortcuts";
import { useScrollEdges } from "../ui/useScrollEdges";

const join = (dir: string, name: string) => (dir.endsWith("/") ? dir + name : `${dir}/${name}`);

export interface PickerHost {
  label: string;
  host: string; // "" = this Mac, else ssh target
  sub?: string;
}

const HIDDEN_KEY = "pzza.picker.hidden";
function loadHidden(): boolean {
  try {
    return localStorage.getItem(HIDDEN_KEY) === "1";
  } catch {
    return false;
  }
}

// Icon by file type, so a key or an image reads at a glance.
function fileIcon(name: string) {
  const n = name.toLowerCase();
  if (/\.(pub|pem|key)$/.test(n) || /^id_(rsa|ed25519|ecdsa|dsa)/.test(n)) return FileKey;
  if (/\.(png|jpe?g|gif|webp|svg|avif|bmp|ico)$/.test(n)) return FileImage;
  if (/\.(md|txt|log|env|toml|ya?ml|json|ini|cfg|conf)$/.test(n) || n.startsWith(".env")) return FileText;
  if (/\.(ts|tsx|js|jsx|mjs|cjs|rs|py|go|rb|java|kt|swift|c|cc|cpp|h|hpp|cs|sh|zsh|bash|css|scss|html|vue|svelte|sql)$/.test(n))
    return FileCode2;
  return File;
}

// Breadcrumb segments for a path; the home prefix collapses to "~".
function crumbs(dir: string, home: string): { label: string; path: string }[] {
  const out: { label: string; path: string }[] = [];
  let rest = dir;
  if (home && (dir === home || dir.startsWith(home + "/"))) {
    out.push({ label: "~", path: home });
    rest = dir.slice(home.length);
  } else {
    out.push({ label: "/", path: "/" });
  }
  let acc = out[0].path;
  for (const seg of rest.split("/").filter(Boolean)) {
    acc = join(acc, seg);
    out.push({ label: seg, path: acc });
  }
  return out;
}

// Browse a device's home tree. In "file" mode picking a file returns its path;
// in "folder" mode you navigate into a folder and "Use this folder" returns it.
// Breadcrumbs jump up the tree, the pencil (or typing a path) jumps anywhere,
// and the arrow keys / Enter / Backspace drive it from the keyboard. With
// `hosts` a device switcher lets you browse another device's files. Folder mode
// also offers the device's starred and recent session folders as one row of chips.
export function FilePicker({
  open,
  onClose,
  onPick,
  mode = "file",
  start,
  host = "",
  hosts,
  title,
}: {
  open: boolean;
  onClose: () => void;
  onPick: (path: string, host: string) => void;
  mode?: "file" | "folder";
  start?: string; // initial directory (falls back to the device's home)
  host?: string; // ssh target when browsing another device's files
  hosts?: PickerHost[]; // offer a device switcher
  title?: string;
}) {
  const [curHost, setCurHost] = useState(host);
  const [home, setHome] = useState("");
  const [dir, setDir] = useState<string | null>(null);
  const [parent, setParent] = useState("");
  const [entries, setEntries] = useState<DirEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [typed, setTyped] = useState("");
  const [filter, setFilter] = useState("");
  const [showHidden, setShowHidden] = useState(loadHidden);
  const [cursor, setCursor] = useState(-1);
  const listRef = useRef<HTMLDivElement>(null);
  const filterRef = useRef<HTMLInputElement>(null);
  const editRef = useRef<HTMLInputElement>(null);

  const request = useRef<{ generation: number; controller?: AbortController; path?: string; host: string }>({ generation: 0, host });
  const selection = useRef<{ path: string; host: string; generation: number } | null>(null);
  const nav = useCallback((path: string | undefined, h: string) => {
    request.current.controller?.abort();
    const controller = new AbortController();
    const generation = request.current.generation + 1;
    request.current = { generation, controller, path, host: h };
    selection.current = null;
    setDir(null);
    setParent("");
    setEntries([]);
    setFilter("");
    setCursor(-1);
    setLoading(true);
    setError(null);
    setEditing(false);
    const current = () => !controller.signal.aborted && request.current.generation === generation;
    void listDir(path, h, controller.signal).then(result => {
      if (!current()) return;
      selection.current = { path: result.path, host: h, generation };
      setDir(result.path);
      if (!path) setHome(result.path);
      setParent(result.parent);
      setEntries(result.entries);
      listRef.current?.scrollTo({ top: 0 });
    }).catch((reason: unknown) => {
      if (current()) setError(reason instanceof Error ? reason.message : "Could not list this folder.");
    }).finally(() => { if (current()) setLoading(false); });
  }, []);

  useLayoutEffect(() => {
    setCurHost(host);
    setHome("");
    if (open) {
      nav(start, host);
      filterRef.current?.focus();
    } else {
      setDir(null);
      setFilter("");
      setEditing(false);
    }
    return () => { request.current.controller?.abort(); selection.current = null; };
  }, [open, host, start, nav]);

  useEffect(() => {
    if (!editing) return;
    editRef.current?.focus({ preventScroll: true });
    editRef.current?.select();
  }, [editing]);

  // A folder that was clicked is gone from the list once it opens, and the path
  // field once it is left: the keys go back to the filter instead of nowhere.
  useEffect(() => {
    if (!open || editing) return;
    const at = document.activeElement;
    if (!at || at === document.body || at.matches("[role=dialog]")) filterRef.current?.focus({ preventScroll: true });
  }, [open, editing, loading, dir]);

  const switchHost = (h: string) => {
    setCurHost(h);
    setHome("");
    nav(undefined, h);
  };
  const canPick = !!(open && !loading && !error && dir && selection.current?.host === curHost && selection.current.generation === request.current.generation);

  // Favorites and recents are stored per device id; the browsed host names the device.
  const devices = useStore((s) => s.activeDevices);
  const deviceId = mode === "folder" ? (deviceForHost(devices, curHost)?.id ?? "") : "";
  const [favorites, setFavorites] = useState<Record<string, string[]>>({});
  const [recents, setRecents] = useState<Record<string, string[]>>({});
  useEffect(() => {
    if (!open || mode !== "folder") return;
    setFavorites(readFavoriteFolders());
    setRecents(readRecentFolders());
  }, [open, mode]);
  const favoriteList = deviceId ? (favorites[deviceId] ?? []) : [];
  const recentList = deviceId ? (recents[deviceId] ?? []).filter((p) => !favoriteList.includes(p)) : [];
  const starred = !!dir && favoriteList.includes(dir);
  const quickRef = useRef<HTMLDivElement>(null);
  useScrollEdges(quickRef, open && (favoriteList.length > 0 || recentList.length > 0));
  const toggleFavorite = (path: string) => {
    if (!deviceId) return;
    const next = toggleFavoriteFolder(deviceId, path);
    setFavorites((all) => ({ ...all, [deviceId]: next }));
  };

  const toggleHidden = () => {
    setShowHidden((v) => {
      try {
        localStorage.setItem(HIDDEN_KEY, v ? "0" : "1");
      } catch {
        /* ignore */
      }
      return !v;
    });
  };

  const shown = useMemo(() => {
    const q = filter.trim().toLowerCase();
    return entries
      .filter((e) => mode === "file" || e.dir)
      .filter((e) => showHidden || !e.name.startsWith("."))
      .filter((e) => !q || e.name.toLowerCase().includes(q));
  }, [entries, mode, showHidden, filter]);

  const hiddenCount = entries.filter((e) => (mode === "file" || e.dir) && e.name.startsWith(".")).length;

  const pick = (p: string) => {
    const selected = selection.current;
    if (!canPick || !selected || selected.generation !== request.current.generation || selected.host !== curHost || request.current.controller?.signal.aborted) return;
    onPick(p, selected.host);
    onClose();
  };
  const openEntry = (e: DirEntry) => {
    if (!canPick || !dir) return;
    const p = join(dir, e.name);
    if (e.dir) nav(p, curHost);
    else pick(p);
  };
  const goUp = () => {
    if (dir && parent && parent !== dir) nav(parent, curHost);
  };

  // Keyboard: arrows move the cursor, Enter opens/picks, Backspace goes up
  // when the filter is empty, Escape is handled by the modal.
  const onKey = (e: React.KeyboardEvent) => {
    if (!canPick || (e.target !== filterRef.current && !(e.target instanceof Element && e.target.closest(".fp-list")))) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setCursor((c) => Math.min(shown.length - 1, c + 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setCursor((c) => Math.max(-1, c - 1));
    } else if (e.key === "Enter") {
      e.preventDefault();
      if (cursor >= 0 && shown[cursor]) openEntry(shown[cursor]);
      else if (shown.length === 1) openEntry(shown[0]);
      else if (mode === "folder" && dir) pick(dir);
    } else if (e.key === "Backspace" && !filter) {
      e.preventDefault();
      goUp();
    }
  };

  useEffect(() => {
    if (cursor < 0) return;
    const el = listRef.current?.children[cursor] as HTMLElement | undefined;
    el?.scrollIntoView({ block: "nearest" });
  }, [cursor]);

  const trail = dir ? crumbs(dir, home) : [];
  const crumbRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = crumbRef.current;
    if (el) el.scrollLeft = el.scrollWidth;
  }, [dir, home]);
  const shortDir = dir && home && (dir === home || dir.startsWith(home + "/")) ? "~" + dir.slice(home.length) : dir;

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={title ?? (mode === "folder" ? "Choose a folder" : "Choose a file")}
      icon={mode === "folder" ? FolderOpen : File}
      size="md"
    >
      <div className="fp" onKeyDown={onKey}>
        {hosts && hosts.length > 1 ? (
          <div className="fp-bar">
            <div className="fp-host">
              <Select
                value={curHost}
                onChange={switchHost}
                options={hosts.map((h) => ({ value: h.host, label: h.label, sub: h.sub ?? (h.host || "local") }))}
              />
            </div>
          </div>
        ) : null}

        <div className="fp-crumbs">
          {/* Address bar: up, the clickable path, and typing a path. */}
          <div className="fp-path">
            <button type="button" className="fp-tool" onClick={goUp} disabled={!dir || !parent || parent === dir} title="Up one level (Backspace)">
              <ArrowUp size={16} />
            </button>
            {editing ? (
              <input
                ref={editRef}
                className="fp-crumb-edit"
                aria-label="Folder path"
                data-own-escape=""
                value={typed}
                spellCheck={false}
                onChange={(e) => setTyped(e.target.value)}
                onBlur={() => setEditing(false)}
                onKeyDown={(e) => {
                  e.stopPropagation();
                  if (e.key === "Enter") nav(typed.trim() || undefined, curHost);
                  if (e.key === "Escape") setEditing(false);
                }}
              />
            ) : (
              <div ref={crumbRef} className="fp-crumb-list" onDoubleClick={() => { setTyped(shortDir ?? ""); setEditing(true); }}>
                {/* Home is the first step under the home folder; elsewhere it leads the trail. */}
                {dir && trail[0]?.label !== "~" ? (
                  <button type="button" className="fp-crumb" onClick={() => nav(undefined, curHost)} title="Device home" aria-label="Device home"><House size={15} /></button>
                ) : null}
                {trail.map((c, i) => (
                  <span key={c.path} className="fp-crumb-wrap">
                    {i > 0 ? <ChevronRight size={12} className="fp-crumb-sep" /> : null}
                    <button
                      type="button"
                      className={`fp-crumb ${i === trail.length - 1 ? "fp-crumb-cur" : ""}`}
                      onClick={() => (i < trail.length - 1 ? nav(c.path, curHost) : undefined)}
                      title={c.path}
                    >
                      {c.label === "~" ? <House size={15} aria-label="Home" /> : c.label}
                    </button>
                  </span>
                ))}
                {!dir ? <span className="muted small">…</span> : null}
              </div>
            )}
            <button
              type="button"
              className="fp-tool"
              onClick={() => {
                setTyped(shortDir ?? "");
                setEditing(true);
              }}
              title="Type a path"
            >
              <Pencil size={15} />
            </button>
            {deviceId ? (
              <button
                type="button"
                className={`fp-tool fp-star ${starred ? "on" : ""}`}
                onClick={() => dir && toggleFavorite(dir)}
                disabled={!canPick}
                aria-pressed={starred}
                aria-label={starred ? "Remove this folder from favorites" : "Add this folder to favorites"}
                title={starred ? "Remove from favorites" : "Add to favorites"}
              >
                <Star size={15} fill={starred ? "currentColor" : "none"} />
              </button>
            ) : null}
          </div>
          {/* The filter sits in the same row as the path: where you are, and
              what you are looking for in it. */}
          <div className="fp-search">
            <Search size={15} className="muted-icon" />
            <input
              ref={filterRef}
              value={filter}
              placeholder="Filter…"
              spellCheck={false}
              onChange={(e) => {
                setFilter(e.target.value);
                setCursor(-1);
              }}
            />
            {/* Dotfiles toggle inside the field: it filters the same list. */}
            <button
              type="button"
              className={`fp-tool fp-search-tool ${showHidden ? "on" : ""}`}
              onClick={toggleHidden}
              aria-pressed={showHidden}
              title={showHidden ? "Hide dotfiles" : `Show dotfiles${hiddenCount ? ` (${hiddenCount})` : ""}`}
            >
              {showHidden ? <Eye size={16} /> : <EyeOff size={16} />}
            </button>
          </div>
        </div>

        {/* Favorites, then recent session folders: one quiet row that scrolls sideways. */}
        {favoriteList.length || recentList.length ? (
          <div className="fp-quick" role="group" aria-label="Favorite and recent folders" ref={quickRef}>
            {favoriteList.map((path) => {
              const label = folderLabel(path);
              return (
                <span key={`fav:${path}`} className={`fp-chip fp-chip-fav ${path === dir ? "on" : ""}`}>
                  <button
                    type="button"
                    className="fp-chip-go"
                    onClick={() => nav(path, curHost)}
                    title={path}
                    aria-label={`${label}, favorite`}
                    aria-current={path === dir ? "location" : undefined}
                  >
                    <Star size={11} fill="currentColor" aria-hidden="true" />
                    <span className="fp-chip-label">{label}</span>
                  </button>
                  <button
                    type="button"
                    className="fp-chip-x"
                    onClick={() => toggleFavorite(path)}
                    title="Remove from favorites"
                    aria-label={`Remove ${label} from favorites`}
                  >
                    <X size={10} aria-hidden="true" />
                  </button>
                </span>
              );
            })}
            {recentList.map((path) => {
              const label = folderLabel(path);
              return (
                <span key={`recent:${path}`} className={`fp-chip ${path === dir ? "on" : ""}`}>
                  <button
                    type="button"
                    className="fp-chip-go"
                    onClick={() => nav(path, curHost)}
                    title={path}
                    aria-label={`${label}, recent`}
                    aria-current={path === dir ? "location" : undefined}
                  >
                    <Clock size={11} aria-hidden="true" />
                    <span className="fp-chip-label">{label}</span>
                  </button>
                </span>
              );
            })}
          </div>
        ) : null}

        <div className="fp-list" ref={listRef}>
          {loading ? (
            <div className="fp-status" role="status">
              <Loader2 size={15} className="sw-spin" /> Loading…
            </div>
          ) : error ? (
            <div className="fp-status fp-status-err" role="alert"><span>{error}</span><button type="button" className="btn btn-sm" onClick={() => nav(request.current.path, curHost)}>Retry</button>
              {request.current.path ? <button type="button" className="btn btn-sm" onClick={() => nav(undefined, curHost)}>Go to the home folder</button> : null}
            </div>
          ) : shown.length === 0 ? (
            <div className="fp-status fp-empty muted">
              <FolderOpen size={22} aria-hidden="true" />
              <span>
              {filter
                ? "Nothing matches."
                : mode === "folder"
                  ? hiddenCount && !showHidden
                    ? "Only hidden folders here."
                    : "No subfolders."
                  : hiddenCount && !showHidden
                    ? "Only hidden files here."
                    : "Empty folder."}
              </span>
            </div>
          ) : (
            shown.map((e, i) => {
              const Icon = e.dir ? Folder : fileIcon(e.name);
              return (
                <button
                  key={e.name}
                  type="button"
                  className={`fp-row ${i === cursor ? "fp-row-cur" : ""} ${e.name.startsWith(".") ? "fp-row-hidden" : ""}`}
                  onClick={() => openEntry(e)}
                  // Only a pointer that moves picks a row, not a list that scrolls under it.
                  onMouseMove={() => { if (i !== cursor) setCursor(i); }}
                >
                  <Icon size={15} className={e.dir ? "fp-folder" : "fp-file"} />
                  <span className="fp-name">{e.name}</span>
                  {e.dir ? <ChevronRight size={14} className="fp-arrow" /> : null}
                </button>
              );
            })
          )}
        </div>

        <div className="fp-foot">
          <span className="fp-foot-info">
            {shown.length} {mode === "folder" ? `folder${shown.length === 1 ? "" : "s"}` : `item${shown.length === 1 ? "" : "s"}`}
            <span className="fp-foot-keys">↵ open · ⌫ up</span>
          </span>
          <button className="btn btn-sm" onClick={onClose}>
            Cancel
          </button>
          {mode === "folder" ? (
            <button className="btn btn-sm btn-accent" onClick={() => dir && pick(dir)} disabled={!canPick}>
              <FolderOpen size={13} />
              Use this folder
            </button>
          ) : null}
        </div>
      </div>
    </Modal>
  );
}
