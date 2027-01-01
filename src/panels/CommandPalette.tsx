import { Fragment, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import {
  Activity, Bell, Blocks, CircleQuestionMark, Code2, Columns2, Columns3, Columns4, Container, Contrast, Copy, EthernetPort, EyeOff, FolderOpen, FolderSync, Gauge, GitCompare,
  HardDrive, Info, LayoutDashboard, LayoutGrid, Maximize2, MessageSquare, Mic, Minimize2, Minus, Monitor, Moon, Palette, Plus, Radio, RefreshCw, Rocket, Search,
  Server, Settings, Sparkles, SquareDashed, Sun, Type, ShieldCheck, Wand2, FileText, Folder, FolderInput, Pencil, RotateCcw, X, type LucideIcon,
} from "lucide-react";
import { TerminalIcon } from "../icons/TerminalIcon";
import { fileTilePath, isFileTile, isFolderTile, isSessionTile, tileFolder, useStore, FONT_SIZE } from "../state/store";
import { useSessionFolders } from "../state/sessionFolders";
import { NATIVE_OPEN_PANELS, openTerminalInFileTile, showOpenPanel } from "../openFiles";
import { useModalFocus } from "../ui/Modal";
import { LiveSessionIcon } from "../ui/LiveSessionIcon";
import { unreadTileIds, useNotifications } from "../state/notifications";
import { useShallow } from "zustand/react/shallow";
import { announceMenu } from "../ui/menuBus";
import { runLocalAppCommand } from "../appControl";
import { hasAppControlMenu, readAppControlRuntime } from "../appControlRuntime";
import { requestTileAction, type TileActionKind } from "../grid/tileActions";
import { editorOpen } from "../grid/pageAddress";
import { showTilePage } from "../grid/TilePage";
import { rankPalette, type Ranked as RankedRow } from "./paletteRank";
import { HELP_SECTIONS, helpLabel, helpPage } from "./helpTopics";
import { generalSections, securitySections } from "./settingsSections";
import { useDefaultEditor } from "../state/defaultEditor";
import { readRecentFolders } from "../folderShortcuts";
import { requestNewSession } from "../state/newSession";
import { DICTATION_SUPPORTED } from "../state/dictation";
import { confirmEditorDiscard } from "../editorChanges";
import { ALL_WORKSPACE_ID, tileInWorkspace, tileWorkspaceId, visibleWorkspaces } from "../workspaces";
import { useWorkspaceIconSet, workspaceIcon } from "../workspaceIcons";
import { AUTO_COLUMNS } from "../grid/autoLayout";
import { deviceForHost, deviceHost, deviceNameFor, hasRemoteDevice } from "../devices";
import { sessionDisplayName, sessionIcon, type IconType } from "../sessionMeta";
import { compactPath } from "../grid/compactPath";
import { PZZACODE_THEMES, themeById } from "../theme/themes";
import { SPACING_RANGE } from "../state/store";
import { HAS_TAURI } from "../tauriEnv";
import { altBadge, COMMAND_PALETTE_SHORTCUT, tileBadge, IS_MAC, NEW_SESSION_SHORTCUT, NEW_WORKSPACE_SHORTCUT } from "../shortcuts";
import { Bot, BotMessageSquare, FileSearch, Globe, History, ListPlus, MessagesSquare, Send, ListTodo, ListTree, MessageSquareText, TextSearch, Volume2, WrapText } from "lucide-react";
import { editorWraps, toggleEditorWrap, wrapKind } from "../grid/editorWrap";
import { CODE_PICKERS, openCodePicker, type CodePickerKind } from "../code/pickerBus";
import { BOT_SURFACES, TASK_SURFACES, WHATS_NEW_SURFACES } from "../lazySurfaces";
import { useBotsUi } from "../bots/botStore";
import { useCheckpointsUi } from "../checkpoints";
import { useAgentSessionsUi } from "../state/agentSessions";
import { showWhatsNew } from "../whatsNew/whatsNew";
import { whenLoaded } from "../lazySurface";
import { useTasksUi } from "../tasks/taskStore";
import { BOTS_SHORTCUT, TASKS_SHORTCUT } from "../shortcuts";
import { usePrompts } from "../state/prompts";
import { sendPromptToTile } from "../terminal/broadcast";
import { runningAgent } from "../ui/LiveSessionIcon";
import { openTerminalSearch } from "../terminal/terminalSearch";
import { SEARCH_TERMINALS_SHORTCUT } from "../shortcuts";

type GroupId = "sessions" | "workspaces" | "actions" | "folders" | "help";
const GROUPS: Record<GroupId, string> = { sessions: "Sessions", workspaces: "Workspaces", actions: "Actions", folders: "Recent folders", help: "Help" };
// With no query the most common jumps come first.
const RESTING_ORDER: GroupId[] = ["sessions", "workspaces", "actions", "folders", "help"];

interface PaletteItem {
  id: string;
  group: GroupId;
  icon: IconType | LucideIcon;
  label: string;
  detail?: string;
  shortcut?: string;
  /** A session's icon shows what runs in it and whether that works or rests. */
  live?: { session: string; window?: number; host?: string };
  /** The session has something for you that you have not seen. */
  waiting?: boolean;
  /** Extra words that find the row but are not shown. */
  keywords?: string;
  /** A longer text behind the row. It is found only by words it holds, as they are. */
  body?: string;
  run: () => unknown;
}

type Ranked = RankedRow<PaletteItem>;

// Labels in the same form as NEW_WORKSPACE_SHORTCUT: "⇧⌘N" on macOS, "Ctrl Shift N" elsewhere.
const cmdKey = (key: string) => (IS_MAC ? `⌘${key}` : `Ctrl ${key}`);
const shiftCmdKey = (key: string) => (IS_MAC ? `⇧⌘${key}` : `Ctrl Shift ${key}`);
const SETTINGS: { section: string; label: string; icon: LucideIcon; shortcut?: string; keywords?: string }[] = [
  { section: "general", label: "General", icon: Settings, shortcut: cmdKey(",") },
  { section: "notifications", label: "Notifications", icon: Bell },
  { section: "sounds", label: "Sounds", icon: Volume2, keywords: "audio volume mute silence effects" },
  { section: "quick-chat", label: "Quick Chat", icon: MessageSquare },
  { section: "devices", label: "All devices", icon: HardDrive, keywords: "devices machines add remove" },
  { section: "sync", label: "Project sync", icon: FolderSync, keywords: "devices projects repositories git clone" },
  { section: "live-stats", label: "Live stats", icon: Gauge, keywords: "devices meters cpu memory disk temperature polling refresh interval docker" },
  { section: "ports", label: "Port forwarding", icon: EthernetPort, keywords: "devices ports forward tunnel localhost" },
  { section: "remote", label: "Remote desktop", icon: Monitor, keywords: "devices rdp screen" },
  { section: "device-health", label: "This device's health", icon: Activity, keywords: "devices setup agent storage" },
  { section: "mcp", label: "Connections", icon: Blocks, keywords: "mcp integrations" },
  { section: "security", label: "Security", icon: ShieldCheck },
  { section: "help", label: "Help", icon: CircleQuestionMark, shortcut: shiftCmdKey("/") },
  { section: "about", label: "About", icon: Info },
];
const COLUMN_ICONS: Record<number, LucideIcon> = { 2: Columns2, 3: Columns3, 4: Columns4 };

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function grouped(ranked: Ranked[], query: string): { group: GroupId; rows: Ranked[] }[] {
  const byGroup = new Map<GroupId, Ranked[]>();
  for (const entry of ranked) byGroup.set(entry.item.group, [...(byGroup.get(entry.item.group) ?? []), entry]);
  if (!query.trim()) return RESTING_ORDER.filter(group => byGroup.has(group)).map(group => ({ group, rows: byGroup.get(group) ?? [] }));
  // Typed queries: groups and rows by their best match; stable for ties.
  return [...byGroup].map(([group, rows]) => ({ group, rows: [...rows].sort((a, b) => b.score - a.score) }))
    .sort((a, b) => b.rows[0].score - a.rows[0].score);
}

function Highlight({ text, positions }: { text: string; positions: number[] }): ReactNode {
  if (!positions.length) return text;
  const marks = new Set(positions);
  const parts: ReactNode[] = [];
  let run = "";
  let marked = false;
  const flush = (key: number) => { if (run) parts.push(marked ? <mark key={key}>{run}</mark> : <Fragment key={key}>{run}</Fragment>); run = ""; };
  for (let index = 0; index < text.length; index++) {
    const next = marks.has(index);
    if (next !== marked) { flush(index); marked = next; }
    run += text[index];
  }
  flush(text.length);
  return parts;
}

// Every row reuses an existing control path: app-control commands (with their
// confirmations), store actions, or the events the visible buttons dispatch.
function usePaletteItems(open: boolean): PaletteItem[] {
  const tiles = useStore(s => s.tiles);
  const tileTitles = useStore(s => s.tileTitles);
  const workspaces = useStore(s => s.workspaces);
  const activeWorkspaceId = useStore(s => s.activeWorkspaceId);
  const activeId = useStore(s => s.activeId);
  const sessionWs = useStore(s => s.sessionWs);
  const defaultWorkspaceId = useStore(s => s.defaultWorkspaceId);
  const showAllWorkspace = useStore(s => s.showAllWorkspace);
  const hiddenTiles = useStore(s => s.hiddenTiles);
  const devices = useStore(s => s.devices);
  const activeDevices = useStore(s => s.activeDevices);
  const sessionPaths = useSessionFolders();
  const tileCode = useStore(s => s.tileCode);
  const themeId = useStore(s => s.themeId);
  const semiTransparent = useStore(s => s.semiTransparent);
  const grayscale = useStore(s => s.grayscale);
  const spacing = useStore(s => s.spacing);
  const prompts = usePrompts(s => s.prompts);
  const columns = useStore(s => s.workspaceColumns[s.activeWorkspaceId] ?? s.defaultColumns);
  const iconSet = useWorkspaceIconSet();
  const unread = useNotifications(useShallow(unreadTileIds));
  return useMemo(() => {
    if (!open) return [];
    const command = (action: string, args: Record<string, unknown> = {}) => () => runLocalAppCommand(action, args);
    const assignment = { workspaces, sessionWs, defaultWorkspaceId };
    const workspaceOf = (tile: (typeof tiles)[number]) => tileWorkspaceId(assignment, tile);
    const workspaceName = (id: string) => workspaces.find(entry => entry.id === id)?.name ?? "";
    const visible = tiles.filter(tile => tileInWorkspace(assignment, activeWorkspaceId, tile) &&
      !hiddenTiles.includes(tile.id) && !(isSessionTile(tile) && tile.host && deviceForHost(devices, tile.host)?.disabled));
    const items: PaletteItem[] = [];

    // The ones waiting on you come first; the rest keep their order.
    const waits = (tile: (typeof tiles)[number]) => unread.includes(tile.id);
    for (const tile of [...tiles.filter(waits), ...tiles.filter(tile => !waits(tile))]) {
      const index = visible.indexOf(tile);
      const notes = [workspaceName(workspaceOf(tile)), isFileTile(tile) ? (isFolderTile(tile) ? "Folder" : "File") : deviceNameFor(devices, tile.host)];
      if (tile.id === activeId) notes.unshift("Active");
      if (hiddenTiles.includes(tile.id)) notes.push("Hidden");
      items.push({ id: `tile:${tile.id}`, group: "sessions", icon: isFileTile(tile) ? (isFolderTile(tile) ? Folder : FileText) : sessionIcon(tile.command), label: sessionDisplayName(tile, tileTitles), detail: notes.join(" · "), waiting: waits(tile),
        live: isFileTile(tile) ? undefined : { session: tile.session ?? tile.name, window: tile.window, host: tile.host },
        shortcut: index >= 0 && index < 9 ? tileBadge(index + 1) : undefined,
        keywords: isFileTile(tile) ? fileTilePath(tile) : `${tile.session ?? tile.name} ${tile.path ?? tile.cwd ?? ""}${waits(tile) ? " waiting needs you unread" : ""}`, run: command("focus_tile", { tileId: tile.id }) });
    }

    const counts = new Map<string, number>();
    for (const tile of tiles) counts.set(workspaceOf(tile), (counts.get(workspaceOf(tile)) ?? 0) + 1);
    const count = (n: number) => `${n} session${n === 1 ? "" : "s"}`;
    if (showAllWorkspace) items.push({ id: "ws:all", group: "workspaces", icon: LayoutGrid, label: "All", detail: [activeWorkspaceId === ALL_WORKSPACE_ID ? "Current" : null, count(tiles.filter(tile => tileInWorkspace(assignment, ALL_WORKSPACE_ID, tile)).length)].filter(Boolean).join(" · "),
      shortcut: altBadge(0), keywords: "every workspace", run: command("set_workspace", { workspaceId: ALL_WORKSPACE_ID }) });
    // The digits follow the tabs, so hidden workspaces have none (see WorkspaceTabs).
    const tabs = visibleWorkspaces(workspaces);
    for (const workspace of workspaces) items.push({ id: `ws:${workspace.id}`, group: "workspaces", icon: workspaceIcon(workspace.icon), label: workspace.name,
      detail: [workspace.id === activeWorkspaceId ? "Current" : null, workspace.hidden ? "Hidden" : null, count(counts.get(workspace.id) ?? 0)].filter(Boolean).join(" · "),
      shortcut: !workspace.hidden && tabs.indexOf(workspace) < 9 ? altBadge(tabs.indexOf(workspace) + 1) : undefined, run: command("set_workspace", { workspaceId: workspace.id }) });

    const action = (id: string, icon: IconType | LucideIcon, label: string, run: () => unknown, extra: Partial<PaletteItem> = {}) =>
      items.push({ id: `action:${id}`, group: "actions", icon, label, run, ...extra });
    action("new-session", Plus, "New session", command("navigate", { target: "new_session" }), { shortcut: NEW_SESSION_SHORTCUT.label, keywords: "create terminal split pane tab" });
    action("new-workspace", Plus, "New workspace", command("navigate", { target: "new_workspace" }), { shortcut: NEW_WORKSPACE_SHORTCUT.label, keywords: "create" });
    // The native macOS open panels, the same as File > Open File… and Open Folder….
    if (NATIVE_OPEN_PANELS) {
      action("open-file", FileText, "Open File…", () => showOpenPanel("file"), { shortcut: "⌘O", keywords: "open file finder editor" });
      action("open-folder", FolderOpen, "Open Folder…", () => showOpenPanel("folder"), { shortcut: "⌥⌘O", keywords: "open folder project directory finder editor tree" });
    }
    action("add-device", Server, "Add a device", command("navigate", { target: "setup" }), { keywords: "ssh remote machine agent install" });
    action("devices-hub", LayoutDashboard, "Open Devices hub", command("open_device_hub"), { keywords: "devices machines stats overview processes files" });
    action("device-monitor", Activity, "Device monitor", command("open_device_hub", { tab: "monitor" }), { keywords: "devices cpu memory disk network temperature live stats" });
    action("device-docker", Container, "Docker", command("open_device_hub", { tab: "docker" }), { keywords: "devices containers images volumes compose" });
    action("quick-chat", MessageSquare, "Open Quick Chat", command("open_quick_chat"), { keywords: "agent ask" });
    action("tasks", ListTodo, "Show tasks", () => whenLoaded(TASK_SURFACES, () => useTasksUi.getState().show()), { shortcut: TASKS_SHORTCUT.label, keywords: "board worktree agents review merge" });
    action("new-task", ListPlus, "New task", () => whenLoaded(TASK_SURFACES, () => useTasksUi.getState().show({ kind: "new" })), { keywords: "agent worktree best of n compare prompt" });
    action("bots", Bot, "Show bots", () => whenLoaded(BOT_SURFACES, () => useBotsUi.getState().show()), { shortcut: BOTS_SHORTCUT.label, keywords: "schedule cron repeat later automate agents jobs" });
    action("new-bot", BotMessageSquare, "New bot", () => whenLoaded(BOT_SURFACES, () => useBotsUi.getState().show({ kind: "new" })), { keywords: "create agent schedule automate" });
    action("bots-telegram", Send, "Bots on Telegram", () => whenLoaded(BOT_SURFACES, () => useBotsUi.getState().show({ kind: "telegram" })), { keywords: "connect phone chat message token" });

    const activeTile = tiles.find(tile => tile.id === activeId);
    action("agent-sessions", MessagesSquare, "Show agent sessions", () => useAgentSessionsUi.getState().show(activeTile && isSessionTile(activeTile) ? activeTile.id : null),
      { keywords: "past conversations history resume chats previous continue" });
    // A file or folder tile has only its tile actions and the way to a terminal.
    if (activeTile && isFileTile(activeTile)) {
      const name = sessionDisplayName(activeTile, tileTitles);
      const fullTileId = (readAppControlRuntime().canvas as { fullTileId?: string | null } | undefined)?.fullTileId ?? null;
      const maximized = fullTileId === activeTile.id;
      action("open-terminal", TerminalIcon, "Open terminal here", () => openTerminalInFileTile(activeTile.id), { detail: name, keywords: "session shell convert file folder" });
      action("maximize", maximized ? Minimize2 : Maximize2, maximized ? "Restore tile" : "Maximize tile", command("set_fullscreen", { tileId: activeTile.id, enabled: !maximized }), { detail: name, keywords: "full screen focus mode" });
      action("hide", EyeOff, "Hide tile", command("hide_tile", { tileId: activeTile.id }), { detail: name, keywords: "keep open" });
    }
    // The bar's own menus, while the bar shows them.
    const menu = (id: string, menuId: string, icon: LucideIcon, label: string, keywords: string) => {
      if (hasAppControlMenu(menuId)) action(id, icon, label, async () => {
        await runLocalAppCommand("open_menu", { menu: menuId, open: true });
        // Opened from the keyboard, so Tab walks the panel and not the terminal.
        requestAnimationFrame(() => [...document.querySelectorAll<HTMLElement>(".menu-panel")].find(panel => panel.getClientRects().length)?.focus({ preventScroll: true }));
      }, { keywords });
    };
    menu("usage", "usage", Gauge, "Show agent usage", "limits quota spend cost tokens accounts");
    menu("notifications", "notifications", Bell, "Show notifications", "notices alerts unread");
    menu("ports", "port_forwarding", EthernetPort, "Show ports", "forward tunnel localhost server");
    if (hasRemoteDevice(devices)) action("sync-projects", FolderSync, "Sync projects", () => { window.dispatchEvent(new Event("pzza:sync-projects")); }, { detail: "Asks first", keywords: "git repositories clone pull env devices" });
    const active = activeTile && isSessionTile(activeTile) ? activeTile : undefined;
    if (active) {
      const name = sessionDisplayName(active, tileTitles);
      const folder = tileFolder(active, sessionPaths);
      const fullTileId = (readAppControlRuntime().canvas as { fullTileId?: string | null } | undefined)?.fullTileId ?? null;
      const maximized = fullTileId === active.id;
      action("maximize", maximized ? Minimize2 : Maximize2, maximized ? "Restore tile" : "Maximize tile", command("set_fullscreen", { tileId: active.id, enabled: !maximized }), { detail: name, keywords: "full screen focus mode" });
      const codeShown = editorOpen(tileCode[active.id]);
      const pageShown = !!tileCode[active.id]?.open && !codeShown;
      action("editor", Code2, codeShown ? "Close code editor" : "Open code editor", codeShown
        ? async () => { if (await confirmEditorDiscard([active.id])) useStore.getState().toggleTileCode(active.id); }
        : command("open_editor", { tileId: active.id }), { detail: name, keywords: "files code panel" });
      action("page", Globe, pageShown ? "Close browser" : "Open browser", pageShown ? () => useStore.getState().closeTilePage(active.id) : () => showTilePage(active.id), { detail: name, keywords: "web page preview localhost port dev server site" });
      if (folder?.startsWith("/")) action("changes", GitCompare, "Show changes", async () => {
        await runLocalAppCommand("focus_tile", { tileId: active.id });
        useStore.getState().openTileChanges(active.id, folder);
      }, { detail: name, keywords: "git diff review" });
      if (folder?.startsWith("/")) action("checkpoints", History, "Show checkpoints", async () => {
        await runLocalAppCommand("focus_tile", { tileId: active.id });
        useCheckpointsUi.getState().open(active.id);
      }, { detail: name, keywords: "undo restore revert turn snapshot git timeline" });
      if (DICTATION_SUPPORTED) action("dictation", Mic, "Start dictation", command("start_dictation", { tileId: active.id }), { detail: name, keywords: "voice speech microphone" });
      action("duplicate", Copy, "Duplicate session", command("duplicate_tile", { tileId: active.id }), { detail: name, keywords: "clone copy" });
      action("hide", EyeOff, "Hide tile", command("hide_tile", { tileId: active.id }), { detail: name, keywords: "close keep running" });
      const tileAction = (kind: TileActionKind) => () => requestTileAction(active.id, kind);
      action("rename", Pencil, "Rename session", tileAction("rename"), { detail: name, keywords: "title name tile" });
      action("move", FolderInput, "Move or hand over", tileAction("move"), { detail: name, keywords: "workspace device agent account worktree session" });
      action("terminate", X, "Terminate session", tileAction("terminate"), { detail: name, keywords: "close end kill quit exit stop tile" });
      // Saved prompts go to the active tile's agent and are submitted.
      for (const prompt of prompts) action(`prompt-${prompt.id}`, MessageSquareText, `Prompt: ${prompt.name}`, () => sendPromptToTile(active.id, prompt.text),
        { detail: `Send to ${name}`, keywords: "saved prompt agent", body: prompt.text });
    }
    // The active tile's editor pickers, while that editor has a folder open.
    const editorCode = activeTile && (isFileTile(activeTile) || editorOpen(tileCode[activeTile.id])) ? tileCode[activeTile.id] : undefined;
    if (activeTile && editorCode?.root) {
      const name = sessionDisplayName(activeTile, tileTitles);
      const picker = (kind: CodePickerKind) => () => {
        if (!openCodePicker(activeTile.id, kind)) throw new Error("The editor is still loading. Try again in a moment.");
      };
      action("code-files", FileSearch, CODE_PICKERS.files.label, picker("files"), { detail: name, shortcut: CODE_PICKERS.files.shortcut, keywords: "quick open find file name editor" });
      action("code-search", TextSearch, CODE_PICKERS.search.label, picker("search"), { detail: name, shortcut: CODE_PICKERS.search.shortcut, keywords: "find in files project grep text editor" });
      const file = editorCode.path;
      if (file) action("code-wrap", WrapText, editorWraps(file) ? "Do not wrap long lines" : "Wrap long lines", () => toggleEditorWrap(file), { detail: wrapKind(file) === "prose" ? "Text files" : "Code files", keywords: "word wrap soft editor line break" });
      if (editorCode.path) action("code-symbols", ListTree, CODE_PICKERS.symbols.label, picker("symbols"), { detail: name, shortcut: CODE_PICKERS.symbols.shortcut, keywords: "outline function class method heading editor" });
    }
    action("search-terminals", TextSearch, "Search all terminals", openTerminalSearch, { shortcut: SEARCH_TERMINALS_SHORTCUT.label, keywords: "find scrollback output grep every tile" });
    const terminals = visible.filter(isSessionTile);
    if (terminals.length >= 2) action("broadcast", Radio, "Broadcast to visible tiles", async () => {
      const fullTileId = (readAppControlRuntime().canvas as { fullTileId?: string | null } | undefined)?.fullTileId;
      if (fullTileId) await runLocalAppCommand("set_fullscreen", { tileId: fullTileId, enabled: false });
      window.dispatchEvent(new Event("pzza:broadcast-visible"));
    }, { detail: `${terminals.length} tiles`, keywords: "send line all sessions select" });
    const agents = terminals.filter(tile => runningAgent(tile.session ?? tile.name, tile.window, tile.host) !== undefined);
    if (agents.length >= 2) action("broadcast-agents", Radio, "Broadcast to every agent", async () => {
      const fullTileId = (readAppControlRuntime().canvas as { fullTileId?: string | null } | undefined)?.fullTileId;
      if (fullTileId) await runLocalAppCommand("set_fullscreen", { tileId: fullTileId, enabled: false });
      window.dispatchEvent(new Event("pzza:broadcast-agents"));
    }, { detail: `${agents.length} agent tiles`, keywords: "send prompt all agents coding select multi" });

    action("auto-arrange", LayoutDashboard, "Auto arrange tiles", command("auto_arrange", { workspaceId: activeWorkspaceId }),
      { detail: columns === AUTO_COLUMNS ? "Fits the window · columns are auto" : "Fits the window, even rows", keywords: "layout grid reset sizes fit tidy balance columns" });
    for (const n of [2, 3, 4]) action(`columns-${n}`, COLUMN_ICONS[n], `Grid: ${n} columns`, command("set_columns", { columns: n }), { detail: n === columns ? "Current" : undefined, keywords: "layout width" });
    for (const theme of PZZACODE_THEMES) action(`theme-${theme.id}`, theme.appearance === "light" ? Sun : Moon, `Theme: ${theme.name}`, command("configure_appearance", { theme: theme.id }),
      { detail: theme.id === themeId ? "Current" : undefined, keywords: "appearance color mode" });
    // Every other theme is one search away in the theme list in Settings.
    action("themes", Palette, "Browse themes", command("open_settings", { section: "general", page: "appearance" }),
      { detail: `Current: ${themeById(themeId).name}`, keywords: "appearance color scheme dark light dracula nord solarized gruvbox catppuccin" });
    action("transparency", Sparkles, semiTransparent ? "Turn off transparency" : "Turn on transparency", command("configure_appearance", { semiTransparent: !semiTransparent }), { keywords: "appearance glass translucent window" });
    action("grayscale", Contrast, grayscale ? "Turn off grayscale" : "Turn on grayscale", command("configure_appearance", { grayscale: !grayscale }), { keywords: "appearance monochrome color" });
    action("spacing-joined", SquareDashed, "Spacing: join tiles", () => useStore.getState().setSpacing(SPACING_RANGE.joined), { detail: spacing === SPACING_RANGE.joined ? "Current" : undefined, keywords: "gap layout none" });
    action("spacing-default", SquareDashed, "Spacing: default", () => useStore.getState().setSpacing(SPACING_RANGE.default), { detail: spacing === SPACING_RANGE.default ? "Current" : `${SPACING_RANGE.default}px`, keywords: "gap layout" });
    action("font-up", Type, "Increase terminal font size", () => { const state = useStore.getState(); state.setFontSize(state.fontSize + 1); }, { shortcut: shiftCmdKey("="), keywords: "bigger zoom text" });
    action("font-down", Minus, "Decrease terminal font size", () => { const state = useStore.getState(); state.setFontSize(state.fontSize - 1); }, { shortcut: cmdKey("-"), keywords: "smaller zoom text" });
    action("font-reset", RotateCcw, "Reset terminal font size", () => useStore.getState().setFontSize(FONT_SIZE.default), { shortcut: cmdKey("0"), keywords: "default actual zoom text" });
    for (const entry of SETTINGS) action(`settings-${entry.section}`, entry.icon, `Settings: ${entry.label}`, command("open_settings", { section: entry.section }), { shortcut: entry.shortcut, keywords: ["preferences", entry.keywords].filter(Boolean).join(" ") });
    // Each device's own page under Settings > Devices.
    for (const device of devices) action(`settings-device-${device.id}`, HardDrive, `Settings: ${device.name}`, command("open_settings", { section: "devices", page: device.id }),
      { detail: device.disabled ? "Off" : undefined, keywords: `preferences device ${device.host}` });
    for (const page of generalSections) action(`settings-general-${page.id}`, page.id === "appearance" ? Palette : Settings, `Settings: ${page.label}`,
      command("open_settings", { section: "general", page: page.id }), { keywords: "preferences general" });
    // The default editor page is offered once Settings has seen the app can change default apps.
    for (const page of securitySections) if (page.id !== "editor" || useDefaultEditor.getState().status?.supported) action(`settings-security-${page.id}`, ShieldCheck, `Settings: Security · ${page.label}`,
      command("open_settings", { section: "security", page: page.id }), { keywords: "preferences security setup permissions" });
    action("tour", Wand2, "Start the tour", () => window.dispatchEvent(new Event("pzza:start-tour")), { keywords: "onboarding guide walkthrough" });
    action("whats-new", Sparkles, "Show what's new", () => whenLoaded(WHATS_NEW_SURFACES, showWhatsNew), { keywords: "release notes changelog update version" });
    action("setup", Rocket, "Run setup", () => window.dispatchEvent(new Event("pzza:start-setup")), { keywords: "permissions requirements install tmux onboarding" });
    action("refresh", RefreshCw, "Refresh sessions", command("refresh_sessions"), { keywords: "reload restart tmux" });
    if (HAS_TAURI) action("updates", RefreshCw, "Check for updates", command("check_updates"), { keywords: "upgrade version" });

    const seen = new Set<string>();
    const recents = readRecentFolders();
    for (const device of activeDevices) for (const path of recents[device.id] ?? []) {
      const key = `${device.id}\n${path}`;
      if (seen.has(key)) continue;
      seen.add(key);
      items.push({ id: `folder:${key}`, group: "folders", icon: FolderOpen, label: path.split("/").filter(Boolean).pop() ?? path, detail: `${compactPath(path)} · ${device.name}`,
        keywords: "new session start", run: () => requestNewSession(path, deviceHost(device)) });
    }

    for (const section of HELP_SECTIONS) for (const topic of section.topics) items.push({ id: `help:${topic}`, group: "help", icon: section.icon, label: helpLabel(topic),
      detail: section.label, keywords: `docs guide ${topic} ${helpPage(topic).title}`, run: command("open_help", { topic }) });
    return items;
  }, [open, tiles, tileTitles, unread, workspaces, activeWorkspaceId, activeId, sessionWs, defaultWorkspaceId, showAllWorkspace, hiddenTiles, devices, activeDevices, sessionPaths, tileCode, themeId, semiTransparent, grayscale, spacing, columns, prompts, iconSet]);
}

interface Props {
  open: boolean;
  onClose: () => void;
  onError: (message: string) => void;
}

export function CommandPalette({ open, onClose, onError }: Props) {
  const dialog = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const listId = useId();
  const [query, setQuery] = useState("");
  const [cursor, setCursor] = useState(0);
  // Reset while rendering the opening frame, so the first keystroke never
  // lands on the previous query.
  const [shown, setShown] = useState(open);
  if (shown !== open) {
    setShown(open);
    if (open) { setQuery(""); setCursor(0); }
  }
  useModalFocus(open, dialog, onClose, false, input);
  useEffect(() => { if (open) announceMenu("command-palette"); }, [open]);
  const items = usePaletteItems(open);
  const groups = useMemo(() => grouped(rankPalette(items, query), query), [items, query]);
  const rows = useMemo(() => groups.flatMap(group => group.rows), [groups]);
  const current = rows[Math.min(cursor, rows.length - 1)];
  useLayoutEffect(() => {
    if (!current) return;
    list.current?.querySelector(`[data-palette-id="${CSS.escape(current.item.id)}"]`)?.scrollIntoView({ block: "nearest" });
  }, [current]);
  if (!open) return null;

  const run = (entry: Ranked | undefined) => {
    if (!entry) return;
    onClose();
    // After the palette is gone, so focus lands where the action puts it.
    window.setTimeout(() => {
      try { void Promise.resolve(entry.item.run()).catch((error: unknown) => onError(message(error))); }
      catch (error) { onError(message(error)); }
    }, 0);
  };
  const move = (step: number) => { if (rows.length) setCursor(index => (Math.min(index, rows.length - 1) + step + rows.length) % rows.length); };
  const optionId = (entry: Ranked) => `${listId}-${rows.indexOf(entry)}`;

  return createPortal(
    <div className="modal-backdrop pzza-portal cmdk-backdrop" onMouseDown={event => { if (event.target === event.currentTarget) onClose(); }}>
      <div className="cmdk" ref={dialog} role="dialog" aria-modal="true" aria-label="Command palette" tabIndex={-1}>
        <div className="cmdk-search">
          <Search size={16} strokeWidth={1.9} aria-hidden="true" />
          <input ref={input} className="cmdk-input" value={query} placeholder="Search actions, sessions, workspaces and help" spellCheck={false} autoComplete="off"
            role="combobox" aria-expanded="true" aria-controls={listId} aria-autocomplete="list" aria-label="Search commands"
            aria-activedescendant={current ? optionId(current) : undefined}
            onChange={event => { setQuery(event.target.value); setCursor(0); }}
            onKeyDown={event => {
              if (event.nativeEvent.isComposing) return;
              if (event.key === "ArrowDown" || event.key === "ArrowUp") { event.preventDefault(); move(event.key === "ArrowDown" ? 1 : -1); }
              else if (event.key === "Enter") { event.preventDefault(); run(current); }
            }} />
          <kbd className="kbd" aria-hidden="true">{COMMAND_PALETTE_SHORTCUT.label}</kbd>
        </div>
        <div className="cmdk-list" id={listId} ref={list} role="listbox" aria-label="Commands">
          {groups.map(({ group, rows: groupRows }) => (
            <div className="cmdk-group" role="group" aria-label={GROUPS[group]} key={group}>
              <div className="cmdk-group-title" aria-hidden="true">{GROUPS[group]}</div>
              {groupRows.map(entry => {
                const Icon = entry.item.icon;
                const selected = entry === current;
                return (
                  <div key={entry.item.id} id={optionId(entry)} data-palette-id={entry.item.id} role="option" aria-selected={selected}
                    className={`cmdk-row ${selected ? "cmdk-row-active" : ""}`}
                    onMouseMove={() => { if (!selected) setCursor(rows.indexOf(entry)); }}
                    onMouseDown={event => event.preventDefault()}
                    onClick={() => run(entry)}>
                    {entry.item.live ? <span className="cmdk-row-icon cmdk-row-live"><LiveSessionIcon {...entry.item.live} size={15} /></span> : <Icon size={15} className="cmdk-row-icon" />}
                    <span className="cmdk-row-label"><Highlight text={entry.item.label} positions={entry.positions} /></span>
                    <span className="cmdk-row-detail" title={entry.item.detail}>{entry.item.detail}</span>
                    {entry.item.waiting ? <span className="cmdk-row-waiting">Needs you</span> : null}
                    {entry.item.shortcut ? <kbd className="kbd" aria-hidden="true">{entry.item.shortcut}</kbd> : null}
                  </div>
                );
              })}
            </div>
          ))}
          {!rows.length ? (
            <div className="cmdk-empty" role="status">
              <Search size={15} aria-hidden="true" />
              <span>Nothing matches “{query.trim()}”.</span>
            </div>
          ) : null}
        </div>
        <div className="cmdk-foot" aria-hidden="true">
          <span><kbd className="kbd">↑</kbd><kbd className="kbd">↓</kbd> move</span>
          <span><kbd className="kbd">↵</kbd> run</span>
          <span><kbd className="kbd">esc</kbd> close</span>
          {rows.some(entry => entry.item.waiting) ? <span className="cmdk-foot-end"><kbd className="kbd">{IS_MAC ? "⌘J" : "Ctrl J"}</kbd> next that needs you</span> : null}
        </div>
      </div>
    </div>, document.body,
  );
}
