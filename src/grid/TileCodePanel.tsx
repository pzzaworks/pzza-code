import { AsyncButton } from "../ui/AsyncButton";
import { useEditorTheme } from "../theme/editorTheme";
import { useCallback, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore, type MouseEvent as ReactMouseEvent } from "react";
import CodeMirror from "@uiw/react-codemirror";
import { Decoration, EditorView, keymap, type DecorationSet } from "@codemirror/view";
import { StateEffect, StateField } from "@codemirror/state";
import { highlightSelectionMatches, openSearchPanel, searchKeymap } from "@codemirror/search";
import { useEditorLanguage } from "./editorLanguageLoader";
import { Eye, FolderOpen, Loader2, PanelLeft, Pencil, Save, X } from "lucide-react";
import { marked } from "marked";
import DOMPurify from "dompurify";
import { deleteFile, fetchFileStat, fileRawUrl, FileChangedOnDiskError, listDir, moveFile, readFile, writeFile, type GitChangedFile } from "../serverApi";
import { confirmAction } from "../ui/ConfirmDialog";
import { sessionTileById, tileCodeView, useStore } from "../state/store";
import { FolderTree } from "./FileTree";
import { changedFilePath, changesCount, CodeChangesList, CodeDiffView, CodeViewSwitch, diffLineStats, useGitChanges, useGitDiff } from "./CodeChanges";
import { FilePicker } from "../panels/FilePicker";
import { Modal } from "../ui/Modal";
import { beginFileMutation, editorLocked, fileMutationPending, notifyFileMutation, onEditorLocks, onFileMutation, registerEditorDiscard, registerEditorFile, remapFilePath } from "../editorChanges";
import { copyImageToClipboard } from "../imageClipboard";
import { openUrl } from "../forward";
import { CodeLayoutButtons } from "./CodeLayoutButtons";
import { firstToRead } from "./changeOrder";
import { createEditorAppController, registerEditorAppControl } from "../appControlEditor";
import { SplitHandle } from "../ui/SplitHandle";
import { IS_MAC } from "../shortcuts";
import { activityAgent, useSessionActivity } from "../ui/LiveSessionIcon";
import { broadcastLine } from "../terminal/broadcast";
import { EditorToggles, useEditorAssist } from "./editorAssist";
import { useEditorWrap } from "./editorWrap";
import { useEditorLine } from "./editorLine";
import { keepEditorPlace } from "./editorPlace";
import { showNewText, useOpenFileWatch, type DiskState } from "./openFileWatch";
import { normalizeLines, withLineBreaks } from "./lineBreaks";
import { useCodePickers } from "../code/CodePickers";


function baseName(p: string): string {
  return p.replace(/\/$/, "").split("/").pop() || p;
}

// A save refused because the file on disk changed since the buffer was read.
const NOT_SAVED_CHANGED = "Not saved: the file changed on disk after it was opened here. Your edits are still in the editor.";
// A file the device reports as not UTF-8 text: editing it as text would corrupt it.
const NOT_TEXT = "This file is not UTF-8 text, so it cannot be edited here.";

// File tree width bounds; the editor always keeps at least MIN_EDITOR_WIDTH px.
const MIN_TREE_WIDTH = 120;
const MIN_EDITOR_WIDTH = 160;
function clampTreeWidth(width: number, split: HTMLElement | null): number {
  const max = Math.max(MIN_TREE_WIDTH, (split?.clientWidth ?? Infinity) - MIN_EDITOR_WIDTH);
  return Math.round(Math.min(max, Math.max(MIN_TREE_WIDTH, width)));
}

// Width that shows every visible tree row without truncating its name: each
// row's fixed parts (indent, icons, gaps) plus its name's real text width, plus
// the tree's own padding, border and scrollbar. The name is a flex-filling,
// ellipsized box, so its text is measured with a Range rather than its box.
// The caller clamps the result to the split.
function fitTreeWidth(tree: HTMLElement | null): number | null {
  const rows = tree?.querySelectorAll<HTMLElement>(".ft-row");
  if (!tree || !rows?.length) return null;
  const range = document.createRange();
  let content = 0;
  for (const row of rows) {
    const name = row.querySelector<HTMLElement>(".ft-name");
    if (!name) { content = Math.max(content, row.scrollWidth); continue; }
    range.selectNodeContents(name);
    content = Math.max(content, row.offsetWidth - name.clientWidth + range.getBoundingClientRect().width);
  }
  range.detach();
  const chrome = tree.offsetWidth - rows[0].offsetWidth;
  return Math.ceil(content + chrome + 2);
}

// ---- Cmd/Ctrl/Alt+click go-to-definition ----

// Exported for unit tests.
export function wordAtLine(text: string, offset: number): string | null {
  return wordRangeAt(text, offset)?.word ?? null;
}

function wordRangeAt(text: string, offset: number): { word: string; from: number; to: number } | null {
  let start = offset;
  let end = offset;
  while (start > 0 && /[\w$]/.test(text[start - 1] ?? "")) start--;
  while (end < text.length && /[\w$]/.test(text[end] ?? "")) end++;
  return end > start ? { word: text.slice(start, end), from: start, to: end } : null;
}

// Module specifier quoted on an import/export line, with the quoted range so a
// click on the path itself opens the file instead of searching for a symbol.
// Exported for unit tests.
export function lineModuleSpec(text: string): { spec: string; from: number; to: number } | null {
  const match = /(?:import|export)[^'"]*?['"]([^'"]+)['"]/.exec(text);
  const spec = match?.[1];
  if (!match || spec === undefined) return null;
  const start = match.index + match[0].indexOf(spec);
  return { spec, from: start, to: start + spec.length };
}

// Local names an import clause binds: default, namespace and named bindings.
// Exported for unit tests.
export function importClauseNames(text: string): string[] {
  const from = text.indexOf(" from ");
  const clause = (from >= 0 ? text.slice(0, from) : text).replace(/^\s*import\s*/, "");
  const names: string[] = [];
  const namespace = /\*\s*as\s+([\w$]+)/.exec(clause)?.[1];
  if (namespace) names.push(namespace);
  const braced = /\{([^}]*)\}/.exec(clause)?.[1];
  if (braced) {
    for (const part of braced.split(",")) {
      const local = part.trim().split(/\s+as\s+/).pop()?.trim();
      if (local && /^[\w$]+$/.test(local)) names.push(local);
    }
  }
  const head = clause.split("{")[0]?.replace(/\*\s*as\s+[\w$]+/, "").trim().replace(/^type(?:\s+|$)/, "") ?? "";
  for (const part of head.split(",")) {
    const id = part.trim();
    if (id && /^[\w$]+$/.test(id)) names.push(id);
  }
  return [...new Set(names)];
}

const DECL_PATTERNS = [
  /(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s+([\w$]+)/,
  /(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+([\w$]+)/,
  /(?:export\s+)?(?:const|let|var)\s+([\w$]+)\s*[:=]/,
  /(?:export\s+)?(?:interface|type|enum)\s+([\w$]+)\b/,
];

function isModuleEdge(line: string): boolean {
  return /^\s*import(?:\s|\(|["'])/.test(line) || /export\s+[^;]*\sfrom\s*["']/.test(line);
}

// Exported for unit tests.
export function findLocalDecl(lines: string[], name: string, skipLine?: number): number | null {
  let fallback: number | null = null;
  const consider = (lineNo: number): number | "skip" | null => {
    if (lineNo === skipLine) {
      fallback ??= lineNo;
      return "skip";
    }
    return lineNo;
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (isModuleEdge(line)) continue;
    // `export default Name;` re-exports a local binding - the declaration
    // itself is found below, not on this line.
    if (/export\s+default\s+/.test(line) && !/export\s+default\s+(?:async\s+)?(?:function|class|abstract)/.test(line)) continue;
    // Destructured bindings: `const [open, setOpen] = useState(...)`.
    const binding = /(?:export\s+)?(?:const|let|var)\s*([[{][^=]*?[\]}])\s*=/.exec(line)?.[1];
    if (binding && new RegExp(`(^|[^\\w$])${name}([^\\w$]|$)`).test(binding)) {
      const hit = consider(i + 1);
      if (hit !== "skip") return hit;
      continue;
    }
    for (const pattern of DECL_PATTERNS) {
      if (pattern.exec(line)?.[1] === name) {
        const hit = consider(i + 1);
        if (hit !== "skip") return hit;
        break;
      }
    }
  }
  return fallback;
}

// 1-based line of `name`'s definition, following `export { Local as Name }`
// aliases to the local declaration. Prefers another line over `skipLine`.
// Exported for unit tests.
export function findDefinitionLine(lines: string[], name: string, skipLine?: number): number | null {
  for (let i = 0; i < lines.length; i++) {
    const body = /export\s*\{([^}]*)\}/.exec(lines[i] ?? "")?.[1];
    if (!body) continue;
    for (const part of body.split(",")) {
      const [rawLocal, rawAlias] = part.split(/\s+as\s+/).map((s) => s.trim());
      const exported = rawAlias || rawLocal;
      if (exported === name && rawLocal && /^[\w$]+$/.test(rawLocal)) {
        if (rawLocal !== name) {
          const localLine = findLocalDecl(lines, rawLocal, skipLine);
          if (localLine !== null) return localLine;
        }
        return i + 1;
      }
    }
  }
  return findLocalDecl(lines, name, skipLine);
}

// Exported for unit tests.
export function normalizeAbsolute(p: string): string {
  const out: string[] = [];
  for (const part of p.split("/")) {
    if (part === "" || part === ".") {
      if (out.length === 0) out.push("");
      continue;
    }
    if (part === "..") {
      if (out.length > 1) out.pop();
      continue;
    }
    out.push(part);
  }
  return out.join("/") || "/";
}

// Exported for unit tests.
export function resolveRelativeImport(fromFile: string, spec: string): string | null {
  if (!spec.startsWith(".")) return null;
  return normalizeAbsolute(`${fromFile.slice(0, fromFile.lastIndexOf("/"))}/${spec}`);
}

const PROBE_EXTS = ["", ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".css", ".json"];
const PROBE_INDEX = ["/index.ts", "/index.tsx", "/index.js", "/index.jsx"];

// Candidate files for a resolved import base: the path itself, common source
// extensions, then directory indexes. A base that already names a file is
// only tried as-is.
// Exported for unit tests.
export function probeCandidates(base: string): string[] {
  if (/\/[^/]+\.\w+$/.test(base)) return [base];
  const out = PROBE_EXTS.map((ext) => base + ext);
  for (const index of PROBE_INDEX) out.push(base + index);
  return [...new Set(out)];
}

// Underline affordance for modifier+click go-to-definition, Zed-style. A
// single shared field: each editor view carries its own hover range.
const setGotoHover = StateEffect.define<{ from: number; to: number } | null>();
const gotoHoverField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update: (value, tr) => {
    let next = value.map(tr.changes);
    for (const effect of tr.effects) {
      if (effect.is(setGotoHover)) {
        next = effect.value
          ? Decoration.set([Decoration.mark({ class: "cm-goto-link" }).range(effect.value.from, effect.value.to)])
          : Decoration.none;
      }
    }
    return next;
  },
  provide: (field) => EditorView.decorations.from(field),
});

// The inline code editor for a single terminal window: its own folder root, its
// own file tree, and the file open in it. Layout changes resize the mounted
// editor and terminal without discarding the editor's unsaved buffer.
export function TileCodePanel({ tileId }: { tileId: string }) {
  const code = useStore((s) => s.tileCode[tileId]);
  // A tile on another device (terminal, file or folder tile) edits that
  // device's files over ssh; one without a host edits this device's.
  const host = useStore((s) => s.tiles.find((tile) => tile.id === tileId)?.host);
  // Questions about diff lines go to the coding agent in this tile's terminal.
  const tileSession = useStore((s) => { const tile = sessionTileById(s.tiles, tileId); return tile ? tile.session ?? tile.name : ""; });
  const tileWindow = useStore((s) => sessionTileById(s.tiles, tileId)?.window);
  const agentRunning = activityAgent(useSessionActivity(tileSession, tileWindow, host)) !== undefined;
  const diffAsk = useMemo(() => ({
    tileId,
    available: agentRunning,
    send: async (line: string) => {
      const [result] = await broadcastLine([tileId], line);
      if (result?.error) throw new Error(result.error);
    },
  }), [agentRunning, tileId]);
  const setTileCodeRoot = useStore((s) => s.setTileCodeRoot);
  const setTileCodePath = useStore((s) => s.setTileCodePath);
  const closeTileFile = useStore((s) => s.closeTileFile);
  const setTileCodeSizes = useStore((s) => s.setTileCodeSizes);
  const setTileCodeView = useStore((s) => s.setTileCodeView);
  const treeRef = useRef<HTMLDivElement>(null);
  const sidePanelId = useId();

  const [treeOpen, setTreeOpen] = useState(code?.tree !== false);
  const setTileCodeTree = useStore((s) => s.setTileCodeTree);
  // The choice outlives the panel (reopening the editor, a reload).
  useEffect(() => { setTileCodeTree(tileId, treeOpen); }, [setTileCodeTree, tileId, treeOpen]);
  const sideView = tileCodeView(code);
  // The changed file whose diff fills the editor pane, with the repository
  // top-level its repo-relative path belongs to.
  const [diffTarget, setDiffTarget] = useState<{ file: GitChangedFile; root: string } | null>(null);
  const [changesNonce, setChangesNonce] = useState(0);
  const [treeControl, setTreeControl] = useState<{ revision: number; path?: string; expanded?: boolean }>({ revision: 0 });
  const [pickerOpen, setPickerOpen] = useState(false);

  const [content, setContent] = useState("");
  const [loaded, setLoaded] = useState(false);
  const editorTheme = useEditorTheme();
  const imageRef = useRef<HTMLImageElement>(null);
  const [copyStatus, setCopyStatus] = useState<string | null>(null);
  const [copyingImage, setCopyingImage] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  // Read-only while the tile's session is renamed (see lockEditors).
  const locked = useSyncExternalStore(onEditorLocks, () => editorLocked(tileId));
  const [preview, setPreview] = useState(false);

  const [discardOpen, setDiscardOpen] = useState(false);
  const discardResolve = useRef<((answer: boolean) => void) | null>(null);
  const [jump, setJump] = useState<{ token: number; path: string; line: number } | null>(null);
  const [jumpStatus, setJumpStatus] = useState<string | null>(null);
  const jumpTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(jumpTimer.current), []);
  const flashJump = useCallback((message: string) => {
    setJumpStatus(message);
    clearTimeout(jumpTimer.current);
    jumpTimer.current = setTimeout(() => setJumpStatus(null), 3000);
  }, []);
  const loadedKey = useRef("");
  const bufferKey = JSON.stringify([host, code?.path]);
  const revision = useRef({ key: bufferKey, value: crypto.randomUUID() });
  if (revision.current.key !== bufferKey) revision.current = { key: bufferKey, value: crypto.randomUUID() };
  const snapshot = useRef({ dirty, saving, content, loaded, error, path: code?.path });
  snapshot.current = { dirty, saving, content, loaded: loaded && loadedKey.current === bufferKey, error, path: code?.path };
  const viewSnapshot = useRef({ tree: treeOpen, preview, folderPicker: pickerOpen });
  viewSnapshot.current = { tree: treeOpen, preview, folderPicker: pickerOpen };
  // The file as it was on disk when this buffer was read or last saved: a
  // save first checks the disk still holds it, so an agent's newer changes
  // to the same file are never overwritten without asking.
  const diskBase = useRef<{ host?: string; path: string; content: string; sha256?: string } | null>(null);
  // True while the user's own Save runs: only then is overwriting asked about
  // (app control gets an error and can reload the file instead).
  const interactiveSave = useRef(false);
  const panelRef = useRef<HTMLDivElement>(null);
  const [diskState, setDiskState] = useState<DiskState | null>(null);
  // A picture or PDF is loaded anew when its file changes.
  const [rawVersion, setRawVersion] = useState("");
  const rawSeen = useRef("");
  const copying = useRef(false);
  const changeContent = useCallback((value: string, changed: boolean) => {
    snapshot.current.content = value;
    snapshot.current.dirty = changed;
    revision.current.value = crypto.randomUUID();
    setContent(value);
    setDirty(changed);
  }, []);
  // The text as it is on disk: edits taken back to it leave nothing to save.
  const saved = useRef<{ content: string; text: string } | null>(null);
  const savedText = () => {
    const content = diskBase.current?.content;
    if (content === undefined) return null;
    if (saved.current?.content !== content) saved.current = { content, text: normalizeLines(content) };
    return saved.current.text;
  };
  const preservedPath = useRef<string | null>(null);
  const answerDiscard = (answer: boolean) => {
    discardResolve.current?.(answer);
    discardResolve.current = null;
    setDiscardOpen(false);
  };
  const requestDiscard = useCallback((): Promise<boolean> => {
    if (!snapshot.current.dirty && !snapshot.current.saving) return Promise.resolve(true);
    return new Promise((resolve) => {
      discardResolve.current?.(false);
      discardResolve.current = resolve;
      setDiscardOpen(true);
    });
  }, []);
  useEditorLine(tileId, useCallback((target, line) => {
    setDiffTarget(null);
    setPreview(false);
    setJump({ token: Math.random(), path: target, line });
  }, []));
  const navigate = async (action: () => void) => { if (await requestDiscard()) action(); };
  const viewRef = useRef<EditorView | null>(null);
  // Bumped when CodeMirror mounts a view, which lands a render after the editor is shown.
  const [viewGeneration, setViewGeneration] = useState(0);
  useEffect(() => registerEditorDiscard(tileId, requestDiscard), [tileId, requestDiscard]);
  useEffect(() => registerEditorFile(tileId, () => ({ host, path: snapshot.current.path, saving: snapshot.current.saving, dirty: snapshot.current.dirty, revision: revision.current.value })), [tileId, host]);
  useEffect(() => () => { discardResolve.current?.(false); }, []);
  useEffect(() => {
    const protect = (event: BeforeUnloadEvent) => {
      if (snapshot.current.dirty || snapshot.current.saving) { event.preventDefault(); event.returnValue = ""; }
    };
    window.addEventListener("beforeunload", protect);
    return () => window.removeEventListener("beforeunload", protect);
  }, []);
  useEffect(() => onFileMutation((mutation) => {
    if ((mutation.host || "") !== (host || "")) return;
    const current = useStore.getState().tileCode[tileId];
    const nextRoot = remapFilePath(current?.root, mutation.path, mutation.destination);
    const nextPath = remapFilePath(current?.path, mutation.path, mutation.destination);
    if (nextRoot !== current?.root) setTileCodeRoot(tileId, nextRoot ?? "");
    if (nextPath !== current?.path) {
      if (nextPath) {
        preservedPath.current = snapshot.current.loaded ? nextPath : null;
        setTileCodePath(tileId, nextPath);
      } else {
        closeTileFile(tileId);
      }
    } else if (nextRoot !== current?.root && nextPath) {
      preservedPath.current = snapshot.current.loaded ? nextPath : null;
      setTileCodePath(tileId, nextPath);
    }
  }), [tileId, host, setTileCodeRoot, setTileCodePath, closeTileFile]);

  const root = code?.root;
  const path = code?.path;
  const locRef = useRef({ host, path });
  locRef.current = { host, path };
  const isMd = !!path && /\.(md|markdown)$/i.test(path);
  const isImage = !!path && /\.(png|jpe?g|gif|webp|avif|bmp|ico|svg)$/i.test(path);
  const isPdf = !!path && /\.pdf$/i.test(path);
  const isBinary = isImage || isPdf;
  const rawUrl = path && isBinary ? `${fileRawUrl(path, host)}${rawVersion ? `&version=${encodeURIComponent(rawVersion)}` : ""}` : undefined;

  useEffect(() => { setDiskState(null); setRawVersion(""); rawSeen.current = ""; }, [path, host]);
  useEffect(() => {
    if (path && preservedPath.current === path) {
      preservedPath.current = null;
      loadedKey.current = bufferKey;
      snapshot.current.loaded = true;
      // The app moved the file: the same bytes now live at the new path.
      if (diskBase.current) diskBase.current = { ...diskBase.current, path };
      return;
    }
    preservedPath.current = null;
    if (!path || isBinary) {
      // Binary files are previewed straight from their raw URL - no text load.
      setLoaded(true);
      loadedKey.current = bufferKey;
      diskBase.current = null;
      changeContent("", false);
      setError(null);
      setDirty(false);
      return;
    }
    let alive = true;
    setLoaded(false);
    setError(null);
    setDirty(false);
    setPreview(false);
    diskBase.current = null;
    readFile(path, host)
      .then((r) => {
        if (!alive) return;
        if (r.tooLarge) setError("File is too large to open here.");
        else if (r.binary) setError(NOT_TEXT);
        else { loadedKey.current = bufferKey; diskBase.current = { host, path, content: r.content, sha256: r.sha256 }; changeContent(normalizeLines(r.content), false); }
      })
      .catch((e) => alive && setError(String(e?.message || e)))
      .finally(() => alive && setLoaded(true));
    return () => {
      alive = false;
    };
  }, [path, host]);

  const reloadOpenFile = async (path: string) => {
    const result = await readFile(path, host);
    if (locRef.current.path !== path || locRef.current.host !== host) return;
    if (result.tooLarge || result.binary) throw new Error(result.tooLarge ? "The new version is too large to open here." : NOT_TEXT);
    showVersion(path, result.content, result.sha256);
  };
  const showVersion = (path: string, text: string, sha256?: string) => {
    diskBase.current = { host, path, content: text, sha256 };
    const value = normalizeLines(text);
    if (viewRef.current?.dom.isConnected) showNewText(viewRef.current, value);
    snapshot.current.error = null;
    setError(null);
    changeContent(value, false);
    setDiskState(null);
    setChangesNonce((nonce) => nonce + 1);
  };
  useOpenFileWatch({
    host, path,
    onScreen: () => panelRef.current?.offsetParent != null,
    onDeleted: () => setDiskState("deleted"),
    onTouched: async (version) => {
      if (!path) return true;
      if (isBinary) {
        // The first look only says which version is already on screen.
        if (rawSeen.current && rawSeen.current !== version) setRawVersion(version);
        rawSeen.current = version;
        setDiskState(null);
        return true;
      }
      const base = diskBase.current;
      if (!base || base.path !== path || snapshot.current.saving || fileMutationPending(host, path)) return false;
      const result = await readFile(path, host);
      // Saved, reloaded or moved on while it was read: looked at once more.
      if (diskBase.current !== base || snapshot.current.saving) return false;
      if (result.tooLarge || result.binary) { setDiskState("changed"); return true; }
      if (result.content === base.content) { setDiskState(null); return true; }
      // The user's edits stay, unless the new version says just the same.
      if (!snapshot.current.dirty || normalizeLines(result.content) === snapshot.current.content) showVersion(path, result.content, result.sha256);
      else setDiskState("changed");
      return true;
    },
  });

  // Highlighting by file name first (Dockerfile, Makefile, .env, ...), then
  // extension. The text shows once both the file and its language are in.
  const highlighting = useEditorLanguage(isBinary ? null : path);
  const shown = loaded && highlighting.ready;
  // Git change gutter, inline blame and the selection action bar.
  const assist = useEditorAssist({ tileId, host, path, root, reload: changesNonce, agentRunning });
  const wraps = useEditorWrap(path);
  const extensions = useMemo(() => {
    // Cmd/Ctrl+F find panel plus selection-match highlights, alongside the
    // go-to-definition hover field.
    const base = [gotoHoverField, keymap.of(searchKeymap), highlightSelectionMatches(), ...(wraps ? [EditorView.lineWrapping] : []), ...assist];
    return highlighting.language ? [...base, highlighting.language] : base;
  }, [highlighting.language, assist, wraps]);

  const html = useMemo(
    () => (preview && isMd ? DOMPurify.sanitize(marked.parse(content) as string) : ""),
    [preview, isMd, content],
  );

  const copyImage = useCallback(async () => {
    const image = imageRef.current;
    if (!image || !image.complete || image.naturalWidth === 0) throw new Error("Wait for an image preview to finish loading.");
    if (copying.current) throw new Error("Image copy is already running.");
    copying.current = true;
    setCopyingImage(true); setCopyStatus(null);
    try {
      await copyImageToClipboard(image);
      setCopyStatus("Image copied to this device's clipboard.");
    } catch (cause) {
      setCopyStatus(cause instanceof Error ? cause.message : "Image copy failed.");
      throw cause;
    } finally { copying.current = false; setCopyingImage(false); }
  }, []);
  const controller = useMemo(() => {
    const scopedPath = async (requested?: string) => {
      const root = useStore.getState().tileCode[tileId]?.root;
      if (!root) throw new Error("Open an editor folder first.");
      const resolved = (await listDir(root, host)).path;
      let path = requested ?? resolved;
      if (root.startsWith("~") && (path === root || path.startsWith(root + "/"))) path = resolved + path.slice(root.length);
      if (path.split("/").includes("..") || (path !== resolved && !path.startsWith(resolved + "/"))) throw new Error("File operations must stay inside the editor folder.");
      return { root: resolved, path };
    };
    // Whether the file on disk is no longer the version the buffer is based
    // on, and whether the write can still be held to that version. When a
    // read carries no version (an agent that does not report one), the
    // contents are compared instead and the write is not held to a version
    // nobody could check, so a missing hash never blocks saving. A file that
    // cannot be read now (deleted, device unreachable) is not a conflict:
    // the write itself recreates it or reports the failure.
    const checkDisk = async (path: string, base: { content: string; sha256?: string }): Promise<{ changed: boolean; versioned: boolean }> => {
      let current: Awaited<ReturnType<typeof readFile>>;
      try { current = await readFile(path, host); } catch {
        // Gone from disk: there is no version to hold the write to.
        const gone = await fetchFileStat(path, host).then(() => false, (cause: unknown) => cause instanceof Error && (cause as Error & { status?: number }).status === 404);
        return { changed: false, versioned: !gone };
      }
      if (current.tooLarge || current.binary) return { changed: true, versioned: false };
      if (current.sha256 && base.sha256) return { changed: current.sha256 !== base.sha256, versioned: true };
      return { changed: current.content !== base.content, versioned: false };
    };
    // Only the user's own Save may replace a newer file, after saying yes.
    const overwriteApproved = (path: string) => interactiveSave.current ? confirmAction({
      title: "File changed on disk",
      message: `${baseName(path)} changed on disk since you opened it. Save over it?`,
      note: "Maybe the agent in this tile changed it. Those changes are replaced.",
      confirmLabel: "Overwrite",
      danger: true,
    }) : Promise.resolve(false);
    return createEditorAppController({
      read: () => {
        const current = snapshot.current;
        const path = current.path;
        return { ...current, revision: revision.current.value, root: useStore.getState().tileCode[tileId]?.root, host,
          binary: !!path && /\.(png|jpe?g|gif|webp|avif|bmp|ico|svg|pdf)$/i.test(path),
          markdown: !!path && /\.(md|markdown)$/i.test(path), failed: !!current.error && !current.dirty, ...viewSnapshot.current };
      },
      change: changeContent,
      busy: value => { snapshot.current.saving = value; setSaving(value); },
      save: async (path, content) => {
        if (fileMutationPending(host, path)) throw new Error("Wait for the file operation to finish before saving.");
        try {
          const base = diskBase.current?.path === path && diskBase.current.host === host ? diskBase.current : null;
          // Without the version the agent reports, the disk is read back and
          // compared; with it, the agent also refuses a write racing a change.
          let expected = base?.sha256;
          const disk = base ? await checkDisk(path, base) : null;
          if (disk?.changed) {
            if (!await overwriteApproved(path)) throw new Error(NOT_SAVED_CHANGED);
            expected = undefined;
          } else if (disk && !disk.versioned) {
            expected = undefined;
          }
          const text = base ? withLineBreaks(content, base.content) : content;
          let written: { sha256?: string };
          try {
            written = await writeFile(path, text, host, expected);
          } catch (cause) {
            if (!(cause instanceof FileChangedOnDiskError)) throw cause;
            if (!await overwriteApproved(path)) throw new Error(NOT_SAVED_CHANGED);
            written = await writeFile(path, text, host);
          }
          if (locRef.current.path === path && locRef.current.host === host) {
            diskBase.current = { host, path, content: text, sha256: written.sha256 };
            // Edited (or undone) while it was written: compared with what the disk has now.
            const unsaved = snapshot.current.content !== savedText();
            snapshot.current.dirty = unsaved;
            setDirty(unsaved);
          }
          setDiskState(null);
          snapshot.current.error = null; setError(null);
          setChangesNonce((value) => value + 1);
        } catch (cause) {
          const message = cause instanceof Error ? cause.message : "File save failed.";
          // The user's own No needs no error: the note above the text says it.
          const declined = interactiveSave.current && message === NOT_SAVED_CHANGED;
          if (declined) setDiskState("changed");
          snapshot.current.error = declined ? null : message; setError(snapshot.current.error);
          throw cause;
        }
      },
      reload: async path => {
        const result = await readFile(path, host);
        if (result.tooLarge) throw new Error("File is too large to open here.");
        if (result.binary) throw new Error(NOT_TEXT);
        diskBase.current = { host, path, content: result.content, sha256: result.sha256 };
        snapshot.current.error = null; setError(null); setDiskState(null);
        return normalizeLines(result.content);
      },
      close: () => closeTileFile(tileId),
      view: settings => {
        if (settings.tree !== undefined) { viewSnapshot.current.tree = settings.tree; setTreeOpen(settings.tree); }
        if (settings.preview !== undefined) { viewSnapshot.current.preview = settings.preview; setPreview(settings.preview); }
        if (settings.folderPicker !== undefined) { viewSnapshot.current.folderPicker = settings.folderPicker; setPickerOpen(settings.folderPicker); }
      },
      copyImage,
      list: async path => listDir((await scopedPath(path)).path, host),
      move: async (path, destination) => {
        const source = await scopedPath(path);
        const target = await scopedPath(destination);
        const release = beginFileMutation({ host, path: source.path });
        try {
          const result = await moveFile(source.root, source.path, target.path, host);
          notifyFileMutation({ host, path: source.path, destination: result.path });
          return result;
        } finally { release(); }
      },
      remove: async path => {
        const source = await scopedPath(path);
        const release = beginFileMutation({ host, path: source.path }, { allowDirty: false });
        try {
          const result = await deleteFile(source.root, source.path, host);
          notifyFileMutation({ host, path: source.path });
          return result;
        } finally { release(); }
      },
      treeAction: async (path, expanded) => {
        const selected = await scopedPath(path);
        if (path) await listDir(selected.path, host);
        viewSnapshot.current.tree = true; setTreeOpen(true);
        setTreeControl(current => ({ revision: current.revision + 1, path: path ? selected.path : undefined, expanded }));
      },
    });
  }, [tileId, host, changeContent, closeTileFile, copyImage]);
  useEffect(() => registerEditorAppControl(tileId, controller), [tileId, controller]);
  const save = useCallback(async () => {
    interactiveSave.current = true;
    try { await controller.execute("editor_save", { expectedRevision: revision.current.value }); }
    catch (cause) {
      const message = cause instanceof Error ? cause.message : "File save failed.";
      if (message !== NOT_SAVED_CHANGED) setError(message);
    }
    finally { interactiveSave.current = false; }
  }, [controller]);

  // Cmd/Ctrl/Alt+click a symbol to jump to its definition: across files
  // through relative imports, or within this file. Cross-file moves keep the
  // unsaved-changes guard; same-file jumps only move the cursor.
  const goRef = useRef<(x: number, y: number) => void>(() => {});
  goRef.current = async (x, y) => {
    const view = viewRef.current;
    if (!view) return;
    let pos: number | null = null;
    try {
      pos = view.posAtCoords({ x, y });
    } catch {
      pos = null;
    }
    if (pos === null || pos === undefined) return;
    const line = view.state.doc.lineAt(pos);
    const offset = pos - line.from;
    const { path: currentPath, host: currentHost } = locRef.current;
    if (!currentPath) return;
    const module = lineModuleSpec(line.text);
    const inSpec = module !== null && offset >= module.from && offset <= module.to;
    const word = wordAtLine(line.text, offset);
    const openTarget = async (spec: string, symbol?: string) => {
      if (!spec.startsWith(".")) {
        flashJump(symbol ? `'${symbol}' comes from the '${spec}' package` : "External packages open outside the editor");
        return;
      }
      const base = resolveRelativeImport(currentPath, spec);
      if (!base) return;
      for (const candidate of probeCandidates(base)) {
        try {
          const result = await readFile(candidate, currentHost);
          if (result.tooLarge) {
            flashJump("File is too large to open here.");
            return;
          }
          const at = symbol ? findDefinitionLine(result.content.split("\n"), symbol) ?? 1 : 1;
          await navigate(() => {
            setTileCodePath(tileId, candidate);
            setJump({ token: Math.random(), path: candidate, line: at });
          });
          return;
        } catch {
          /* try the next candidate */
        }
      }
      flashJump(`Cannot resolve '${spec}'`);
    };
    // Clicked the module path itself: open the file at the top.
    if (module && inSpec) {
      await openTarget(module.spec);
      return;
    }
    if (!word) return;
    if (module && importClauseNames(line.text).includes(word)) {
      // Imported symbol: jump to its definition in the target file.
      await openTarget(module.spec, word);
      return;
    }
    const at = findDefinitionLine(snapshot.current.content.split("\n"), word, line.number);
    if (at === null) {
      flashJump(`No definition found for '${word}'`);
      return;
    }
    setJump({ token: Math.random(), path: currentPath, line: at });
  };
  const onEditorClick = useCallback((event: MouseEvent) => {
    if (!event.metaKey && !event.ctrlKey && !event.altKey) return;
    void goRef.current(event.clientX, event.clientY);
  }, []);
  const hoverRef = useRef<{ key: string; range: { from: number; to: number } | null }>({ key: "", range: null });
  const applyHover = useCallback((view: EditorView, range: { from: number; to: number } | null) => {
    const previous = hoverRef.current.range;
    if ((previous === null) === (range === null) && (!previous || !range || (previous.from === range.from && previous.to === range.to))) return;
    hoverRef.current.range = range;
    view.dispatch({ effects: setGotoHover.of(range) });
  }, []);
  const onEditorMouseLeave = useCallback(() => {
    const view = viewRef.current;
    hoverRef.current.key = "";
    if (view) applyHover(view, null);
  }, [applyHover]);
  const onEditorMouseMove = useCallback((event: MouseEvent) => {
    const view = viewRef.current;
    if (!view) return;
    if (!event.metaKey && !event.ctrlKey && !event.altKey) {
      hoverRef.current.key = "";
      applyHover(view, null);
      return;
    }
    let pos: number | null = null;
    try {
      pos = view.posAtCoords({ x: event.clientX, y: event.clientY });
    } catch {
      pos = null;
    }
    if (pos === null || pos === undefined) {
      applyHover(view, null);
      return;
    }
    const line = view.state.doc.lineAt(pos);
    const offset = pos - line.from;
    const module = lineModuleSpec(line.text);
    const inSpec = module !== null && offset >= module.from && offset <= module.to;
    const found = wordRangeAt(line.text, offset);
    const key = `${line.number}:${found?.word ?? ""}:${inSpec}`;
    if (key === hoverRef.current.key) return;
    hoverRef.current.key = key;
    if (module && inSpec) {
      applyHover(view, { from: line.from + module.from, to: line.from + module.to });
      return;
    }
    if (!found) {
      applyHover(view, null);
      return;
    }
    const content = snapshot.current.content;
    const jumpable = (module && importClauseNames(line.text).includes(found.word)) ||
      findDefinitionLine(content.split("\n"), found.word, line.number) !== null;
    applyHover(view, jumpable ? { from: line.from + found.from, to: line.from + found.to } : null);
  }, [applyHover]);
  const handleCreateEditor = useCallback((view: EditorView) => {
    if (viewRef.current && viewRef.current !== view) {
      viewRef.current.dom.removeEventListener("click", onEditorClick);
      viewRef.current.dom.removeEventListener("mousemove", onEditorMouseMove);
      viewRef.current.dom.removeEventListener("mouseleave", onEditorMouseLeave);
    }
    viewRef.current = view;
    // Before the line asked for from outside, which goes first.
    if (snapshot.current.path) keepEditorPlace(view, tileId, host, snapshot.current.path);
    setViewGeneration((value) => value + 1);
    view.dom.addEventListener("click", onEditorClick);
    view.dom.addEventListener("mousemove", onEditorMouseMove);
    view.dom.addEventListener("mouseleave", onEditorMouseLeave);
  }, [onEditorClick, onEditorMouseMove, tileId, host]);
  useEffect(() => () => {
    viewRef.current?.dom.removeEventListener("click", onEditorClick);
    viewRef.current?.dom.removeEventListener("mousemove", onEditorMouseMove);
    viewRef.current?.dom.removeEventListener("mouseleave", onEditorMouseLeave);
  }, [onEditorClick, onEditorMouseMove, onEditorMouseLeave]);
  useEffect(() => {
    const clear = () => {
      const view = viewRef.current;
      hoverRef.current.key = "";
      if (view) applyHover(view, null);
    };
    window.addEventListener("keyup", clear);
    window.addEventListener("blur", clear);
    return () => {
      window.removeEventListener("keyup", clear);
      window.removeEventListener("blur", clear);
    };
  }, [applyHover]);

  useEffect(() => {
    // Wait for the target's own buffer: right after the path changes, the
    // previous file's text is still on screen for one render.
    if (!jump || !shown || jump.path !== path || !snapshot.current.loaded) return;
    const view = viewRef.current;
    if (!view || !view.dom.isConnected || view.state.doc.lines === 0) return;
    const at = view.state.doc.line(Math.max(1, Math.min(jump.line, view.state.doc.lines)));
    // In the middle, with the code around it in view.
    view.dispatch({ selection: { anchor: at.from }, effects: EditorView.scrollIntoView(at.from, { y: "center" }) });
    view.focus();
    setJump(null);
  }, [jump, shown, path, content, viewGeneration]);

  // Changes view: git status of the folder's repository, plus one file's diff.
  useEffect(() => onFileMutation((mutation) => {
    if ((mutation.host || "") === (host || "")) setChangesNonce((value) => value + 1);
  }), [host]);
  const gitChanges = useGitChanges(host ?? "", root, sideView === "changes", changesNonce);
  const showDiff = sideView === "changes" && diffTarget !== null;
  const gitDiff = useGitDiff(host ?? "", root, showDiff ? diffTarget.file : null, gitChanges.checked);
  const diffStats = useMemo(() => (gitDiff.diff && !gitDiff.diff.binary ? diffLineStats(gitDiff.diff) : null), [gitDiff.diff]);
  const diffPath = diffTarget ? changedFilePath(diffTarget.root, diffTarget.file) : undefined;
  useEffect(() => { if (path) setDiffTarget(null); }, [path]);
  useEffect(() => { setDiffTarget(null); }, [root, host]);
  const changesReveal = useStore((s) => s.changesReveal[tileId] ?? 0);
  useEffect(() => { if (sideView === "changes") setTreeOpen(true); }, [sideView, changesReveal]);
  // Changes opened with nothing to show starts on the first changed file, and
  // stays empty once the user closed the diff.
  const diffClosed = useRef(false);
  useEffect(() => { diffClosed.current = false; }, [sideView, changesReveal, root, host]);
  const firstChange = useMemo(() => firstToRead(gitChanges.changes?.files ?? []), [gitChanges.changes]);
  const changesRoot = gitChanges.changes?.root;
  useEffect(() => {
    if (sideView === "changes" && !path && !diffTarget && !diffClosed.current && firstChange && changesRoot) setDiffTarget({ file: firstChange, root: changesRoot });
  }, [sideView, changesReveal, path, diffTarget, firstChange, changesRoot]);
  const showChange = (file: GitChangedFile, repoRoot: string) => void navigate(() => {
    if (snapshot.current.path) closeTileFile(tileId);
    setDiffTarget({ file, root: repoRoot });
  });
  const editChangedFile = () => {
    if (!diffPath) return;
    const target = diffPath;
    void navigate(() => { setDiffTarget(null); setTileCodePath(tileId, target); });
  };
  // Quick Open, project search and the symbol outline: picks open through the
  // same unsaved-changes guard as the tree, and land on their line via `jump`.
  const pickers = useCodePickers({
    tileId, host, root, path,
    view: () => (viewRef.current?.dom.isConnected ? viewRef.current : null),
    open: (target, line) => {
      // A file opened without a line still lands in the editor, at its top.
      const land = () => { if (line) setPreview(false); setJump({ token: Math.random(), path: target, line: line ?? 1 }); };
      if (target === snapshot.current.path) { if (line) land(); else viewRef.current?.focus(); return; }
      void navigate(() => { setTileCodePath(tileId, target); land(); });
    },
  });

  if (!root) {
    return (
      <div className="tile-code">
        <div className="tile-code-bar">
          <span className="tile-code-name">Code editor</span>
          <div className="tile-head-spacer" />
          <CodeLayoutButtons tileId={tileId} />
        </div>
        <div className="code-open">
          <FolderOpen size={28} className="code-open-icon" />
          <p className="code-open-title">Open a folder to edit here</p>
          <button
            className="btn btn-accent"
            onMouseDown={(e) => e.stopPropagation()}
            onClick={() => setPickerOpen(true)}
          >
            <FolderOpen size={14} />
            Open folder
          </button>
        </div>
        <FilePicker
          open={pickerOpen}
          mode="folder"
          onClose={() => setPickerOpen(false)}
          onPick={(p) => void navigate(() => setTileCodeRoot(tileId, p))}
          host={host}
        />
      </div>
    );
  }

  return (
    <div className="tile-code" ref={panelRef}>
      <div className="tile-code-bar">
        <button
          className={`tile-btn ${treeOpen ? "tile-btn-on" : ""}`}
          title={treeOpen ? "Hide tree" : "Show tree"}
          onMouseDown={(e) => e.stopPropagation()}
          onClick={() => setTreeOpen((v) => !v)}
        >
          <PanelLeft size={13} />
        </button>
        {showDiff && diffPath ? (
          // A reviewed change reads as a tab too: name, line counts, a way into
          // the file itself (not for deletions), and its close x.
          <div className="code-file-tab code-diff-tab" title={diffPath}>
            <span className="tile-code-name">{baseName(diffTarget.file.path)}</span>
            {diffStats ? (
              <span className="code-diff-stat" aria-label={`${diffStats.added} added, ${diffStats.removed} removed lines`}>
                <span className="code-diff-added">+{diffStats.added}</span>
                <span className="code-diff-removed">−{diffStats.removed}</span>
              </span>
            ) : null}
            {diffTarget.file.status !== "deleted" ? (
              <button
                type="button"
                className="code-diff-edit"
                title={`Open ${diffTarget.file.path} in the editor`}
                onMouseDown={(e) => e.stopPropagation()}
                onClick={editChangedFile}
              >
                <Pencil size={12} aria-hidden="true" />
                <span className="code-diff-edit-label">Edit file</span>
              </button>
            ) : null}
            <button
              type="button"
              className="tile-btn code-file-tab-close"
              title="Close diff"
              aria-label="Close diff"
              onMouseDown={(e) => e.stopPropagation()}
              onClick={() => { diffClosed.current = true; setDiffTarget(null); }}
            >
              <X size={12} />
            </button>
          </div>
        ) : path ? (
          // The open file reads as a tab: name (full path on hover), a dirty
          // dot, Save only while there is something to save, and its close x.
          <div className="code-file-tab" title={path}>
            <span className="tile-code-name">{baseName(path)}</span>
            {dirty ? <span className="code-dirty" title="Unsaved changes" /> : null}
            {dirty || saving ? (
              <AsyncButton
                className="tile-btn code-file-tab-save"
                title={`Save (${IS_MAC ? "⌘S" : "Ctrl+S"})`}
                aria-label="Save"
                loading={saving}
                icon={Save}
                iconSize={12}
                disabled={!dirty}
                onMouseDown={(e) => e.stopPropagation()}
                onClick={save}
              />
            ) : null}
            <button
              className="tile-btn code-file-tab-close"
              title="Close file"
              aria-label="Close file"
              onMouseDown={(e) => e.stopPropagation()}
              onClick={() => void navigate(() => closeTileFile(tileId))}
            >
              <X size={12} />
            </button>
          </div>
        ) : (
          <span className="tile-code-path" title={root}>{baseName(root)}</span>
        )}
        <div className="tile-head-spacer" />
        {path && !isBinary && !showDiff ? <EditorToggles path={path} /> : null}
        {isMd ? (
          <button
            className={`tile-btn ${preview ? "tile-btn-on" : ""}`}
            title={preview ? "Edit" : "Preview"}
            onMouseDown={(e) => e.stopPropagation()}
            onClick={() => setPreview((v) => !v)}
          >
            <Eye size={13} />
          </button>
        ) : null}
        {pickers.buttons}
        <CodeLayoutButtons tileId={tileId} />
      </div>

      {error && dirty ? <div className="code-status code-err" role="alert">{error}</div> : null}
      {diskState && path && !showDiff ? (
        <div className="code-disk-note" role="status">
          <span>{diskState === "deleted" ? `${baseName(path)} is no longer on disk.` : `${baseName(path)} changed on disk. Your edits are still here.`}</span>
          {diskState === "deleted"
            ? <button type="button" className="btn btn-sm" onClick={() => void navigate(() => closeTileFile(tileId))}>Close file</button>
            : <button type="button" className="btn btn-sm" onClick={() => void navigate(() => { void reloadOpenFile(path).catch((cause: unknown) => setError(cause instanceof Error ? cause.message : "The file could not be read.")); })}>Load new version</button>}
        </div>
      ) : null}
      {jumpStatus ? <div className="code-status muted" role="status">{jumpStatus}</div> : null}
      <div className="code-split">
        {treeOpen ? (
          <div className="code-tile-tree code-changes-side" ref={treeRef} style={code?.treeWidth ? { width: code.treeWidth } : undefined}>
            <CodeViewSwitch view={sideView} count={changesCount(gitChanges)} panelId={sidePanelId} onChange={(next) => setTileCodeView(tileId, next)} />
            <div className="code-changes-pane" id={sidePanelId} role="tabpanel" aria-labelledby={`${sidePanelId}-${sideView}`}>
              {sideView === "changes" ? (
                <CodeChangesList state={gitChanges} selectedPath={showDiff ? diffPath : path} onSelect={showChange} />
              ) : (
                <FolderTree
                  root={root}
                  control={treeControl}
                  host={host}
                  activePath={path}
                  onOpenFile={(p) => { if (p !== path) void navigate(() => setTileCodePath(tileId, p)); }}
                  onPickRoot={() => setPickerOpen(true)}
                />
              )}
            </div>
          </div>
        ) : null}
        {treeOpen ? (
          <SplitHandle
            axis="x"
            className="code-tree-handle"
            label="Resize file tree"
            step={24}
            read={() => treeRef.current?.getBoundingClientRect().width ?? 0}
            fromPointer={(x, _y, handle) => clampTreeWidth(x - (treeRef.current?.getBoundingClientRect().left ?? 0), handle.parentElement)}
            clamp={(width, handle) => clampTreeWidth(width, handle.parentElement)}
            preview={(width) => { if (treeRef.current) treeRef.current.style.width = `${width}px`; }}
            commit={(width) => setTileCodeSizes(tileId, { treeWidth: width })}
            reset={() => fitTreeWidth(treeRef.current)}
          />
        ) : null}
        <div
          className="code-editor-pane"
          onKeyDown={(e) => {
            // The read-only diff has its own find panel and nothing to save.
            if (e.defaultPrevented || showDiff) return;
            if ((e.metaKey || e.ctrlKey) && e.key === "s") {
              e.preventDefault();
              save();
            } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "f") {
              // Focus may sit in the file tree: route find to the editor so
              // the browser's own find never steals it.
              const view = viewRef.current;
              if (view) {
                e.preventDefault();
                e.stopPropagation();
                view.focus();
                openSearchPanel(view);
              }
            }
          }}
        >
          {showDiff ? (
            <CodeDiffView state={gitDiff} file={diffTarget.file} theme={editorTheme} ask={diffAsk} />
          ) : !path ? (
            <div className="code-status muted">
              {sideView !== "changes" ? "Pick a file from the tree to edit it." : gitChanges.status !== "ready" ? null : firstChange ? "Pick a file from the list to see its changes." : "No changes to review."}
            </div>
          ) : isImage ? (
            <div className="code-preview code-preview-img">
              <img ref={imageRef} crossOrigin="anonymous" src={rawUrl} alt={baseName(path)} />
              <div className="image-copy-actions">
                <button className="btn btn-sm" type="button" disabled={copyingImage} onClick={() => { void copyImage().catch(() => {}); }}>{copyingImage ? "Copying image…" : "Copy image"}</button>
                {copyStatus ? <span role="status">{copyStatus}</span> : null}
              </div>
            </div>
          ) : isPdf ? (
            <iframe className="code-preview-pdf" src={rawUrl} title={baseName(path)} />
          ) : !shown ? (
            <div className="code-status">
              <Loader2 size={16} className="sw-spin" /> Loading…
            </div>
          ) : error && !dirty ? (
            <div className="code-status code-err">{error}</div>
          ) : preview && isMd ? (
            <div className="md-preview" onClick={handlePreviewLinkClick} dangerouslySetInnerHTML={{ __html: html }} />
          ) : (
            <CodeMirror
              value={content}
              theme={editorTheme}
              extensions={extensions}
              height="100%"
              style={{ height: "100%" }}
              readOnly={locked}
              editable={!locked}
              onCreateEditor={handleCreateEditor}
              onChange={(v) => {
                changeContent(v, v !== savedText());
              }}
            />
          )}
        </div>
        {pickers.overlay}
      </div>

      <FilePicker
        open={pickerOpen}
        mode="folder"
        onClose={() => setPickerOpen(false)}
        onPick={(p) => void navigate(() => setTileCodeRoot(tileId, p))}
        host={host}
      />
      <Modal open={discardOpen} onClose={() => answerDiscard(false)} title="Discard unsaved changes?" size="sm">
        <p>Your edits to {baseName(path || root)} have not been saved.</p>
        {saving ? <p>Wait for the current save to finish before continuing.</p> : null}
        <div className="modal-actions">
          <button className="btn" autoFocus onClick={() => answerDiscard(false)}>Keep editing</button>
          <button className="btn btn-danger" disabled={saving} onClick={() => answerDiscard(true)}>Discard and continue</button>
        </div>
      </Modal>
    </div>
  );
}

/**
 * Links in a previewed Markdown file are content from the file, not app navigation: left
 * alone, a click turned the whole app window into that page (a convincing place for a fake
 * prompt). Web links open in the browser, in-page anchors keep working, anything else
 * (relative paths, file:, javascript:) goes nowhere.
 */
function handlePreviewLinkClick(event: ReactMouseEvent<HTMLDivElement>): void {
  const anchor = event.target instanceof Element ? event.target.closest("a") : null;
  if (!anchor) return;
  const href = anchor.getAttribute("href") ?? "";
  if (href.startsWith("#")) return;
  event.preventDefault();
  if (/^https?:\/\//i.test(href)) void openUrl(href).catch(() => undefined);
}
