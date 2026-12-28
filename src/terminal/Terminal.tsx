import { memo, useCallback, useEffect, useRef, useState } from "react";
import { Terminal as XTerm } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { SearchAddon } from "@xterm/addon-search";
import { WebglAddon } from "@xterm/addon-webgl";
import { registerTerminalLinks } from "./links";
import { joinedSelection } from "./wrappedCopy";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import "@xterm/xterm/css/xterm.css";
import { sessionTileById, useStore } from "../state/store";
import { terminalMinimumContrast, terminalPalette } from "../theme/themes";
import { useActiveTheme } from "../theme/useActiveTheme";
import { killPty, resizePty, spawnPty, writePty } from "./ptyBridge";
import { openWsPty, type WsPtyHandle } from "./wsPty";
import { runBrowserPreview } from "./browserPreview";
import { installMouseSelection } from "./mouseSelection";
import { createOutputScheduler } from "./outputScheduler";
import { HAS_TAURI } from "../tauriEnv";
import { openUrl } from "../forward";
import { invoke } from "@tauri-apps/api/core";
import { discardTerminalDrop, uploadPasteImage, uploadTerminalDrop, verifyQuickChat } from "../serverApi";
import { createAttachmentRecovery, type AttachmentStatus } from "../state/quickChatSession";
import { readNativeDrop, registerTerminalDropTarget, releaseNativeDrop, shellQuotePaths, validateDroppedFiles, type TerminalDrop } from "./fileDrop";
import { BROADCAST_APPROVAL_APPEARED, BROADCAST_PENDING_APPROVAL, PendingApprovalError, registerBroadcastTarget } from "./broadcast";
import { registerSearchTarget } from "./terminalSearch";
import { noteSessionInput } from "../tasks/outputActivity";
import { liveOutputReporter } from "./liveOutput";
import { SESSION_FOLLOWED_EVENT, sessionDisplayName, type TileStatus } from "../sessionMeta";
import { RENAMED_OSC } from "../../server/lib/session-follow.js";
import { registerContextMenu, clipboardPaste, readClipboardData } from "../ui/ContextMenu";
import { registerDictationTarget, useDictation } from "../state/dictation";
import { createDictationComposition, separatedFromCaret } from "./dictationComposition";
import { notify } from "../state/notifications";
import { noticeDeviceFor } from "../devices";
import { BELL_TITLE, createTerminalSignals } from "./notificationSignals";
import { agentSignalled } from "./agentFinished";
import { registerHoldTarget, tileHeld } from "./tileHold";
import { asksUser } from "./agentLastWords";
import { runningAgent } from "../ui/LiveSessionIcon";
import { sessionAgent } from "../../server/lib/session-agents.js";
import { createPermissionWatcher, hasPendingPermission, usePermissionPrompts } from "../state/permissionPrompts";
import { createFolderTrustResponder } from "../state/folderTrust";
import { detectPermissionPrompt, type Screen } from "./permissionPrompts";
import { paneForeground } from "./permissionForeground";
import { createPaneModeGate, type PaneModeGate } from "./paneModeGate";
import { PaneScrollbar, type PaneActivityListeners, type ProgramScroll } from "./PaneScrollbar";
import { createWheelBatcher } from "./wheelBatcher";
import { leavePaneMode, paneInMode, paneLines, type PaneTarget } from "./paneMode";
import { createTerminalAppController, registerTerminalAppControl, validateTerminalPaste } from "../appControlTerminal";
import { IS_MAC } from "../shortcuts";
import { layoutPreviewActive, onLayoutPreviewEnd } from "../grid/layoutPreview";
import { registerTileSnapshot } from "../grid/tileDrag";
import { ChevronDown, ChevronUp, ClipboardPaste, Copy, Eraser, TextSelect, X } from "lucide-react";
import type { SessionAgentId } from "../../server/lib/session-agents.js";

// Cmd-click (Ctrl-click off macOS) opens a link in this machine's default browser, whichever
// device the session runs on: the native opener runs on the app host and only
// accepts http(s) without credentials. A plain click stays a terminal click.
function openTerminalLink(event: MouseEvent, uri: string): void {
  if (!(IS_MAC ? event.metaKey : event.ctrlKey)) return;
  event.preventDefault();
  if (HAS_TAURI) void openUrl(uri).catch(() => { /* Rejected or unsupported addresses are simply not opened. */ });
  else window.open(uri, "_blank", "noopener,noreferrer");
}

// Cmd-click on a file path reveals it in Finder (a folder opens, a file is
// selected in its folder). Only paths of sessions on this Mac exist in its
// Finder; a remote device's paths are left as plain text clicks.
function revealTerminalPath(event: MouseEvent, path: string, host: string | undefined, report: (message: string) => void): void {
  if (!(IS_MAC ? event.metaKey : event.ctrlKey) || !HAS_TAURI || host) return;
  event.preventDefault();
  void invoke<void>("reveal_path", { path }).catch((error: unknown) => report(error instanceof Error ? error.message : String(error)));
}

// Find-all highlight colors (#RRGGBB as the addon requires). Amber reads on
// both dark and light terminal themes.
const FIND_DECORATIONS = {
  matchBackground: "#66592c",
  activeMatchBackground: "#a68b2e",
  matchOverviewRuler: "#66592c",
  activeMatchColorOverviewRuler: "#a68b2e",
};

// Copy text to the OS clipboard. navigator.clipboard only exists in a secure
// context (https or localhost), so on a client that opened the app over plain
// http via a LAN address it is undefined - fall back to a hidden textarea +
// execCommand("copy"), which works from a user gesture in any context.
export async function copyToClipboard(text: string): Promise<boolean> {
  if (!text) return false;
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch { /* The browser may refuse clipboard access; try the user-gesture fallback. */ }
  const focused = document.activeElement;
  const input = document.createElement("textarea");
  input.value = text;
  input.setAttribute("readonly", "");
  input.style.position = "fixed";
  input.style.top = "-1000px";
  document.body.appendChild(input);
  try {
    input.select();
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    input.remove();
    if (focused instanceof HTMLElement) focused.focus({ preventScroll: true });
  }
}

interface Props {
  tileId: string;
  name: string;
  host?: string;
  cmd: string;
  args: string[];
  cwd?: string;
  window?: number;
  active?: boolean;
  onStatus?: (s: TileStatus) => void;
  managedChat?: { agent: SessionAgentId; identity: string };
  onAttachment?: (status: AttachmentStatus) => void;
  retryToken?: number;
}

// Desired line spacing. We snap the actual line height so that
// fontSize * lineHeight lands on a whole CSS pixel: with a fractional cell
// height the FitAddon's row count and the renderer's real cell height drift
// apart over many rows, pushing the last line past the tile's clipped edge.
// Cap simultaneous GPU contexts; additional visible terminals use xterm's DOM renderer.
const MAX_WEBGL_TERMINALS = 8;
// How long a drag snapshot waits for the terminal to draw before it copies
// what is there (a DOM renderer, or a terminal that does not draw now).
const SNAPSHOT_WAIT_MS = 120;
// GPU renderers a pre-warming off-screen tile leaves free for tiles on screen.
const PREWARM_HEADROOM = 2;
let liveWebglTerminals = 0;
// Visible tiles that found every GPU renderer taken, in the order they asked.
// A released renderer goes to the first one still visible, so a tile that
// came on screen while the cap was full does not stay on the DOM renderer
// until it happens to scroll or remount. Each waiter returns whether it took
// the slot; one that no longer wants it is simply dropped.
const webglWaiters = new Set<() => boolean>();
function grantWebglSlots(): void {
  for (const waiter of webglWaiters) {
    if (liveWebglTerminals >= MAX_WEBGL_TERMINALS) return;
    webglWaiters.delete(waiter);
    waiter();
  }
}

// `data-any-drawing` on the root while at least one tile has `data-drawing`,
// so styles outside the tiles (menu and modal glass refreshes) can follow
// terminal drawing without watching every tile. Counted across tiles.
let drawingTiles = 0;
function tileDrawing(drawing: boolean): void {
  drawingTiles = Math.max(0, drawingTiles + (drawing ? 1 : -1));
  const root = document.documentElement;
  if (drawingTiles > 0) {
    if (!("anyDrawing" in root.dataset)) root.dataset.anyDrawing = "";
  } else delete root.dataset.anyDrawing;
}
const LINE_RATIO = 1.15;
const snappedLineHeight = (fontSize: number) => Math.round(fontSize * LINE_RATIO) / fontSize;

// One live terminal tile. xterm owns its own WebGL canvas, so it lives outside
// React's reconcile loop. Transport depends on where the app runs: Rust PTY
// under Tauri, the devbox WebSocket server in a plain browser.
function TerminalView({ tileId, name, host, cmd, args, cwd, window: win, active, onStatus, managedChat, onAttachment, retryToken = 0 }: Props) {
  const attachmentStatusRef = useRef(onAttachment);
  attachmentStatusRef.current = onAttachment;
  const retryRef = useRef<(() => void) | null>(null);
  const hardRefreshRef = useRef<(() => void) | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<XTerm | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const searchRef = useRef<SearchAddon | null>(null);
  const findInputRef = useRef<HTMLInputElement>(null);
  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState("");
  const [findCase, setFindCase] = useState(false);
  const [findMiss, setFindMiss] = useState(false);
  const [findCount, setFindCount] = useState<{ index: number; total: number } | null>(null);
  // Resize veil mode: "hold" covers a snap transition until its redraw is
  // parsed, "fade" covers the short redraw RTT of an ordinary resize.
  const [veilMode, setVeilMode] = useState<"off" | "hold" | "fade">("off");
  // Timestamp of the last (re)attach: a fresh attach already earned a full
  // tmux repaint, so grid-reshape refreshes skip their extra resize nudge.
  const lastAttachAtRef = useRef(0);
  const findOpenRef = useRef(false);
  useEffect(() => {
    findOpenRef.current = findOpen;
  }, [findOpen]);

  const searchOptions = useCallback((incremental: boolean) => ({
    caseSensitive: findCase,
    incremental,
    decorations: FIND_DECORATIONS,
  }), [findCase]);

  const runFindNext = useCallback((incremental = false) => {
    const search = searchRef.current;
    if (!search || !findQuery) return;
    setFindMiss(!search.findNext(findQuery, searchOptions(incremental)));
  }, [findQuery, searchOptions]);

  const runFindPrevious = useCallback(() => {
    const search = searchRef.current;
    if (!search || !findQuery) return;
    setFindMiss(!search.findPrevious(findQuery, searchOptions(false)));
  }, [findQuery, searchOptions]);

  const closeFind = useCallback(() => {
    searchRef.current?.clearDecorations();
    setFindOpen(false);
    setFindQuery("");
    setFindCount(null);
    setFindMiss(false);
    termRef.current?.focus();
  }, []);

  useEffect(() => {
    const search = searchRef.current;
    if (!findOpen || !search) return;
    if (!findQuery) {
      search.clearDecorations();
      setFindCount(null);
      setFindMiss(false);
      return;
    }
    setFindMiss(!search.findNext(findQuery, searchOptions(true)));
  }, [findOpen, findQuery, findCase, searchOptions]);
  const safeFitRef = useRef<(() => void) | null>(null);
  const flushOutputRef = useRef<(() => void) | null>(null);
  const activeRef = useRef(active);
  const compositionRef = useRef<ReturnType<typeof createDictationComposition> | null>(null);
  const theme = useActiveTheme();
  // The mount effect reads the theme at the time it opens the terminal.
  const themeRef = useRef(theme);
  themeRef.current = theme;
  const semiTransparent = useStore((s) => s.semiTransparent);
  const grayscale = useStore((s) => s.grayscale);
  const surfaceOpacity = useStore((s) => s.transparencyOptions.surfaceOpacity);
  const fontSize = useStore((s) => s.fontSize);
  const cursorBlink = useStore((s) => s.cursorBlink);
  const refreshNonce = useStore((s) => s.refreshNonce);
  const scrollbar = useStore((s) => s.terminalScrollbar);
  // The session scrollbar hears about wheels and output here, and marks the
  // input gate when it scrolls the pane into copy-mode.
  const [scrollActivity] = useState<PaneActivityListeners>(() => new Set());
  const modeGateRef = useRef<PaneModeGate | null>(null);
  // Scrolls a full-screen program one wheel step, as the wheel over it would.
  const programScrollRef = useRef<ProgramScroll | null>(null);

  useEffect(() => {
    let cancelled = false;
    let cleanup: (() => void) | undefined;
    // Open only after the mount settles: xterm schedules viewport work during
    // open that must not run against an immediately disposed renderer.
    const initialize = () => {
      const container = containerRef.current;
      if (!container) return;

      const term = new XTerm({
        allowProposedApi: true,
        // Keep the renderer mounted when appearance toggles at runtime.
        allowTransparency: true,
        minimumContrastRatio: terminalMinimumContrast(themeRef.current),
        macOptionClickForcesSelection: true,
        cursorBlink: useStore.getState().cursorBlink,
        // Nerd Fonts first so yazi/btop/lazydocker glyphs render (fall back to a
        // plain monospace for the text if none are installed).
        fontFamily:
          '"MesloLGS NF", "JetBrainsMono Nerd Font", "JetBrainsMonoNL Nerd Font", "Hack Nerd Font", "FiraCode Nerd Font", "CaskaydiaCove Nerd Font", "Symbols Nerd Font Mono", "Symbols Nerd Font", ui-monospace, "SF Mono", Menlo, Monaco, monospace',
        fontSize: useStore.getState().fontSize,
        lineHeight: snappedLineHeight(useStore.getState().fontSize),
        // tmux keeps the real history on the remote side; a deep local buffer
        // only multiplies memory per tile (each line is a typed-array row).
        scrollback: 3000,
        theme: terminalPalette(themeRef.current, useStore.getState().semiTransparent, useStore.getState().grayscale),
        // OSC 8 hyperlinks (agents print these) follow the same rule as plain URLs.
        linkHandler: { activate: openTerminalLink },
      });
      termRef.current = term;

      const reportError = (message: string) => notify({
        category: "terminal", title: "Terminal needs attention", body: message,
        dedupeKey: `terminal-error:${tileId}:${message}`, target: { tileId },
      });
      // A double-clicked URL that wraps onto later rows would copy with the
      // line breaks and indents between its rows; while that exact selection
      // stands, copies use the joined URL instead. Any other selection copies
      // with the rows a program wrapped joined back into their lines.
      let selectedLink: { raw: string; text: string } | undefined;
      const selectionText = () => {
        const raw = term.getSelection();
        if (selectedLink && raw === selectedLink.raw) return selectedLink.text;
        return raw ? joinedSelection(term) ?? raw : raw;
      };
      const copySelection = () => {
        const selected = selectionText();
        if (!selected) return;
        void copyToClipboard(selected).then((ok) => {
          if (!ok && !disposed) reportError("Clipboard access failed. Use the keyboard copy shortcut to retry.");
        });
      };
      // True while the current selection already covers the whole buffer, so
      // opening the menu shows Select all disabled instead of re-selecting
      // (and re-copying) everything on a repeat click.
      const isFullySelected = () => {
        const selected = term.getSelection();
        if (!selected) return false;
        try {
          const buffer = term.buffer.active;
          const parts: string[] = [];
          for (let row = 0; row < buffer.length; row++) {
            const line = buffer.getLine(row);
            if (!line) continue;
            const text = line.translateToString(true);
            if (row > 0 && line.isWrapped && parts.length) parts[parts.length - 1] += text;
            else parts.push(text);
          }
          const full = parts.join("\n").replace(/\s+$/, "");
          return full.length > 0 && selected.replace(/\s+$/, "") === full;
        } catch {
          return false;
        }
      };
      const unregisterMenu = registerContextMenu(container, () => [
        { label: "Copy text", icon: Copy, disabled: !term.hasSelection(), run: async () => {
          if (!await copyToClipboard(selectionText())) throw new Error("Clipboard access failed. Try the keyboard copy shortcut.");
        } },
        { label: "Paste text or image", icon: ClipboardPaste, run: () => clipboardPaste(term.textarea ?? container) },
        { label: "Select all", icon: TextSelect, disabled: isFullySelected(), run: () => { term.selectAll(); if (useStore.getState().copyOnSelect) copySelection(); term.focus(); } },
        { label: "Clear selection", icon: Eraser, disabled: !term.hasSelection(), run: () => term.clearSelection() },
      ]);
      let pointerSelecting = false;
      let selectionChanged = false;
      const selectionListener = term.onSelectionChange(() => {
        if (pointerSelecting) selectionChanged = true;
      });
      // Native copy events write to the local clipboard even for SSH terminals.
      const onCopy = (event: ClipboardEvent) => {
        if (!term.hasSelection() || !event.clipboardData) return;
        event.clipboardData.setData("text/plain", selectionText());
        event.preventDefault();
        event.stopPropagation();
      };
      container.addEventListener("copy", onCopy, true);
      // Let the terminal own drag, word and line selection. Copy only selections
      // made during a pointer gesture, never selection changes from terminal output,
      // and only with Copy on select turned on in Settings > Terminal.
      const selectDown = (event: MouseEvent) => {
        pointerSelecting = event.button === 0;
        selectionChanged = false;
      };
      const selectUp = () => {
        if (pointerSelecting && selectionChanged && useStore.getState().copyOnSelect) copySelection();
        pointerSelecting = false;
      };
      container.addEventListener("mousedown", selectDown, true);
      // Bubble after the terminal finalizes its selection on document mouseup.
      window.addEventListener("mouseup", selectUp);
      const disposeMouseSelection = installMouseSelection(container, term, (link) => { selectedLink = { raw: term.getSelection(), text: link.text }; });

      term.attachCustomKeyEventHandler((event) => {
        if (event.type !== "keydown") return true;
        // Cmd+F everywhere, Ctrl+F outside macOS (there it belongs to TUIs).
        const find = event.key.toLowerCase() === "f" && !event.altKey && !event.shiftKey &&
          (event.metaKey || (event.ctrlKey && !IS_MAC));
        if (find) {
          event.preventDefault();
          if (findOpenRef.current) findInputRef.current?.focus();
          else {
            const seed = selectionText().split("\n")[0]?.slice(0, 200) ?? "";
            setFindQuery(seed);
            setFindMiss(false);
            setFindOpen(true);
            window.setTimeout(() => {
              const input = findInputRef.current;
              if (input) {
                input.focus();
                input.select();
              }
            }, 0);
          }
          return false;
        }
        const copy = event.key.toLowerCase() === "c" && !event.altKey &&
          ((event.metaKey && !event.ctrlKey) || (event.ctrlKey && event.shiftKey));
        if (!copy) return true;
        event.preventDefault();
        copySelection();
        return false;
      });

      // OSC 52 clipboard passthrough: when tmux (set-clipboard on) or a TUI app
      // like nvim yanks, it emits OSC 52 with the copied text - mirror it to the
      // OS clipboard so copying from inside a mouse-grabbing app works over SSH.
      // Off by default: terminal output is untrusted, and a silent clipboard
      // overwrite is a paste-jacking vector (a crafted file `cat`ed in a tile
      // could plant a command that runs on the next paste). Opt in via Settings.
      term.parser.registerOscHandler(52, (data) => {
        if (!useStore.getState().osc52Clipboard) return true;
        const semi = data.indexOf(";");
        if (semi < 0) return true;
        // Only the clipboard selection ("c", or unspecified); ignore primary/cut buffers.
        const sel = data.slice(0, semi);
        if (sel && !sel.includes("c")) return true;
        const payload = data.slice(semi + 1);
        if (!payload || payload === "?") return true; // read/query - ignore
        if (payload.length > 16 * 1024) return true; // yanks are small; refuse bulk payloads
        try {
          const bin = atob(payload);
          const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
          // Strip control characters (keep tab/newline) so a planted escape
          // sequence cannot ride along into whatever the clipboard is pasted into.
          const text = new TextDecoder().decode(bytes).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "");
          void copyToClipboard(text).then((ok) => {
            if (!ok && !disposed) reportError("Clipboard access failed.");
          });
        } catch {
          /* malformed base64 - ignore */
        }
        return true;
      });

      const fit = new FitAddon();
      fitRef.current = fit;
      term.loadAddon(fit);
      const search = new SearchAddon();
      searchRef.current = search;
      term.loadAddon(search);
      const searchResults = search.onDidChangeResults(({ resultIndex, resultCount }) => {
        if (!disposed) setFindCount(resultIndex < 0 ? null : { index: resultIndex, total: resultCount });
      });
      const linkProvider = registerTerminalLinks(term, (event, text, kind) => {
        if (kind === "path") revealTerminalPath(event, text, host, reportError);
        else openTerminalLink(event, text);
      });
      term.loadAddon(new Unicode11Addon());
      term.unicode.activeVersion = "11";

      term.open(container);
      const composition = createDictationComposition(term);
      compositionRef.current = composition;
      const cancelDictationInput = () => {
        composition.clear();
        if (useDictation.getState().recording?.tileId === tileId) void useDictation.getState().cancel();
      };
      const manualKey = term.onKey(cancelDictationInput);
      container.addEventListener("beforeinput", cancelDictationInput, true);
      container.addEventListener("compositionstart", cancelDictationInput, true);
      const focusMoved = (event: FocusEvent) => {
        if (container.contains(event.target as Node)) { composition.suspend(false); return; }
        composition.suspend(true);
        const recording = useDictation.getState().recording;
        if (document.hasFocus() && recording?.tileId === tileId && recording.phase !== "loading") cancelDictationInput();
      };
      const windowBlur = () => composition.suspend(true);
      const windowFocus = () => composition.suspend(!activeRef.current);
      document.addEventListener("focusin", focusMoved);
      window.addEventListener("blur", windowBlur);
      window.addEventListener("focus", windowFocus);
      term.element?.style.setProperty("--pzza-cell-background-opacity", String(
        useStore.getState().semiTransparent ? useStore.getState().transparencyOptions.surfaceOpacity / 100 : 1,
      ));
      let webgl: WebglAddon | null = null;
      // This tile's turn in the GPU queue (see webglWaiters): taken only while
      // it is still on screen in a visible window.
      const takeFreedSlot = () => {
        if (disposed || webgl || !tileVisible || document.visibilityState !== "visible") return false;
        acquireRenderer();
        return webgl !== null;
      };
      const releaseRenderer = () => {
        if (!webgl) return;
        const renderer = webgl;
        webgl = null;
        liveWebglTerminals--;
        try { renderer.dispose(); } catch { /* Context may already be lost. */ }
        grantWebglSlots();
      };
      const acquireRenderer = () => {
        if (webgl) return;
        if (liveWebglTerminals >= MAX_WEBGL_TERMINALS) {
          // Full: a tile on screen waits for the next free renderer.
          if (tileVisible && document.visibilityState === "visible") webglWaiters.add(takeFreedSlot);
          return;
        }
        webglWaiters.delete(takeFreedSlot);
        const renderer = new WebglAddon();
        try {
          term.loadAddon(renderer);
          webgl = renderer;
          liveWebglTerminals++;
          renderer.onContextLoss(() => {
            releaseRenderer();
            term.refresh(0, term.rows - 1);
          });
        } catch {
          try { renderer.dispose(); } catch { /* DOM rendering remains available. */ }
        }
      };
      // The renderer follows visibility directly: acquire the moment the tile
      // is seen, release exactly at suspend time. No separate timer, so a
      // stale timeout can never strip a visible tile's renderer mid-paint.
      // A visible tile always asks for a GPU renderer. A tile just outside the
      // view (see tileNear) warms one up ahead of a scroll, but only while slots
      // remain free for the tiles on screen.
      const updateRendererVisibility = () => {
        if (document.visibilityState !== "visible") return;
        if (tileVisible) acquireRenderer();
        else if (tileNear && liveWebglTerminals < MAX_WEBGL_TERMINALS - PREWARM_HEADROOM) acquireRenderer();
      };

      // Resize veil helpers: "fade" covers the short redraw RTT of an
      // ordinary resize; snap fits use "hold" until their redraw is parsed.
      // Never on first paint, never sticky (a timer always lifts it).
      let veilTimer: ReturnType<typeof setTimeout> | undefined;
      let fittedOnce = false;
      // Last fitted box size (snap detection) and pending snap cover. Declared
      // up here because safeFit runs synchronously at mount, before the code
      // below is reached - a later `let` would throw a TDZ error and kill init.
      let lastFitPx: { w: number; h: number } | null = null;
      let coverPending = false;
      let coverShown = false;
      let coverSafetyTimer: ReturnType<typeof setTimeout> | undefined;
      const veilForResize = () => {
        if (!fittedOnce) return;
        setVeilMode("fade");
        clearTimeout(veilTimer);
        veilTimer = setTimeout(() => setVeilMode("off"), 220);
      };
      const safeFit = () => {
        if (!container.getClientRects().length || container.clientWidth === 0 || container.clientHeight === 0) return;
        // Compute the target size WITHOUT resizing first (fit.fit() would resize to
        // its own row count, then our correction would resize again - that R -> R-1
        // -> R churn spams SIGWINCH and desyncs cols/rows with tmux, corrupting the
        // prompt). Instead propose, correct against the real cell height, and do a
        // single resize only when the size actually changed - so repeat calls with
        // an already-correct size are no-ops and nothing thrashes.
        let dims: { cols: number; rows: number } | undefined;
        try {
          dims = fit.proposeDimensions();
        } catch {
          /* not measurable yet */
          return;
        }
        if (
          !dims ||
          !Number.isFinite(dims.cols) ||
          !Number.isFinite(dims.rows) ||
          dims.cols < 1 ||
          dims.rows < 1
        ) {
          return;
        }
        let rows = dims.rows;
        // FitAddon can over-count by a row, leaving the last line clipped by the
        // tile's rounded overflow. Trim to what the real rendered cell height fits.
        const screen = container.querySelector(".xterm-screen") as HTMLElement | null;
        if (screen && term.rows > 0) {
          const cellH = screen.offsetHeight / term.rows;
          if (cellH > 0) {
            const cs = getComputedStyle(container);
            const avail =
              container.clientHeight -
              parseFloat(cs.paddingTop || "0") -
              parseFloat(cs.paddingBottom || "0");
            rows = Math.max(1, Math.min(rows, Math.floor((avail + 0.5) / cellH)));
          }
        }
        if (dims.cols !== term.cols || rows !== term.rows) {
          // Snap detection: the box jumped far past its last fitted size
          // (fullscreen, workspace return). Fit immediately, hold the cover
          // until this exact size's redraw is parsed, with a bounded fallback
          // so it can never stick. Ordinary resizes just get the short veil.
          const boxW = container.clientWidth;
          const boxH = container.clientHeight;
          const snap = lastFitPx !== null && boxW > 0 && boxH > 0 &&
            (boxW * boxH > lastFitPx.w * lastFitPx.h * 1.35 ||
              boxW * boxH * 1.35 < lastFitPx.w * lastFitPx.h);
          if (snap) {
            // Always cover a snap with the terminal-tinted blur: consistent
            // look on every transition, lifted by the first parsed bytes.
            coverPending = true;
            coverShown = true;
            clearTimeout(coverSafetyTimer);
            coverSafetyTimer = setTimeout(() => dropCover(true), 3000);
            setVeilMode("hold");
          } else {
            veilForResize();
          }
          term.resize(dims.cols, rows);
          lastFitPx = { w: boxW, h: boxH };
        } else {
          // Same size but we just became measurable again (e.g. shown after a
          // workspace switch): repaint so a kept-alive tile is never left blank.
          term.refresh(0, term.rows - 1);
        }
        fittedOnce = true;
      };
      safeFitRef.current = safeFit;
      safeFit();

      let disposed = false;
      let tauriId: number | null = null;
      let ws: WsPtyHandle | null = null;
      // A fullscreen transition (native macOS fullscreen or a maximized tile)
      // resizes through every intermediate size on the way to the final one.
      // Coalesce those bursts into one fit per frame: each fit reflows the
      // whole scrollback buffer, so running it more than once per frame is
      // pure CPU burn across every mounted tile.
      let fitRaf = 0;
      // Snap cover: the box snaps instantly on fullscreen/workspace changes
      // (no gradual animation to track), so the only honest transition is:
      // fit immediately, hold a steady veil until the settled-size redraw is
      // parsed, then fade to crisp. No frozen-small phase, no garbage phase.
      // (coverPending/coverSafetyTimer/lastFitPx live with the veil helpers
      // above: safeFit runs synchronously at mount, before this point.)
      // Drop a pending snap cover: fade the hold veil when it is showing,
      // vanish silently when the redraw beat it. Never sticks: every arm has
      // a bounded fallback.
      const dropCover = (announce: boolean) => {
        if (!coverPending) return;
        coverPending = false;
        clearTimeout(coverSafetyTimer);
        if (announce && coverShown) {
          coverShown = false;
          setVeilMode("fade");
          clearTimeout(veilTimer);
          veilTimer = setTimeout(() => setVeilMode("off"), 230);
        } else {
          coverShown = false;
        }
      };
      const scheduleFit = () => {
        // A tile drag preview reflows the grid on every hover; fit once it ends.
        if (fitRaf || disposed || layoutPreviewActive()) return;
        fitRaf = requestAnimationFrame(() => {
          fitRaf = 0;
          if (!disposed) safeFit();
        });
      };
      // The terminal itself resizes live, but the backend notice is debounced:
      // every intermediate SIGWINCH makes tmux answer with a full redraw whose
      // output we then have to parse, and that storm is the sustained CPU
      // spike. Debounced, tmux redraws once, at the size we settle on.
      let ptyResizeTimer: ReturnType<typeof setTimeout> | undefined;
      let lastWrite = Promise.resolve();
      let previewDispose: (() => void) | null = null;
      let gotData = false;
      const liveOutput = liveOutputReporter(host, name, win);
      // Current tiles attach to persistent tmux sessions rather than owning their commands.
      const notificationSignals = createTerminalSignals(tileId, (notification) => {
        // An approval prompt on screen has its own, richer notice.
        if (notification.event === "terminal-bell" && hasPendingPermission(tileId)) return;
        const state = useStore.getState();
        const tile = sessionTileById(state.tiles, tileId);
        const label = sessionDisplayName(tile ?? { id: tileId, name, session: name, host, window: win }, state.tileTitles)
          .replace(/[\x00-\x1f\x7f-\x9f]/g, "").slice(0, 100);
        const device = noticeDeviceFor(state.devices, tile?.host ?? host);
        // A bell says nothing by itself; who rang it does.
        const agent = notification.event === "terminal-bell" ? runningAgent(name, win, host) : undefined;
        const title = agent && notification.title === BELL_TITLE
          ? `${sessionAgent(agent)?.label ?? "The agent"} ${asksUser(notification.body) ? "is asking you" : "is waiting for you"}`
          : notification.title;
        const noticeId = notify({ ...notification, title, agent, source: label || "Terminal", device, body: notification.body });
        if (notification.event === "terminal-bell") agentSignalled(tileId, noticeId);
      }, {
        attachment: true,
        isFocused: () => document.hasFocus() && container.contains(document.activeElement),
        // Preserve wrap-boundary spaces and limit reads to visible columns;
        // buffer lines can retain cells beyond the width after a resize.
        cursorRow: () => {
          try {
            const buffer = term.buffer.active;
            return buffer.baseY + buffer.cursorY;
          } catch {
            return null;
          }
        },
        readRow: (row) => {
          try {
            const text = term.buffer.active.getLine(row)?.translateToString(false, 0, term.cols).replace(/[\x00-\x1f\x7f-\x9f]/g, "");
            return text?.trim() ? text : null;
          } catch {
            return null;
          }
        },
        isWrappedRow: (row) => term.buffer.active.getLine(row)?.isWrapped ?? false,
        lastRow: () => term.buffer.active.length - 1,
      });
      const bellListener = term.onBell(() => notificationSignals.bell());
      // The capture behind terminal notifications scans up to 80 buffer rows
      // with heavyweight regexes on every parsed write. While an agent streams,
      // that fires hundreds of times per second - and a fullscreen terminal
      // multiplies the bytes per redraw - pinning a core and heating the
      // machine. The bell and erase paths capture on demand, so this
      // speculative per-write refresh only needs to run at most once a second.
      let lastCaptureAt = 0;
      // While a semi-transparent tile draws (output, typing, scrolling), it is
      // flagged with data-drawing (and the root with data-any-drawing), so
      // open glass panels re-blur every frame: WebKit did not refresh their
      // blur where the WebGL canvas redrew. The flag drops shortly after
      // drawing does. A cursor blink alone is not drawing: it repaints just
      // the cursor row every 600ms with nothing written, which would keep the
      // 700ms flag set forever on an idle, focused tile.
      let drawingTimer: ReturnType<typeof setTimeout> | undefined;
      let wroteSinceRender = false;
      // Last render that counted as drawing. Renders only stamp this; the one
      // timer re-arms itself until 700ms have passed without drawing, so a
      // streaming tile does not touch the DOM or its timer on every frame.
      let drewAt = 0;
      let drawing = false;
      const DRAWING_HOLD_MS = 700;
      const stopDrawing = () => {
        clearTimeout(drawingTimer);
        drawingTimer = undefined;
        if (!drawing) return;
        drawing = false;
        delete container.dataset.drawing;
        tileDrawing(false);
      };
      const drawingElapsed = () => {
        const left = drewAt + DRAWING_HOLD_MS - performance.now();
        if (left > 0) { drawingTimer = setTimeout(drawingElapsed, left); return; }
        stopDrawing();
      };
      // Tile glass refresh (see .tile::before): every canvas render steps the
      // nudge in its own frame and again the frame after. Three values, so the
      // follow-up and the next render landing in one frame still change it.
      const tileElement = container.closest<HTMLElement>(".tile");
      const GLASS_NUDGES = ["0px", "0.01px", "0.02px"];
      let glassNudge = 0;
      let glassFollowUp = 0;
      const stepGlass = () => {
        glassNudge = (glassNudge + 1) % GLASS_NUDGES.length;
        tileElement?.style.setProperty("--tile-glass-nudge", GLASS_NUDGES[glassNudge]);
      };
      const refreshGlass = () => {
        stepGlass();
        cancelAnimationFrame(glassFollowUp);
        glassFollowUp = requestAnimationFrame(() => {
          glassFollowUp = 0;
          stepGlass();
        });
      };
      const drawingWriteListener = term.onWriteParsed(() => { wroteSinceRender = true; });
      const drawingListener = term.onRender(({ start, end }) => {
        const wrote = wroteSinceRender;
        wroteSinceRender = false;
        if (!useStore.getState().semiTransparent) return;
        // Cursor-only renders redraw canvas pixels too: they refresh the
        // glass, but do not count as drawing (that drives panel refreshes).
        refreshGlass();
        if (start === end && !wrote) return;
        drewAt = performance.now();
        if (!drawing) {
          drawing = true;
          container.dataset.drawing = "";
          tileDrawing(true);
        }
        if (drawingTimer === undefined) drawingTimer = setTimeout(drawingElapsed, DRAWING_HOLD_MS);
      });
      const outputCaptureListener = term.onWriteParsed(() => {
        const now = performance.now();
        if (now - lastCaptureAt < 1000) return;
        lastCaptureAt = now;
        notificationSignals.captureOutput();
      });
      // One transport batch can contain a complete response and its replacement.
      // Observe the buffer before erasure while leaving terminal parsing unchanged.
      // A redrawing TUI can erase many times a second, and each capture runs
      // the full 80-row scan. An erase within ERASE_CAPTURE_MS of the last
      // capture is skipped only when the rows that capture reads (the last 81
      // buffer rows, as captureOutput's recentOutput reads them) and the
      // cursor are unchanged, which would capture the very same text again;
      // any change is still captured before it is erased.
      const ERASE_CAPTURE_MS = 100;
      let eraseCapturedAt = -Infinity;
      let eraseCapturedRows: string | null = null;
      const captureRows = () => {
        const buffer = term.buffer.active;
        const last = buffer.length - 1;
        let rows = `${buffer.baseY + buffer.cursorY}`;
        for (let row = Math.max(0, last - 80); row <= last; row++) {
          const line = buffer.getLine(row);
          rows += `\n${line?.isWrapped ? "+" : "-"}${line?.translateToString(false, 0, term.cols) ?? ""}`;
        }
        return rows;
      };
      const eraseCaptureListeners = ["J"].map(final => term.parser.registerCsiHandler({ final }, () => {
        const now = performance.now();
        const rows = captureRows();
        if (now - eraseCapturedAt < ERASE_CAPTURE_MS && rows === eraseCapturedRows) return false;
        eraseCapturedAt = now;
        eraseCapturedRows = rows;
        notificationSignals.captureOutput(true);
        return false;
      }));
      // Typed input resets what the signals keep, so the next erase captures again.
      const signalInput = (text: string) => {
        eraseCapturedRows = null;
        noteSessionInput(name, text);
        liveOutput.input(text);
        notificationSignals.input(text);
      };
      // Cursor blink follows the user's setting alone. tmux shows the cursor
      // with the terminfo cnorm of xterm-256color, `CSI ? 12 l CSI ? 25 h`, on
      // nearly every redraw, and xterm.js turns blinking off for mode 12, so
      // the setting never took effect in any tmux tile. Programs still choose
      // the cursor shape (DECSCUSR); only its blinking stays the user's.
      const keepBlink = () => { if (term.options.cursorBlink !== useStore.getState().cursorBlink) term.options.cursorBlink = useStore.getState().cursorBlink; };
      const blinkMode = (params: (number | number[])[]) => params.includes(12);
      const blinkModeListeners = ["h", "l"].map(final => term.parser.registerCsiHandler({ prefix: "?", final }, (params) => {
        if (!blinkMode(params)) return false;
        // Mode 12 alone (cnorm's half) is consumed outright; combined with
        // other modes the default handler applies them, then blink is restored.
        if (params.length === 1) return true;
        queueMicrotask(keepBlink);
        return false;
      }));
      const cursorStyleListener = term.parser.registerCsiHandler({ intermediates: " ", final: "q" }, () => {
        queueMicrotask(keepBlink);
        return false;
      });
      const messageListener = term.parser.registerOscHandler(9, (data) => notificationSignals.osc9(data));
      const titledMessageListener = term.parser.registerOscHandler(777, (data) => notificationSignals.osc777(data));
      // The attach followed a session renamed elsewhere (see session-follow.js).
      // Only a hint: the app reads the new name from the device itself.
      const renamedListener = term.parser.registerOscHandler(RENAMED_OSC, (data) => {
        if (data === "renamed") window.dispatchEvent(new CustomEvent(SESSION_FOLLOWED_EVENT, { detail: { host: host ?? "" } }));
        return true;
      });

      // The bundled Nerd Font symbols load asynchronously. Because the @font-face
      // has a restricted unicode-range, we must ask for it with actual icon glyphs
      // or the browser decides it isn't needed and never fetches it. Once it's
      // loaded, rebuild the WebGL glyph atlas and repaint so file/type icons
      // render instead of tofu boxes.
      if (typeof document !== "undefined" && document.fonts) {
        // Sample glyphs from the Nerd Font blocks (file, folder, seti/devicons):
        // loading one BMP icon pulls the whole face, which then covers every icon.
        const iconSample = String.fromCodePoint(0xf15b, 0xf07b, 0xe5fb, 0xe702);
        document.fonts
          .load('16px "Symbols Nerd Font Mono"', iconSample)
          .catch(() => undefined)
          .then(() => {
            if (disposed) return;
            try {
              webgl?.clearTextureAtlas();
            } catch {
              /* canvas fallback */
            }
            term.refresh(0, term.rows - 1);
          });
      }

      // Status: producing output -> active (green blink), quiet -> idle (grey),
      // pty gone -> failed (red).
      // Output only stamps the time: "active" is reported once per burst and
      // the one idle timer re-arms itself until 2s pass without output, so a
      // streaming tile does not clear and restart a timer on every chunk.
      let idleTimer: ReturnType<typeof setTimeout> | undefined;
      let outputAt = 0;
      const ACTIVE_HOLD_MS = 2000;
      const idleElapsed = () => {
        const left = outputAt + ACTIVE_HOLD_MS - performance.now();
        if (left > 0) { idleTimer = setTimeout(idleElapsed, left); return; }
        idleTimer = undefined;
        onStatus?.("idle");
      };
      // Ends the current burst without reporting idle (the caller reports).
      const endActive = () => {
        clearTimeout(idleTimer);
        idleTimer = undefined;
      };
      const markActive = () => {
        outputAt = performance.now();
        if (idleTimer !== undefined) return;
        onStatus?.("active");
        idleTimer = setTimeout(idleElapsed, ACTIVE_HOLD_MS);
      };

      const raf = requestAnimationFrame(safeFit);
      const t1 = setTimeout(safeFit, 80);
      const t2 = setTimeout(safeFit, 250);

      let tileVisible = container.getClientRects().length > 0;
      // Within about one canvas height of the view: close enough that a scroll
      // will reach it, so it stays attached (or re-attaches) ahead of time
      // instead of reconnecting and repainting while it scrolls into view.
      let tileNear = tileVisible;
      // Hidden, it stays attached only while a notification needs it: its agent
      // waits on a prompt that can be answered there, or a reply is on its way.
      const heldAttached = () => tileHeld(tileId) || !!usePermissionPrompts.getState().pending[tileId];
      const keepAttached = () => (tileVisible || tileNear || heldAttached()) && document.visibilityState === "visible";
      const output = createOutputScheduler({
        write: (bytes, consumed) => term.write(bytes, () => {
          // First parsed bytes after a snap fit: fade the cover if it ever
          // showed, otherwise vanish silently (fast path: no effect at all).
          dropCover(true);
          consumed();
        }),
        delay: () => {
          if (!tileVisible || document.visibilityState !== "visible") return 250;
          if (!document.hasFocus()) return 100;
          return activeRef.current ? 0 : 50;
        },
      });
      flushOutputRef.current = output.flush;
      // Visible-only transport: while the tile is off-screen we DETACH the
      // tmux client instead of merely holding backpressure. A connected client
      // that stops consuming blocks the shared tmux server's event loop and
      // freezes every session on that box, including the fullscreen tile -
      // holding credit is what wedged v0.2.57. Detaching removes the client so
      // the server never waits on us; tmux keeps the session (and its
      // scrollback) alive and repaints fully on re-attach. Input only flows on
      // a live attachment; control calls on a suspended tile fail fast with a
      // reveal-first message instead of hanging.
      let suspendTimer: ReturnType<typeof setTimeout> | undefined;
      let transportSuspended = false;
      // Managed-chat tiles own an attachment-recovery loop; leave them alone.
      const canSuspend = !managedChat;
      // Stable per-tile resume offset: when a workspace returns, its tiles
      // re-attach spread over ~60-240ms instead of stampeding tmux with N
      // simultaneous full redraws. The active tile always resumes instantly.
      const resumeDelayFor = (id: string, isActive: boolean) => {
        if (isActive) return 0;
        let hash = 0;
        for (let index = 0; index < id.length; index++) hash = (hash * 31 + id.charCodeAt(index)) >>> 0;
        return 60 + (hash % 180);
      };
      let resumeTimer: ReturnType<typeof setTimeout> | undefined;
      const scheduleSuspendCheck = () => {
        clearTimeout(suspendTimer);
        clearTimeout(resumeTimer);
        if (disposed) return;
        if (keepAttached()) {
          if (transportSuspended && canSuspend) {
            // Resume is async: keep the suspended flag until the attach
            // actually starts, so a hide during the stagger window can't leave
            // the tile unattached and un-suspended.
            resumeTimer = setTimeout(() => {
              if (disposed || !transportSuspended) return;
              if (!keepAttached()) return;
              transportSuspended = false;
              updateRendererVisibility();
              // Re-attach: tmux repaints the whole pane, then fit + repaint.
              void attachTransport().catch((error: unknown) => transportFailed(error instanceof Error ? error.message : "Terminal attachment failed."));
            }, resumeDelayFor(tileId, activeRef.current === true));
          }
          output.flush();
          scheduleFit();
        } else if (canSuspend && !transportSuspended) {
          // Wait out scroll/workspace flicker so rapid gidip-gelme never
          // churns tmux attachments.
          suspendTimer = setTimeout(() => {
            if (disposed || transportSuspended) return;
            if (keepAttached()) return;
            transportSuspended = true;
            endActive();
            onStatus?.("idle");
            detachTransport();
            // Renderer leaves with the transport: one aligned teardown instead
            // of a second repaint from a release timer.
            releaseRenderer();
            // A hidden tile needs no cover: drop any pending one silently.
            coverPending = false;
            coverShown = false;
            clearTimeout(coverSafetyTimer);
            clearTimeout(veilTimer);
            setVeilMode("off");
          }, 1500);
        }
      };
      const writeOutput = (bytes: Uint8Array, consumed: () => void) => {
        if (disposed) return;
        markActive();
        liveOutput.output();
        output.push(bytes, consumed);
      };
      const reportObserved = (visible: boolean) => {
        liveOutput.setVisible(visible);
        try {
          useStore.getState().setTileObserved(tileId, visible);
        } catch { /* store unavailable in preview */ }
      };
      // Grid-reshape repaint (refreshNonce, below). `paintedBox` is the box
      // size whose paint is known good: tmux painted the whole pane at attach,
      // or a hard refresh ran at this size. A reshape that left this tile's box
      // as it was cannot have left stale cells, so it is skipped; so is a tile
      // off screen (checked again when it scrolls into view) or detached (its
      // re-attach repaints everything).
      let paintedBox: { w: number; h: number } | null = null;
      const markPainted = () => { paintedBox = { w: container.clientWidth, h: container.clientHeight }; };
      const boxPainted = () => paintedBox !== null && paintedBox.w === container.clientWidth && paintedBox.h === container.clientHeight;
      const hardRefresh = () => {
        if (disposed || transportSuspended || !tileVisible || !container.getClientRects().length || boxPainted()) return;
        safeFit();
        const { cols, rows } = term;
        // A fresh attach already earned a full tmux repaint on its own; the
        // extra nudge would only flash twice.
        const freshAttach = Date.now() - lastAttachAtRef.current < 2000;
        if (!freshAttach && rows > 1) {
          try {
            // A real size change makes the tmux server repaint the whole pane.
            term.resize(cols, rows - 1);
            term.resize(cols, rows);
          } catch {
            /* not attached */
          }
        }
        try {
          term.refresh(0, term.rows - 1);
        } catch {
          /* renderer not ready */
        }
        markPainted();
      };
      hardRefreshRef.current = hardRefresh;
      let visibleRefreshTimer: ReturnType<typeof setTimeout> | undefined;
      const visibilityObserver = new IntersectionObserver(([entry]) => {
        tileVisible = entry.isIntersecting;
        if (entry.isIntersecting) acquireRenderer();
        updateRendererVisibility();
        reportObserved(entry.isIntersecting);
        scheduleSuspendCheck();
        // Reshaped while off screen: repaint once it settles in view.
        clearTimeout(visibleRefreshTimer);
        if (entry.isIntersecting && paintedBox !== null && !boxPainted()) visibleRefreshTimer = setTimeout(hardRefresh, 130);
      });
      visibilityObserver.observe(container);
      // The canvas is the scroll container, so it must be the root: with the
      // viewport as root its clipping would cancel the margin.
      const nearRoot = container.closest<HTMLElement>(".canvas");
      const nearObserver = nearRoot ? new IntersectionObserver(([entry]) => {
        tileNear = entry.isIntersecting;
        updateRendererVisibility();
        scheduleSuspendCheck();
      }, { root: nearRoot, rootMargin: "100% 0px" }) : null;
      nearObserver?.observe(container);
      const onVisibilityChange = () => {
        updateRendererVisibility();
        scheduleSuspendCheck();
      };
      document.addEventListener("visibilitychange", onVisibilityChange);
      // Mounting already hidden (background workspace, hidden tile): arm the
      // suspend timer right away instead of streaming first.
      reportObserved(tileVisible);
      scheduleSuspendCheck();

      let exited = false;
      let connectionEpoch = 0;
      let attachmentReady = !managedChat;
      let pasteController = new AbortController();
      let unregisterDictation: (() => void) | undefined;
      let recovery: ReturnType<typeof createAttachmentRecovery> | undefined;
      // Every byte to the pane goes through this gate: once a wheel-up or drag
      // may have put the tmux pane in copy-mode (mouse on), the next typed
      // input first leaves the mode, so it reaches the program, not the mode.
      const paneTarget: PaneTarget = { host, session: name, window: win };
      const modeGate = createPaneModeGate({
        write: text => {
          if (HAS_TAURI) return tauriId === null ? Promise.reject(new Error("Terminal connection closed while sending input.")) : writePty(tauriId, text);
          return ws?.write(text) ? Promise.resolve() : Promise.reject(new Error("Terminal connection closed while sending input."));
        },
        leave: () => leavePaneMode(paneTarget),
      });
      modeGateRef.current = modeGate;
      const scrollOutputListener = term.onWriteParsed(() => { for (const listener of scrollActivity) listener("output"); });
      // The pane is checked once per attachment, on its first output: a pane
      // left in copy-mode (an app restart, another client) is found here.
      let probedEpoch = -1;
      const probePaneMode = (epoch: number) => {
        if (probedEpoch === epoch) return;
        probedEpoch = epoch;
        const generation = modeGate.generation();
        void paneInMode(paneTarget).then(inMode => {
          if (!disposed && epoch === connectionEpoch) modeGate.settle(generation, inMode);
        }, () => { /* Unknown: the next typed input leaves any mode first. */ });
      };
      const detachTransport = () => {
        connectionEpoch++;
        modeGate.reset(new Error("Terminal connection closed while sending input."));
        exited = true;
        attachmentReady = !managedChat;
        pasteController.abort();
        pasteController = new AbortController();
        cancelDictationInput();
        unregisterDictation?.();
        unregisterDictation = undefined;
        if (tauriId !== null) void killPty(tauriId).catch(() => {});
        tauriId = null;
        ws?.close();
        ws = null;
      };
      const transportFailed = (message: string, code?: number) => {
        if (disposed) return;
        endActive();
        onStatus?.("failed");
        if (recovery) recovery.failed(message);
        else {
          if (code !== undefined) notificationSignals.processExit(code);
          detachTransport();
          reportError(message);
        }
      };
      const attachTransport = async (signal?: AbortSignal) => {
        if (disposed || signal?.aborted) return;
        exited = false;
        const epoch = ++connectionEpoch;
        modeGate.mark();
        const current = () => !disposed && !signal?.aborted && epoch === connectionEpoch;
        const data = (bytes: Uint8Array, consumed: () => void) => {
          if (!current()) { consumed(); return; }
          probePaneMode(epoch);
          gotData = true;
          attachmentReady = true;
          recovery?.ready();
          writeOutput(bytes, consumed);
        };
        if (HAS_TAURI) {
          const spawned = { cols: term.cols, rows: term.rows };
          const id = await spawnPty({ cmd, args, cwd, ...spawned }, data, code => {
            if (current()) transportFailed("The terminal attachment closed.", code);
          });
          if (!current() || exited) { await killPty(id); return; }
          tauriId = id;
          // A fit that landed while the spawn was in flight (a workspace
          // return, a maximize, a reflowed grid) found no PTY to resize, so
          // tmux would keep drawing at the old size inside the larger tile.
          if (term.cols !== spawned.cols || term.rows !== spawned.rows) {
            void resizePty(id, term.cols, term.rows).catch(() => {});
          }
          lastAttachAtRef.current = Date.now();
          markPainted();
          unregisterDictation = registerDictationTarget(tileId, {
            focus: () => { if (current() && tauriId !== null) term.focus(); },
            preview: (status, activity) => { composition.suspend(!activeRef.current || !document.hasFocus()); composition.preview(status, activity); },
            clearPreview: composition.clear,
            // A prompt the watcher flagged, or one on screen it has not confirmed yet.
            awaitingApproval: () => hasPendingPermission(tileId) || detectPermissionPrompt(visibleScreen()) !== null,
            insert: async text => {
              if (!current() || tauriId === null || !attachmentReady) return false;
              const previousWrite = lastWrite;
              composition.beginConfirmedWrite(text);
              term.paste(separatedFromCaret(term.buffer.active, text));
              if (lastWrite === previousWrite) return false;
              await lastWrite;
              return true;
            },
          });
        } else {
          ws = openWsPty(name, term.cols, term.rows, cwd, data, message => {
            if (!current()) return;
            transportFailed(message);
            if (!managedChat && !gotData && !previewDispose) previewDispose = runBrowserPreview(term);
          }, () => { if (current()) transportFailed("The terminal attachment closed."); }, win, host, managedChat);
          lastAttachAtRef.current = Date.now();
          markPainted();
        }
      };
      const sendInput = (text: string) => {
        if (disposed || exited || !attachmentReady || (HAS_TAURI && tauriId === null)) return;
        signalInput(text);
        const epoch = connectionEpoch;
        lastWrite = modeGate.send(text, "keyboard");
        void lastWrite.catch((error: unknown) => {
          if (!disposed && epoch === connectionEpoch) transportFailed(error instanceof Error ? error.message : "Terminal input failed.");
        });
      };
      const inputListener = term.onData(sendInput);

      // Wheel steps for a program that reads the mouse go out batched, one
      // write per frame and paced by its redraws (see wheelBatcher). Only
      // while the reports are SGR, the encoding the batch is written in;
      // tmux asks for it whenever it reads the mouse.
      let sgrMouse = false;
      const sgrMode = (on: boolean) => (params: (number | number[])[]) => {
        if (params.includes(1006)) sgrMouse = on;
        return false;
      };
      const sgrOn = term.parser.registerCsiHandler({ prefix: "?", final: "h" }, sgrMode(true));
      const sgrOff = term.parser.registerCsiHandler({ prefix: "?", final: "l" }, sgrMode(false));
      const wheelBatcher = createWheelBatcher({
        send: sendInput,
        frame: callback => requestAnimationFrame(callback),
        cancelFrame: handle => cancelAnimationFrame(handle),
        setTimer: (callback, ms) => setTimeout(callback, ms),
        clearTimer: timer => clearTimeout(timer),
      });
      const wheelDrawListener = term.onWriteParsed(() => wheelBatcher.drew());
      // Fractions of a row a trackpad scrolled, carried to the next event as
      // the terminal itself does.
      let wheelRows = 0;
      term.attachCustomWheelEventHandler(event => {
        if (term.modes.mouseTrackingMode === "none" || !sgrMouse || event.deltaY === 0 || event.shiftKey) return true;
        const screen = container.querySelector<HTMLElement>(".xterm-screen");
        const box = screen?.getBoundingClientRect();
        if (!box || !box.width || !box.height) return true;
        const rowHeight = box.height / term.rows;
        let rows = event.deltaY;
        if (event.deltaMode === WheelEvent.DOM_DELTA_PIXEL) {
          wheelRows += event.deltaY / rowHeight;
          rows = Math.trunc(wheelRows);
          wheelRows -= rows;
        } else if (event.deltaMode === WheelEvent.DOM_DELTA_PAGE) {
          rows *= term.rows;
        }
        // Consumed either way: below a whole row nothing is reported yet.
        if (rows === 0) return false;
        // One step per event that crossed a row, as the terminal reported it.
        const column = Math.min(term.cols, Math.max(1, Math.floor((event.clientX - box.left) / (box.width / term.cols)) + 1));
        const row = Math.min(term.rows, Math.max(1, Math.floor((event.clientY - box.top) / rowHeight) + 1));
        const modifiers = (event.altKey ? 8 : 0) | (event.ctrlKey ? 16 : 0);
        wheelBatcher.step(rows < 0 ? -1 : 1, column, row, modifiers);
        return false;
      });
      // The scrollbar over a full-screen program: a step as the wheel sends it,
      // over the screen's middle, or the arrow key the terminal sends for a
      // program that does not read the mouse.
      programScrollRef.current = direction => {
        if (term.modes.mouseTrackingMode !== "none" && sgrMouse) {
          wheelBatcher.step(direction, Math.ceil(term.cols / 2), Math.ceil(term.rows / 2), 0);
        } else {
          sendInput(`\x1b${term.modes.applicationCursorKeysMode ? "O" : "["}${direction < 0 ? "A" : "B"}`);
        }
      };
      const transportResize = term.onResize(() => {
        if (exited || disposed) return;
        clearTimeout(ptyResizeTimer);
        ptyResizeTimer = setTimeout(() => {
          if (exited || disposed) return;
          // Read the live size at fire time so only the settled size is sent.
          if (tauriId !== null) void resizePty(tauriId, term.cols, term.rows).catch(() => {});
          else ws?.resize(term.cols, term.rows);
        }, 150);
      });
      if (managedChat) {
        recovery = createAttachmentRecovery({
          verify: signal => verifyQuickChat(host ?? "", managedChat.agent, managedChat.identity, signal),
          attach: attachTransport, detach: detachTransport,
          status: status => { if (!disposed) attachmentStatusRef.current?.(status); },
        });
        retryRef.current = recovery.retry;
        recovery.start();
      } else void attachTransport().catch((error: unknown) => transportFailed(error instanceof Error ? error.message : "Terminal attachment failed."));
      const cancelRecovery = () => recovery?.stop();
      window.addEventListener("pzza:quick-chat-cancel", cancelRecovery);
      let pasteQueue = Promise.resolve();
      const connected = () => !disposed && !exited && attachmentReady && (HAS_TAURI ? tauriId !== null : !!ws?.ready());
      const insert = async (text: string, guarded: boolean, epoch = connectionEpoch) => {
        if (transportSuspended) throw new Error("Terminal is paused while hidden. Reveal the tile before pasting.");
        if (!connected() || epoch !== connectionEpoch) throw new Error("Terminal is not connected to the same attachment. Retry after it connects.");
        if (guarded) validateTerminalPaste(text, term.modes.bracketedPasteMode);
        if (!text) return;
        cancelDictationInput();
        const previous = lastWrite;
        term.paste(text);
        if (lastWrite === previous) throw new Error("The terminal did not accept the pasted text.");
        await lastWrite;
      };
      const performPaste = async (clipboard: DataTransfer, guarded: boolean) => {
        const epoch = connectionEpoch;
        const signal = pasteController.signal;
        const images = Array.from(clipboard.items).filter(item => item.type.startsWith("image/")).map(item => item.getAsFile()).filter((file): file is File => file !== null);
        const text = clipboard.getData("text");
        if (guarded && images.length > 4) throw new Error("Paste at most four images at once.");
        if (!images.length) { await insert(text, guarded); return; }
        for (const image of images) {
          if (!connected()) throw new Error("Terminal disconnected before the image was pasted.");
          if (image.size > 20 * 1024 * 1024) throw new Error("Images must be 20 MB or smaller.");
          const target = HAS_TAURI ? host ?? "" : host;
          signal.throwIfAborted();
          const imagePath = await uploadPasteImage(image, target, signal);
          if (!imagePath.startsWith("/") || imagePath.length > 4096 || /[\x00-\x1f\x7f]/.test(imagePath)) throw new Error("The device returned an invalid image path.");
          // Paths are quoted and use the same bracketed-paste handling as text.
          await insert(shellQuotePaths([imagePath]), guarded, epoch);
        }
      };
      const enqueuePaste = (work: () => Promise<void>) => {
        const epoch = connectionEpoch;
        const signal = pasteController.signal;
        const task = pasteQueue.then(() => {
          signal.throwIfAborted();
          if (epoch !== connectionEpoch) throw new Error("The terminal connection changed before this paste.");
          return work();
        });
        pasteQueue = task.catch(() => {});
        return task;
      };
      const onPaste = (event: ClipboardEvent) => {
        const clipboard = event.clipboardData;
        if (!clipboard || (!clipboard.items.length && !clipboard.getData("text"))) return;
        event.preventDefault(); event.stopPropagation();
        cancelDictationInput();
        void enqueuePaste(() => performPaste(clipboard, false)).catch((error: unknown) => { if (!disposed) reportError(error instanceof Error ? error.message : "Paste failed."); });
      };
      container.addEventListener("paste", onPaste, true);
      const performDrop = async (drop: TerminalDrop) => {
        const epoch = connectionEpoch;
        const signal = pasteController.signal;
        if (!connected()) throw new Error("Connect this terminal before dropping files.");
        const native = "native" in drop ? drop.native : undefined;
        // On this Mac the paths are pasted as they are, folders included.
        if (native && HAS_TAURI && !host) {
          await insert(shellQuotePaths(native.paths), false, epoch);
          return;
        }
        if (native?.error) throw new Error(native.error);
        const files = "files" in drop ? drop.files : await readNativeDrop(drop.native, signal);
        validateDroppedFiles(files);
        signal.throwIfAborted();
        const uploaded = await uploadTerminalDrop(files, HAS_TAURI ? host ?? "" : host, signal);
        try {
          signal.throwIfAborted();
          await insert(shellQuotePaths(uploaded.paths), false, epoch);
        } catch (error: unknown) {
          try { await discardTerminalDrop(uploaded.id); }
          catch { reportError("The drop was not pasted, but its temporary copy could not be removed. Reconnect the device to clean it up."); }
          throw error;
        }
      };
      const unregisterDrop = registerTerminalDropTarget(container, drop => {
        cancelDictationInput();
        if (useStore.getState().tiles.some(tile => tile.id === tileId)) useStore.getState().setActive(tileId);
        term.focus();
        void enqueuePaste(() => performDrop(drop)).catch((error: unknown) => {
          if (!disposed) reportError(error instanceof Error ? error.message : "File drop failed.");
        }).finally(() => { if ("native" in drop) void releaseNativeDrop(drop.native).catch(() => {}); });
      });

      // Raw key input (Enter, control keys) for this attachment only.
      const sendRaw = async (value: string) => {
        if (transportSuspended) throw new Error("Terminal is paused while hidden. Reveal the tile before sending input.");
        if (!connected()) throw new Error("The terminal is disconnected.");
        signalInput(value);
        cancelDictationInput();
        await modeGate.send(value, "app");
      };

      // Coding-agent approval prompts on the visible screen (the bottom
      // `rows` lines of the active buffer, which is what tmux last drew).
      // Backgrounds are read on demand: some agents mark the highlighted
      // choice only with color.
      const visibleScreen = (): Screen => {
        const buffer = term.buffer.active;
        const top = buffer.baseY;
        const rows: string[] = [];
        for (let row = top; row < top + term.rows; row++) {
          rows.push(buffer.getLine(row)?.translateToString(true, 0, term.cols).replace(/[\x00-\x1f\x7f-\x9f]/g, "") ?? "");
        }
        // The cell at a string index of a visible row.
        const cellAt = (row: number, index: number) => {
          const line = buffer.getLine(top + row);
          if (!line) return undefined;
          let offset = 0;
          for (let column = 0; column < term.cols; column++) {
            const cell = line.getCell(column);
            if (!cell) return undefined;
            if (cell.getWidth() === 0) continue;
            if (offset >= index) return cell;
            offset += cell.getChars().length || 1;
          }
          return undefined;
        };
        const background = (row: number, index: number) => {
          const cell = cellAt(row, index);
          if (!cell) return undefined;
          return cell.isInverse() ? `inverse:${cell.getFgColorMode()}:${cell.getFgColor()}` : `${cell.getBgColorMode()}:${cell.getBgColor()}`;
        };
        const style = (row: number, index: number) => {
          const cell = cellAt(row, index);
          return cell ? `${cell.getFgColorMode()}:${cell.getFgColor()}:${cell.isBold() ? "bold" : ""}` : undefined;
        };
        return { rows, background, style, cols: term.cols };
      };
      // The visible screen after all output received so far has been parsed.
      const freshScreen = async (): Promise<Screen> => {
        output.flush();
        await new Promise<void>(resolve => term.write("", resolve));
        return visibleScreen();
      };
      // Whether an approval prompt shows right now: one the watcher flagged,
      // or one on a fresh read of the screen that it has not confirmed yet
      // (it waits to see a prompt twice before flagging it).
      const approvalShowing = async () => {
        if (hasPendingPermission(tileId)) return true;
        return detectPermissionPrompt(await freshScreen()) !== null;
      };
      // Broadcast: the text goes through the guarded paste path (no control
      // characters; line breaks only in bracketed paste mode, where an agent's
      // input box takes them as one message), then Enter is sent separately so
      // it submits. Queued with other pastes, in order. Both the paste and the
      // Enter wait on a fresh look at the screen: on an approval prompt, the
      // text would land in the prompt and Enter would take its highlighted
      // choice, usually Yes. Without `submit` the text is only pasted.
      const unregisterBroadcast = registerBroadcastTarget(tileId, (text, { submit = true, beforeSubmit } = {}) => enqueuePaste(async () => {
        if (/[\n\t]/.test(text) && !term.modes.bracketedPasteMode) throw new Error("This terminal takes one line at a time; a shell would run each line on its own.");
        validateTerminalPaste(text, term.modes.bracketedPasteMode);
        if (await approvalShowing()) throw new PendingApprovalError(BROADCAST_PENDING_APPROVAL);
        await insert(text, false);
        if (!submit) return;
        await beforeSubmit?.();
        if (await approvalShowing()) throw new PendingApprovalError(BROADCAST_APPROVAL_APPEARED);
        await sendRaw("\r");
      }), () => term.focus());
      const permissionWatcher = managedChat ? null : createPermissionWatcher(tileId, {
        screen: visibleScreen,
        freshScreen,
        // Queued behind pastes, so an answer never interleaves with one.
        send: value => enqueuePaste(() => sendRaw(value)),
        focused: () => document.hasFocus() && container.contains(document.activeElement),
        active: () => activeRef.current === true,
        foreground: fresh => paneForeground(host, name, win, fresh),
        // The tile's buffer holds only the screen (tmux draws on the
        // alternate screen), so rows above it come from tmux's history.
        paneLines: () => paneLines(paneTarget),
      });
      const permissionScanListener = permissionWatcher ? term.onWriteParsed(() => permissionWatcher.schedule()) : null;
      permissionWatcher?.schedule();
      const unregisterHold = registerHoldTarget(tileId, { recheck: scheduleSuspendCheck, ready: () => !transportSuspended && connected() });
      const unsubscribeWaiting = usePermissionPrompts.subscribe((state, previous) => {
        if (!!state.pending[tileId] !== !!previous.pending[tileId]) scheduleSuspendCheck();
      });
      // Quick Chat leaves approval prompts to the user, but its folder trust
      // prompt (Claude asks it in the home folder every launch) follows
      // Auto-trust folders like every other terminal. Output only arms a short
      // timer, so a busy chat reads its screen a few times a second at most.
      const chatTrust = managedChat ? createFolderTrustResponder({
        screen: visibleScreen,
        freshScreen,
        send: value => enqueuePaste(() => sendRaw(value)),
        foreground: fresh => paneForeground(host, name, win, fresh),
      }, { enabled: () => useStore.getState().autoTrustFolders }) : null;
      let chatTrustTimer: ReturnType<typeof setTimeout> | undefined;
      const chatTrustListener = chatTrust ? term.onWriteParsed(() => {
        chatTrustTimer ??= setTimeout(() => { chatTrustTimer = undefined; chatTrust.check(); }, 150);
      }) : null;
      const unsubscribeChatTrust = chatTrust ? useStore.subscribe((state, previous) => {
        if (state.autoTrustFolders && !previous.autoTrustFolders) chatTrust.check();
      }) : null;
      chatTrust?.check();

      // A dragged tile's ghost shows this terminal as it looks now. The WebGL
      // renderer keeps its pixels only for the frame it draws (no preserved
      // drawing buffer), so the canvases are copied in onRender, which runs in
      // that same frame right after drawing. A DOM renderer, or a terminal
      // that does not draw (hidden), is copied as it is after a short wait.
      const unregisterSnapshot = registerTileSnapshot(tileId, () => new Promise((resolve) => {
        const copy = () => {
          const images = new Map<HTMLCanvasElement, CanvasImageSource>();
          for (const canvas of container.querySelectorAll("canvas")) {
            const image = document.createElement("canvas");
            image.width = canvas.width;
            image.height = canvas.height;
            try { image.getContext("2d")?.drawImage(canvas, 0, 0); } catch { continue; }
            images.set(canvas, image);
          }
          return images;
        };
        let rendered: { dispose(): void } | null = null;
        const finish = () => {
          if (!rendered) return;
          rendered.dispose();
          rendered = null;
          window.clearTimeout(timeout);
          resolve(copy());
        };
        rendered = term.onRender(finish);
        const timeout = window.setTimeout(finish, SNAPSHOT_WAIT_MS);
        term.refresh(0, term.rows - 1);
      }));

      const unregisterControl = registerTerminalAppControl(tileId, createTerminalAppController({
        state: () => ({ connected: connected(), cols: term.cols, rows: term.rows, bufferLines: term.buffer.active.length, viewportY: term.buffer.active.viewportY, hasSelection: term.hasSelection(), bracketedPasteMode: term.modes.bracketedPasteMode }),
        lines: async () => {
          // A suspended (hidden-detached) tile reads from its last-known
          // buffer; it catches up from tmux on resume.
          output.flush();
          await new Promise<void>(resolve => term.write("", resolve));
          const lines: string[] = [];
          for (let row = 0; row < term.buffer.active.length; row++) {
            const line = term.buffer.active.getLine(row);
            if (!line) continue;
            const text = line.translateToString(true);
            if (line.isWrapped && lines.length) lines[lines.length - 1] += text;
            else lines.push(text);
          }
          return lines;
        },
        selection: () => selectionText(),
        paste: text => enqueuePaste(() => insert(text, true)),
        pasteClipboard: async () => { const data = await readClipboardData(); await enqueuePaste(() => performPaste(data, true)); },
        sendControl: value => enqueuePaste(() => sendRaw(value)),
        copy: async () => { if (!await copyToClipboard(selectionText())) throw new Error("Select terminal text and allow clipboard access before copying."); },
        selectAll: () => term.selectAll(), clearSelection: () => term.clearSelection(), clear: () => term.clear(),
        scroll: (target, lines) => { if (target === "top") term.scrollToTop(); else if (target === "bottom") term.scrollToBottom(); else term.scrollLines(lines); },
      }));

      // Search across all terminals: logical lines with their first buffer row,
      // and a reveal that scrolls to a match, selects it and marks every match
      // with the find decorations until the next keystroke in this terminal.
      let revealCleanup: { dispose(): void } | null = null;
      const unregisterSearch = registerSearchTarget(tileId, {
        lines: async () => {
          output.flush();
          await new Promise<void>(resolve => term.write("", resolve));
          const buffer = term.buffer.active;
          const lines: { text: string; row: number }[] = [];
          for (let row = 0; row < buffer.length; row++) {
            const line = buffer.getLine(row);
            if (!line) continue;
            // A row continued by the next keeps its trailing cells so offsets
            // in the joined line still map to columns.
            const text = line.translateToString(!buffer.getLine(row + 1)?.isWrapped);
            if (line.isWrapped && lines.length) lines[lines.length - 1].text += text;
            else lines.push({ text, row });
          }
          return lines;
        },
        cols: () => term.cols,
        reveal: ({ row, col, length, query, regex }) => {
          const search = searchRef.current;
          if (disposed || !search) return;
          revealCleanup?.dispose();
          term.scrollToLine(Math.max(0, row - Math.floor(term.rows / 2)));
          term.select(Math.min(col, Math.max(0, term.cols - 1)), row, length);
          // Incremental keeps the selected match active when it still matches.
          search.findNext(query, { regex, caseSensitive: false, incremental: true, decorations: FIND_DECORATIONS });
          revealCleanup = term.onData(() => {
            if (!findOpenRef.current) searchRef.current?.clearDecorations();
            revealCleanup?.dispose();
            revealCleanup = null;
          });
        },
      });

      // Focus the terminal on click so a following Cmd/Ctrl+V lands here even when
      // the tile was already active (the active effect only refocuses on change).
      const onMouseDown = () => { cancelDictationInput(); term.focus(); };
      container.addEventListener("mousedown", onMouseDown, true);

      // Only scroll the terminal you actually clicked into. When the tile is not
      // active, swallow the wheel before xterm sees it (capture phase) but don't
      // preventDefault, so the grid can still scroll normally underneath.
      const onWheel = (e: WheelEvent) => {
        if (!activeRef.current) { e.stopPropagation(); return; }
        for (const listener of scrollActivity) listener("wheel");
      };
      container.addEventListener("wheel", onWheel, { capture: true });

      const resizeObserver = new ResizeObserver(scheduleFit);
      resizeObserver.observe(container);
      // The scrollbar setting pads the terminal element: refit when it does.
      if (term.element) resizeObserver.observe(term.element);
      const unsubscribePreviewEnd = onLayoutPreviewEnd(scheduleFit);

      return () => {
        disposed = true;
        recovery?.stop();
        retryRef.current = null;
        searchResults.dispose();
        searchRef.current = null;
        window.removeEventListener("pzza:quick-chat-cancel", cancelRecovery);
        inputListener.dispose();
        wheelBatcher.dispose();
        programScrollRef.current = null;
        wheelDrawListener.dispose();
        sgrOn.dispose();
        sgrOff.dispose();
        modeGate.reset(new Error("The terminal closed before this input was sent."));
        modeGateRef.current = null;
        scrollOutputListener.dispose();
        transportResize.dispose();
        unregisterDrop();
        unregisterControl();
        unregisterSnapshot();
        unregisterSearch();
        unsubscribePreviewEnd();
        revealCleanup?.dispose();
        unregisterBroadcast();
        unregisterHold();
        unsubscribeWaiting();
        permissionScanListener?.dispose();
        permissionWatcher?.dispose();
        chatTrustListener?.dispose();
        clearTimeout(chatTrustTimer);
        unsubscribeChatTrust?.();
        chatTrust?.dispose();
        unregisterDictation?.();
        manualKey.dispose();
        container.removeEventListener("beforeinput", cancelDictationInput, true);
        container.removeEventListener("compositionstart", cancelDictationInput, true);
        document.removeEventListener("focusin", focusMoved);
        window.removeEventListener("blur", windowBlur);
        window.removeEventListener("focus", windowFocus);
        composition.dispose();
        compositionRef.current = null;
        container.removeEventListener("paste", onPaste, true);
        container.removeEventListener("copy", onCopy, true);
        container.removeEventListener("mousedown", selectDown, true);
        window.removeEventListener("mouseup", selectUp);
        selectionListener.dispose();
        disposeMouseSelection();
        linkProvider.dispose();
        unregisterMenu();
        container.removeEventListener("mousedown", onMouseDown, true);
        container.removeEventListener("wheel", onWheel, { capture: true });
        disposed = true;
        notificationSignals.dispose();
        bellListener.dispose();
        outputCaptureListener.dispose();
        drawingListener.dispose();
        drawingWriteListener.dispose();
        // Leaves the root drawing count too.
        stopDrawing();
        cancelAnimationFrame(glassFollowUp);
        tileElement?.style.removeProperty("--tile-glass-nudge");
        webglWaiters.delete(takeFreedSlot);
        eraseCaptureListeners.forEach(listener => listener.dispose());
        blinkModeListeners.forEach(listener => listener.dispose());
        cursorStyleListener.dispose();
        messageListener.dispose();
        titledMessageListener.dispose();
        renamedListener.dispose();
        pasteController.abort();
        cancelAnimationFrame(raf);
        cancelAnimationFrame(fitRaf);
        clearTimeout(t1);
        clearTimeout(t2);
        clearTimeout(ptyResizeTimer);
        clearTimeout(idleTimer);
        clearTimeout(suspendTimer);
        clearTimeout(resumeTimer);
        clearTimeout(veilTimer);
        clearTimeout(visibleRefreshTimer);
        hardRefreshRef.current = null;
        clearTimeout(coverSafetyTimer);
        liveOutput.setVisible(false);
        try {
          useStore.getState().clearTileObserved(tileId);
        } catch { /* store unavailable in preview */ }
        output.dispose();
        visibilityObserver.disconnect();
        nearObserver?.disconnect();
        document.removeEventListener("visibilitychange", onVisibilityChange);
        releaseRenderer();
        flushOutputRef.current = null;
        resizeObserver.disconnect();
        previewDispose?.();
        // Detach only - the remote tmux session keeps running.
        if (tauriId !== null) killPty(tauriId);
        ws?.close();
        term.dispose();
        termRef.current = null;
      };
    };
    queueMicrotask(() => { if (!cancelled) cleanup = initialize(); });
    return () => { cancelled = true; cleanup?.(); };
  }, []);

  useEffect(() => {
    if (retryToken > 0) retryRef.current?.();
  }, [retryToken]);

  // Keyed by value, so switching between themes with the same terminal colors
  // does not reset every terminal's glyph atlas.
  const palette = terminalPalette(theme, semiTransparent, grayscale);
  const paletteKey = JSON.stringify(palette);
  const cellOpacity = semiTransparent ? surfaceOpacity / 100 : 1;
  const minimumContrast = terminalMinimumContrast(theme);
  useEffect(() => {
    const term = termRef.current;
    if (term) {
      term.element?.style.setProperty("--pzza-cell-background-opacity", String(cellOpacity));
      // Theme assignment invalidates the WebGL background model as well as
      // glyph colors, so an opacity change repaints existing cells immediately.
      term.options.minimumContrastRatio = minimumContrast;
      term.options.theme = palette;
    }
  }, [paletteKey, cellOpacity, minimumContrast]);

  // Track active state for the wheel guard, and focus the terminal when it
  // becomes active (so keyboard tile shortcuts land input in the right pane).
  useEffect(() => {
    activeRef.current = active;
    if (active) {
      // Catch up on any output batched while this tile was in the background.
      flushOutputRef.current?.();
      termRef.current?.focus();
    } else {
      compositionRef.current?.clear();
      if (useDictation.getState().recording?.tileId === tileId) void useDictation.getState().cancel();
    }
  }, [active]);

  // Live font size / cursor changes from Settings, then refit so the PTY
  // dimensions follow the new cell size.
  useEffect(() => {
    const term = termRef.current;
    if (!term) return;
    term.options.fontSize = fontSize;
    term.options.lineHeight = snappedLineHeight(fontSize);
    term.options.cursorBlink = cursorBlink;
    try {
      fitRef.current?.fit();
    } catch {
      /* not measurable yet */
    }
  }, [fontSize, cursorBlink]);

  // When the grid is reshaped elsewhere (new session, workspace switch, layout
  // change), a resize can leave this kept-alive terminal with stale paint cells.
  // Re-fit, then nudge the row count so tmux does a full redraw that overwrites
  // every cell, and finally repaint xterm (hardRefresh in the session effect).
  // Only a visible tile whose box actually changed is refreshed; the second
  // pass catches a transition still moving at the first and does nothing once
  // the box has settled.
  useEffect(() => {
    if (refreshNonce === 0) return;
    const t1 = setTimeout(() => hardRefreshRef.current?.(), 130);
    const t2 = setTimeout(() => hardRefreshRef.current?.(), 340);
    return () => {
      clearTimeout(t1);
      clearTimeout(t2);
    };
  }, [refreshNonce]);

  // Veil tint: the terminal's own background at ~55% alpha, so the blur cover
  // matches opaque and semi-transparent terms alike. Falls back to the CSS
  // tint when the palette value is unexpected.
  let veilTint: string | undefined;
  try {
    const base = palette.background.replace("#", "").slice(0, 6);
    veilTint = /^[0-9a-fA-F]{6}$/.test(base) ? `#${base}8c` : undefined;
  } catch { veilTint = undefined; }

  return <div ref={containerRef} className={`term-surface${scrollbar ? " has-scrollbar" : ""}`}>
    {findOpen ? (
      <div className="term-find-bar" role="search">
        <input
          ref={findInputRef}
          className="term-find-input"
          value={findQuery}
          placeholder="Find"
          aria-label="Find in terminal"
          spellCheck={false}
          onChange={(event) => setFindQuery(event.target.value.slice(0, 200))}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              if (event.shiftKey) runFindPrevious();
              else runFindNext(false);
            } else if (event.key === "Escape") {
              event.preventDefault();
              closeFind();
            }
          }}
        />
        <button
          type="button"
          className={`tile-btn ${findCase ? "tile-btn-on" : ""}`}
          title={findCase ? "Case sensitive on" : "Case sensitive off"}
          aria-label={findCase ? "Case sensitive on" : "Case sensitive off"}
          aria-pressed={findCase}
          onClick={() => setFindCase((value) => !value)}
        >
          <span className="term-find-aa">Aa</span>
        </button>
        <button type="button" className="tile-btn" title="Previous match (Shift+Enter)" aria-label="Previous match" onClick={runFindPrevious}>
          <ChevronUp size={13} />
        </button>
        <button type="button" className="tile-btn" title="Next match (Enter)" aria-label="Next match" onClick={() => runFindNext(false)}>
          <ChevronDown size={13} />
        </button>
        <span className="term-find-count" role="status">
          {findMiss ? "No matches" : findCount ? `${findCount.index + 1} / ${findCount.total}` : ""}
        </span>
        <button type="button" className="tile-btn" title="Close find (Esc)" aria-label="Close find" onClick={closeFind}>
          <X size={13} />
        </button>
      </div>
    ) : null}
    {scrollbar ? <PaneScrollbar target={{ host, session: name, window: win }} activity={scrollActivity} gate={modeGateRef} program={programScrollRef} /> : null}
    {veilMode !== "off" ? (
      <div
        className={veilMode === "hold" ? "term-veil-hold" : "term-veil"}
        style={veilTint ? { background: veilTint } : undefined}
        aria-hidden="true"
      />
    ) : null}
  </div>;
}

// The terminal's session effect runs once per mount and reads cmd, args and
// onStatus from that first render, so a parent re-render (a tile drag preview,
// a status change elsewhere in the grid) that only brings a new args array with
// the same entries or a new onStatus closure changes nothing here and skips
// the render. Every other prop still re-renders on any change.
function sameTerminalProps(previous: Props, next: Props): boolean {
  for (const key of Object.keys({ ...previous, ...next }) as (keyof Props)[]) {
    if (key === "onStatus") continue;
    if (key === "args") {
      if (previous.args.length !== next.args.length || previous.args.some((value, index) => value !== next.args[index])) return false;
      continue;
    }
    if (!Object.is(previous[key], next[key])) return false;
  }
  return true;
}

export const Terminal = memo(TerminalView, sameTerminalProps);
