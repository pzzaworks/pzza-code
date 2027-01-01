import { useCallback, useEffect, useRef, useState } from "react";
import {
  Plus,
  Settings as SettingsIcon,
  Menu,
  Search,
} from "lucide-react";
import { QuickChat } from "./panels/QuickChat";
import { AgentSessionsButton } from "./grid/AgentSessions";
import { NotificationsTool } from "./panels/Notifications";
import { ContextMenu } from "./ui/ContextMenu";
import { ThemeProvider } from "./theme/ThemeProvider";
import { FONT_SIZE, useStore } from "./state/store";
import { Canvas } from "./grid/Canvas";
import { WorkspaceTabs } from "./grid/WorkspaceTabs";
import { HELP_SECTIONS, type HelpRequest } from "./panels/helpTopics";
// Styles of the surfaces that load later stay in the main stylesheet, in
// their original cascade order.
import "./tour/OnboardingTour.css";
import { SettingsHub, type SettingsSection } from "./panels/SettingsHub";
import { watchDisabledDevices } from "./deviceFallbacks";
import { startDeviceUpdates } from "./deviceUpdates";
import { DevicesDropdown } from "./panels/DevicesDropdown";
import { isDeviceSection } from "./panels/settingsSections";
import { useDeviceHub } from "./state/deviceHub";
import { SessionMenu } from "./panels/SessionMenu";
import { useNewSessionRequest } from "./state/newSession";
import { WindowButton } from "./ui/WindowButton";
import { IconButton } from "./ui/IconButton";
import { SHOW_TOOLS_EVENT } from "./ui/Dropdown";
import { useMediaQuery } from "./ui/useMediaQuery";
import { Tooltip } from "./ui/Tooltip";
import { SetupWizard } from "./panels/SetupWizard";
import { onboardingPending, setupPending } from "./tour/progress";
import "./tour/SetupScreen.css";
import { startSnapshotAutosave } from "./state/workspaceSnapshots";
import { startSetupAutoInstall } from "./state/setup";
import { startOpenFiles } from "./openFiles";
import { UsageTool } from "./panels/UsageMenu";
import { HAS_TAURI } from "./tauriEnv";
import { startUpdateChecks } from "./state/updates";
import { persistNotifications } from "./state/notifications";
import { UpdateButton } from "./ui/UpdateButton";
import type { BarItemId } from "./barItems";
import { Modal } from "./ui/Modal";
import { ConfirmationHost } from "./ui/ConfirmDialog";
import { SessionRefreshHost } from "./ui/SessionRefreshHost";
import { AppIntro, AsciiBackdrop } from "./ui/AsciiBackdrop";
import { startForwarding } from "./state/forwarding";
import { startTileWindows } from "./tileWindows";
import { WindowDropOverlay } from "./tileWindow/WindowDropOverlay";
import { confirmUnsavedWork, hasUnsavedWork, protectUnsavedUnload } from "./state/unsavedWork";
import { localSessionWorkRunning, whenLocalSessionWorkSettled } from "./state/localSessionWork";
import { ErrorBoundary } from "./ui/ErrorBoundary";
import { installTerminalDrops } from "./terminal/fileDrop";
import { startBackgroundActivityPoll } from "./terminal/backgroundActivity";
import { registerAppControlHandler, registerAppControlMenu, registerAppControlState } from "./appControlRuntime";
import { useAppControl } from "./appControl";
import { initializeDictation } from "./state/dictation";
import { initializePushToTalk } from "./state/pushToTalk";
import { initializePower } from "./state/power";
import { COMMAND_PALETTE_SHORTCUT, commandPaletteShortcut, NEW_SESSION_SHORTCUT, dialogOnScreen, newItemShortcut } from "./shortcuts";
import { closeHubs } from "./ui/hubStack";
import { CommandPalette, ONBOARDING, OnboardingTour, preloadWhenIdle, SetupScreen, BOT_SURFACES, BotsWindow, TASK_SURFACES, TasksWindow, TerminalSearch, WHATS_NEW_SURFACES, WhatsNewWindow } from "./lazySurfaces";
import { useOpenedOnce, whenLoaded } from "./lazySurface";
import { OPEN_TERMINAL_SEARCH_EVENT } from "./terminal/terminalSearch";
import { botsShortcut, searchTerminalsShortcut, tasksShortcut } from "./shortcuts";
import { BotsButton } from "./bots/BotsButton";
import { BotsTracker } from "./bots/BotsTracker";
import { useBotsUi } from "./bots/botStore";
import { startWhatsNew, useWhatsNew } from "./whatsNew/whatsNew";
import { TasksButton } from "./tasks/TasksButton";
import { TaskTracker } from "./tasks/TaskTracker";
import { useTasksUi } from "./tasks/taskStore";
import { announceMenu } from "./ui/menuBus";


// Where the top bar's tools fold behind a button (the same width as in global.css).
const NARROW_BAR = "(max-width: 1080px)";

export default function App() {
  useEffect(() => startUpdateChecks(), []);
  useEffect(() => installTerminalDrops(), []);
  useEffect(() => startBackgroundActivityPoll(), []);
  useEffect(() => {
    window.addEventListener("beforeunload", protectUnsavedUnload);
    return () => window.removeEventListener("beforeunload", protectUnsavedUnload);
  }, []);
  useAppControl();
  useEffect(() => { void initializeDictation().catch(() => {}); }, []);
  useEffect(() => initializePushToTalk(), []);
  useEffect(() => initializePower(), []);
  useEffect(() => startForwarding(), []);
  // Detached session windows: reopened for tiles still detached, kept in step (see tileWindows).
  useEffect(() => startTileWindows(), []);
  const loadSessions = useStore((s) => s.loadSessions);
  const seedPreview = useStore((s) => s.seedPreview);

  const wizardOpen = useStore((s) => s.wizardOpen);
  // Top bar tools can be turned off in Settings > Appearance.
  const hiddenBarItems = useStore((s) => s.hiddenBarItems);
  const barShown = (id: BarItemId) => !hiddenBarItems.includes(id);
  const animatedBackground = useStore((s) => s.animatedBackground);
  const setWizardOpen = useStore((s) => s.setWizardOpen);

  const [syncRequest, setSyncRequest] = useState(0);
  const [syncing, setSyncing] = useState(false);
  const [sessionDialogOpen, setSessionDialogOpen] = useState(false);
  const [newWorkspaceRequest, setNewWorkspaceRequest] = useState(0);
  useEffect(() => watchDisabledDevices(), []);
  useEffect(() => startDeviceUpdates(), []);
  const [menuError, setMenuError] = useState<string | null>(null);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [terminalSearchOpen, setTerminalSearchOpen] = useState(false);
  const [terminalSearchError, setTerminalSearchError] = useState<string | null>(null);
  const [paletteError, setPaletteError] = useState<string | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  // The canvas scrollbar's width while it scrolls vertically, so the bar takes
  // the place of the right spacing instead of adding to it (see .canvas).
  const canvasRef = useRef<HTMLElement>(null);
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    // The bar's real width: it is 0 where scrollbars overlay the content.
    const update = () => canvas.style.setProperty("--canvas-bar", `${canvas.scrollHeight > canvas.clientHeight + 1 ? canvas.offsetWidth - canvas.clientWidth : 0}px`);
    const sizes = new ResizeObserver(update);
    const watch = () => { sizes.disconnect(); sizes.observe(canvas); for (const child of Array.from(canvas.children)) sizes.observe(child); update(); };
    const children = new MutationObserver(watch);
    children.observe(canvas, { childList: true });
    watch();
    // overflow-x: hidden still lets focus() and scrollIntoView move the
    // canvas sideways while a tile glides past its edge, which left every
    // tile shifted with an empty strip on the right. The grid always fits
    // the width, so any horizontal offset is wrong.
    const keepLeft = () => { if (canvas.scrollLeft !== 0) canvas.scrollLeft = 0; };
    canvas.addEventListener("scroll", keepLeft, { passive: true });
    return () => { sizes.disconnect(); children.disconnect(); canvas.removeEventListener("scroll", keepLeft); };
  }, []);
  const [helpRequest, setHelpRequest] = useState<HelpRequest | undefined>();
  const [settingsSection, setSettingsSection] = useState<SettingsSection>("general");
  // Onboarding (machine setup plus the UI tour) opens on first launch and runs
  // to the end. Finished installs replay it from Settings → Help.
  // First launch: setup (requirements, then permissions), then the UI tour.
  const [setupOpen, setSetupOpen] = useState(setupPending);
  const [tourOpen, setTourOpen] = useState(() => !setupPending() && onboardingPending());
  // These load on first use and then stay mounted, keeping their state between openings.
  const paletteMounted = useOpenedOnce(paletteOpen);
  const terminalSearchMounted = useOpenedOnce(terminalSearchOpen);
  const setupMounted = useOpenedOnce(setupOpen);
  const tourMounted = useOpenedOnce(tourOpen);
  // The first launch after an update shows what it brought; a first launch has setup and the tour instead.
  useEffect(() => startWhatsNew(setupPending() || onboardingPending(), (run) => whenLoaded(WHATS_NEW_SURFACES, run, { unasked: true })), []);
  // Missing requirements on this Mac install in the background on every launch.
  useEffect(() => { startSetupAutoInstall(); }, []);
  // Files opened with PzzaCode from macOS each open in a file tile (see openFiles).
  useEffect(() => { startOpenFiles(); }, []);
  // Every workspace keeps an auto-saved snapshot (see workspaceSnapshots).
  useEffect(() => startSnapshotAutosave(), []);
  // Settings, the palette, terminal search and the editor load once the window settles.
  useEffect(() => preloadWhenIdle(), []);
  useEffect(() => {
    const replay = () => whenLoaded(ONBOARDING, () => {
      setSettingsOpen(false);
      setSessionDialogOpen(false);
      setWizardOpen(false);
      setTourOpen(true);
    });
    // Setup can be run again from Settings → Help, e.g. after granting permissions.
    const rerunSetup = () => whenLoaded(ONBOARDING, () => {
      setSettingsOpen(false);
      setSessionDialogOpen(false);
      setWizardOpen(false);
      setTourOpen(false);
      setSetupOpen(true);
    });
    window.addEventListener("pzza:start-tour", replay);
    window.addEventListener("pzza:start-setup", rerunSetup);
    const sync = () => setSyncRequest(value => value + 1);
    window.addEventListener("pzza:sync-projects", sync);
    return () => {
      window.removeEventListener("pzza:start-tour", replay);
      window.removeEventListener("pzza:start-setup", rerunSetup);
      window.removeEventListener("pzza:sync-projects", sync);
    };
  }, [setWizardOpen]);
  const openSettings = (section: SettingsSection) => {
    announceMenu("settings");
    setSessionDialogOpen(false);
    setWizardOpen(false);
    setSettingsSection(section);
    setSettingsOpen(true);
    setToolsOpen(false);
  };
  const openPalette = () => whenLoaded([CommandPalette], () => setPaletteOpen(true));
  const openTerminalSearch = () => whenLoaded([TerminalSearch], () => { setPaletteOpen(false); setTerminalSearchOpen(true); });
  const openNewSession = useCallback(() => {
    announceMenu("new-session-dialog");
    closeHubs();
    setToolsOpen(false);
    // An empty workspace is the form already: nothing opens over it.
    const here = document.querySelector<HTMLElement>(".empty-session-window .ns-box :is(textarea, input)");
    if (here?.offsetParent && !dialogOnScreen()) here.focus();
    else setSessionDialogOpen(true);
  }, []);
  const openNewWorkspace = useCallback(() => {
    announceMenu("ws-tabs");
    setSettingsOpen(false);
    setToolsOpen(false);
    setSessionDialogOpen(false);
    setNewWorkspaceRequest(request => request + 1);
  }, []);
  useEffect(() => registerAppControlMenu("new_session", (open) => { if (open) openNewSession(); else setSessionDialogOpen(false); }), [openNewSession]);
  // A folder dropped on the canvas opens the new-session form; the form reads the folder.
  const newSessionRequest = useNewSessionRequest((s) => s.request);
  useEffect(() => { if (newSessionRequest) openNewSession(); }, [newSessionRequest, openNewSession]);
  const navigationRef = useRef({ settingsOpen, settingsSection, sessionDialogOpen, wizardOpen, openSettings, openNewSession, openNewWorkspace });
  navigationRef.current = { settingsOpen, settingsSection, sessionDialogOpen, wizardOpen, openSettings, openNewSession, openNewWorkspace };
  useEffect(() => {
    const cleanups = [
      registerAppControlState("navigation", () => {
        const state = navigationRef.current;
        return { settingsOpen: state.settingsOpen, settingsSection: state.settingsSection, sessionDialogOpen: state.sessionDialogOpen, setupOpen: state.wizardOpen };
      }),
      registerAppControlHandler("navigate", args => {
        announceMenu("app-navigation");
        setSettingsOpen(false); setSessionDialogOpen(false); setToolsOpen(false); setWizardOpen(false);
        if (args.target === "bots") useBotsUi.getState().show();
        else useBotsUi.getState().close();
        if (args.target === "new_session") navigationRef.current.openNewSession();
        if (args.target === "new_workspace") navigationRef.current.openNewWorkspace();
        if (args.target === "setup") setWizardOpen(true);
        // The same events as the command palette's tour and setup rows.
        if (args.target === "tour") window.dispatchEvent(new Event("pzza:start-tour"));
        if (args.target === "requirements") window.dispatchEvent(new Event("pzza:start-setup"));
        return { target: args.target };
      }),
      registerAppControlHandler("open_help", args => {
        const topic = args.topic;
        if (typeof topic !== "string" || !HELP_SECTIONS.some(group => group.topics.some(id => id === topic))) throw new Error(`Unknown help topic. Topics: ${HELP_SECTIONS.flatMap(group => group.topics).join(", ")}.`);
        setHelpRequest({ topic, serial: Date.now() });
        navigationRef.current.openSettings("help");
        return { topic };
      }),
    ];
    return () => cleanups.forEach(cleanup => cleanup());
  }, [setWizardOpen]);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const item = newItemShortcut(event);
      if (!item) return;
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat) (item === "session" ? openNewSession : openNewWorkspace)();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [openNewSession, openNewWorkspace]);
  // Capture phase, like the shortcuts above, so a focused terminal never sees it.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (!commandPaletteShortcut(event)) return;
      event.preventDefault();
      event.stopPropagation();
      if (paletteOpen) setPaletteOpen(false); else openPalette();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [paletteOpen]);
  // The Tasks and Bots windows: their shortcuts toggle them from anywhere
  // (capture phase); one takes over from the other.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const tasks = tasksShortcut(event);
      if (!tasks && !botsShortcut(event)) return;
      event.preventDefault();
      event.stopPropagation();
      if (event.repeat) return;
      const open = tasks ? useTasksUi.getState().open : useBotsUi.getState().open;
      useTasksUi.getState().close();
      useBotsUi.getState().close();
      if (open) return;
      if (tasks) whenLoaded(TASK_SURFACES, () => useTasksUi.getState().show());
      else whenLoaded(BOT_SURFACES, () => useBotsUi.getState().show());
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);
  // Search all terminals: the shortcut (capture phase, before a focused
  // terminal or editor) and the command palette's event open the same panel.
  useEffect(() => {
    const show = openTerminalSearch;
    const onKey = (event: KeyboardEvent) => {
      if (!searchTerminalsShortcut(event)) return;
      event.preventDefault();
      event.stopPropagation();
      show();
    };
    window.addEventListener("keydown", onKey, true);
    window.addEventListener(OPEN_TERMINAL_SEARCH_EVENT, show);
    return () => { window.removeEventListener("keydown", onKey, true); window.removeEventListener(OPEN_TERMINAL_SEARCH_EVENT, show); };
  }, []);
  useEffect(() => {
    if (!HAS_TAURI) return;
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void import("@tauri-apps/api/event").then(({ listen }) => listen<string>("app-menu-action", ({ payload }) => {
      if (disposed) return;
      if (payload.startsWith("help:")) {
        const topic = payload.slice(5);
        if (HELP_SECTIONS.some(group => group.topics.some(id => id === topic))) {
          setHelpRequest(previous => ({ topic, serial: (previous?.serial ?? 0) + 1 }));
          setSessionDialogOpen(false);
          openSettings("help");
        }
        return;
      }
      if (payload === "new-session") { openNewSession(); return; }
      if (payload === "new-workspace") { openNewWorkspace(); return; }
      if (payload === "command-palette") { openPalette(); return; }
      if (payload === "tasks") { useBotsUi.getState().close(); whenLoaded(TASK_SURFACES, () => useTasksUi.getState().show()); return; }
      if (payload === "bots") { useTasksUi.getState().close(); whenLoaded(BOT_SURFACES, () => useBotsUi.getState().show()); return; }
      if (payload === "search-terminals") { whenLoaded([TerminalSearch], () => setTerminalSearchOpen(true)); return; }
      if (isDeviceSection(payload) || ["general", "about", "notifications", "sounds", "mcp", "help", "quick-chat"].includes(payload)) {
        setSessionDialogOpen(false);
        openSettings(payload as SettingsSection);
      } else if (payload === "font-increase" || payload === "font-decrease" || payload === "font-reset") {
        const state = useStore.getState();
        state.setFontSize(payload === "font-reset" ? FONT_SIZE.default : state.fontSize + (payload === "font-increase" ? 1 : -1));
      }
    })).then((stop) => { if (disposed) stop(); else unlisten = stop; }).catch((error: unknown) => {
      if (!disposed) setMenuError(error instanceof Error ? error.message : "Could not connect the application menu.");
    });
    return () => { disposed = true; unlisten?.(); };
  }, [openNewSession, openNewWorkspace]);
  useEffect(() => {
    const section = (event: Event) => {
      const value: unknown = (event as CustomEvent).detail;
      // Saved notices keep their section; sync, ports and remote are Devices pages now and open there.
      if (value === "quick-chat" || value === "mcp" || value === "general" || isDeviceSection(value)) openSettings(value);
    };
    const terminal = () => closeHubs();
    window.addEventListener("pzza-notification-section", section);
    window.addEventListener("pzza-notification-terminal", terminal);
    return () => { window.removeEventListener("pzza-notification-section", section); window.removeEventListener("pzza-notification-terminal", terminal); };
  }, []);
  // The Devices hub opens over the app (from the Devices menu, Settings, the
  // palette or app control), so Settings and the session form step aside.
  useEffect(() => useDeviceHub.subscribe((state, previous) => {
    if (!state.open || previous.open) return;
    setSettingsOpen(false);
    setSessionDialogOpen(false);
    setToolsOpen(false);
  }), []);
  const [nativeCloseError, setNativeCloseError] = useState<string | null>(null);
  // Set while a close (window close, Quit, app control) waits for a local
  // session refresh or restore to finish; calling it keeps the window open.
  const [closeWaiting, setCloseWaiting] = useState<(() => void) | null>(null);
  useEffect(() => {
    if (!HAS_TAURI) return;
    let disposed = false;
    let confirming = false;
    let unlisten: (() => void) | undefined;
    const reportError = (error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      if (!disposed) setNativeCloseError(message);
      else console.error("Could not finish removing the window close listener.", message);
    };
    // Closing mid-refresh would end the app after the terminal server
    // restarted but before every session and agent is back: wait for it,
    // unless the user decides to keep the window open.
    const waitForSessions = () => new Promise<boolean>((resolve) => {
      setCloseWaiting(() => () => resolve(false));
      void whenLocalSessionWorkSettled().then(() => resolve(true));
    }).finally(() => { if (!disposed) setCloseWaiting(null); });
    // The user kept PzzaCode open: a macOS logout, restart or shut down
    // waiting on this quit is called off at once instead of timing out.
    const quitCancelled = () => {
      void import("@tauri-apps/api/core").then(({ invoke }) => invoke("app_quit_cancelled"))
        .catch((error: unknown) => console.error("Could not call off the system quit.", error instanceof Error ? error.message : String(error)));
    };
    // Answers the close being confirmed with "keep open", once. Set while a
    // confirmation runs so tearing this listener down answers it at once,
    // even when its dialog went away with the page and never settles.
    let keepOpen: (() => void) | null = null;
    void import("@tauri-apps/api/window").then(async ({ getCurrentWindow }) => {
      if (disposed) return;
      const appWindow = getCurrentWindow();
      const stop = await appWindow.onCloseRequested(async (event) => {
        // Notification saves are debounced; a quit may never fire pagehide.
        persistNotifications();
        if (!hasUnsavedWork() && !localSessionWorkRunning() && !confirming) { window.dispatchEvent(new Event("pzza:quick-chat-cancel")); return; }
        event.preventDefault();
        // A second request while confirming is answered with the first one.
        if (confirming) return;
        if (disposed) { quitCancelled(); return; }
        confirming = true;
        let answered = false;
        const answerKeepOpen = () => {
          if (answered) return;
          answered = true;
          quitCancelled();
        };
        keepOpen = answerKeepOpen;
        let closed = false;
        try {
          if (localSessionWorkRunning() && !await waitForSessions()) return;
          if (disposed || !await confirmUnsavedWork() || disposed) return;
          window.dispatchEvent(new Event("pzza:quick-chat-cancel"));
          await appWindow.destroy();
          closed = true;
        } catch (error) {
          reportError(error);
        } finally {
          confirming = false;
          if (keepOpen === answerKeepOpen) keepOpen = null;
          // Every way out that leaves the window open answers a waiting
          // logout, restart or shut down right away instead of letting it
          // time out.
          if (!closed) answerKeepOpen();
        }
      });
      if (disposed) stop();
      else unlisten = stop;
    }).catch(reportError);
    return () => {
      disposed = true;
      keepOpen?.();
      keepOpen = null;
      try { unlisten?.(); } catch (error) { reportError(error); }
    };
  }, []);
  // On narrow windows the tool buttons collapse behind a menu button and open
  // as a bar under the top bar; close that bar on an outside click or Escape.
  const [toolsOpen, setToolsOpen] = useState(false);
  const narrowBar = useMediaQuery(NARROW_BAR);
  useEffect(() => {
    const show = () => setToolsOpen(true);
    window.addEventListener(SHOW_TOOLS_EVENT, show);
    return () => window.removeEventListener(SHOW_TOOLS_EVENT, show);
  }, []);
  const toolsRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!toolsOpen) return;
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node;
      // A tool's own portaled layer (a Select list, a menu) belongs to the tool.
      if (t instanceof Element && t.closest(".pzza-portal")) return;
      if (toolsRef.current && !toolsRef.current.contains(t)) setToolsOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setToolsOpen(false);
    };
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [toolsOpen]);
  const tasksOpen = useTasksUi((state) => state.open);
  const botsOpen = useBotsUi((state) => state.open);
  const news = useWhatsNew((state) => state.releases);
  const browseNews = useWhatsNew((state) => state.browse);

  // On macOS the app uses an overlay title bar, so the traffic-light buttons sit
  // on top of the top bar's left edge. Tag the root so CSS can inset the brand
  // clear of them (and keep the whole bar draggable).
  useEffect(() => {
    const isMac = typeof navigator !== "undefined" && /mac/i.test(navigator.platform || navigator.userAgent || "");
    if (HAS_TAURI && isMac) document.documentElement.classList.add("tauri-mac");
    return () => document.documentElement.classList.remove("tauri-mac");
  }, []);

  // In macOS fullscreen the traffic lights leave the window (they live in the
  // hover menu bar), so drop the brand inset and let the logo slide left.
  // A resize fires on every fullscreen transition, which is when we re-check.
  useEffect(() => {
    if (!HAS_TAURI) return;
    let disposed = false;
    let unlisten: (() => void) | undefined;
    const sync = async () => {
      try {
        const { getCurrentWindow } = await import("@tauri-apps/api/window");
        if (disposed) return;
        const fullscreen = await getCurrentWindow().isFullscreen();
        if (!disposed) document.documentElement.classList.toggle("tauri-fullscreen", fullscreen);
      } catch {
        /* offline or shutting down - keep the last state */
      }
    };
    void sync();
    void import("@tauri-apps/api/window")
      .then(({ getCurrentWindow }) => getCurrentWindow().onResized(() => { void sync(); }))
      .then(stop => { if (disposed) stop(); else unlisten = stop; })
      .catch(() => {});
    return () => {
      disposed = true;
      try { unlisten?.(); } catch { /* ignore */ }
      document.documentElement.classList.remove("tauri-fullscreen");
    };
  }, []);

  const seeded = useRef(false);
  useEffect(() => {
    if (seeded.current) return;
    seeded.current = true;
    loadSessions().catch(() => {
      if (!HAS_TAURI) seedPreview();
    });
  }, [loadSessions, seedPreview]);

  const notificationsTool = barShown("top:notifications")
    ? <ErrorBoundary label="Notifications"><NotificationsTool viewAll={() => openSettings("notifications")} /></ErrorBoundary> : null;
  const newSessionTool = (
    <WindowButton icon={Plus} name="New session" shortcut={NEW_SESSION_SHORTCUT} tourId="new-session" open={sessionDialogOpen} onClick={openNewSession} />
  );

  const workTools = <>
    {barShown("top:tasks") ? <ErrorBoundary label="Tasks"><TasksButton onOpen={() => setToolsOpen(false)} /></ErrorBoundary> : null}
    {barShown("top:bots") ? <ErrorBoundary label="Bots"><BotsButton onOpen={() => setToolsOpen(false)} /></ErrorBoundary> : null}
    {barShown("top:agent-sessions") ? <AgentSessionsButton onOpen={() => setToolsOpen(false)} /> : null}
    {barShown("top:quick-chat") ? <ErrorBoundary label="Quick Chat"><QuickChat onOpenSettings={() => openSettings("quick-chat")} /></ErrorBoundary> : null}
    {barShown("top:devices") ? <ErrorBoundary label="Devices"><DevicesDropdown settingsOpen={settingsOpen} syncing={syncing}
      onSync={() => setSyncRequest(value => value + 1)} onOpenSettings={openSettings} onAddDevice={() => setWizardOpen(true)} onLeave={() => setToolsOpen(false)} /></ErrorBoundary> : null}
  </>;
  const usageTool = barShown("top:usage") ? <ErrorBoundary label="Agent usage"><UsageTool /></ErrorBoundary> : null;
  const settingsTool = <IconButton icon={SettingsIcon} title="Settings" tourId="settings" active={settingsOpen} onClick={() => (settingsOpen ? setSettingsOpen(false) : openSettings("general"))} />;

  return (
    <ThemeProvider>
      <AppIntro />
      <WindowDropOverlay />
      <ConfirmationHost />
      <ContextMenu />
      <SessionRefreshHost />
      <Modal open={menuError !== null} onClose={() => setMenuError(null)} title="Application menu" size="sm">
        <p role="alert">{menuError}</p>
      </Modal>
      <Modal open={sessionDialogOpen} onClose={() => setSessionDialogOpen(false)} title="New session" size="md" className="creation-dialog">
        <ErrorBoundary label="New session"><SessionMenu close={() => setSessionDialogOpen(false)} /></ErrorBoundary>
      </Modal>
      <Tooltip />
      <ErrorBoundary label="Task tracking" variant="quiet"><TaskTracker /></ErrorBoundary>
      <ErrorBoundary label="Bot tracking" variant="quiet"><BotsTracker /></ErrorBoundary>
      {tasksOpen ? <TasksWindow /> : null}
      {botsOpen ? <BotsWindow /> : null}
      {news ? <WhatsNewWindow releases={news} browse={browseNews} /> : null}
      {paletteMounted ? <CommandPalette open={paletteOpen} onClose={() => setPaletteOpen(false)} onError={setPaletteError} /> : null}
      {terminalSearchMounted ? <TerminalSearch open={terminalSearchOpen} onClose={() => setTerminalSearchOpen(false)} onError={setTerminalSearchError} /> : null}
      <Modal open={terminalSearchError !== null} onClose={() => setTerminalSearchError(null)} title="Search all terminals" size="sm">
        <p className="move-q" role="alert">{terminalSearchError}</p>
        <div className="modal-actions"><button className="btn" onClick={() => setTerminalSearchError(null)}>Dismiss</button></div>
      </Modal>
      <Modal open={paletteError !== null} onClose={() => setPaletteError(null)} title="Command palette" size="sm">
        <p className="move-q" role="alert">{paletteError}</p>
        <div className="modal-actions"><button className="btn" onClick={() => setPaletteError(null)}>Dismiss</button></div>
      </Modal>
      <Modal open={nativeCloseError !== null} onClose={() => setNativeCloseError(null)} title="Window close protection" size="sm">
        <p className="move-q" role="alert">{nativeCloseError}</p>
        <p className="set-note">Save your editor changes before closing the window again.</p>
        <div className="modal-actions"><button className="btn" onClick={() => setNativeCloseError(null)}>Dismiss</button></div>
      </Modal>
      <Modal open={closeWaiting !== null} onClose={() => closeWaiting?.()} title="Closing PzzaCode" size="sm">
        <p className="move-q" role="status">PzzaCode closes as soon as your sessions are back.</p>
        <p className="set-note">Your local sessions are being refreshed or restored. Closing now could leave some of them half restored, with their agents not started again.</p>
        <div className="modal-actions"><button className="btn" onClick={() => closeWaiting?.()}>Keep PzzaCode open</button></div>
      </Modal>
      {/* Hidden, not unmounted, behind setup: terminals keep running, and a
          transparent window shows the desktop through setup rather than tiles. */}
      <div className={`app ${setupOpen ? "app-behind-setup" : ""}`}>
        <header className="topbar" data-tauri-drag-region>
          <div className="brand">
            <span className="brand-mark">
              <img src="/pzzacode.svg" alt="" className="brand-logo" />
            </span>
            <span className="brand-name">PzzaCode</span>
            <span className="brand-version">v{__APP_VERSION__}</span>
            <UpdateButton />
          </div>

          <WorkspaceTabs openRequest={newWorkspaceRequest} />

          <div className="topbar-spacer" />

          <div className="topbar-right">
            {/* The tool cluster renders once. Wide: inline. Narrow: hidden behind
                the menu button and shown as a card under the top bar, so each
                tool's dropdown still anchors to its own button. What counts
                unread and what starts a session stay in the bar itself. */}
            {narrowBar ? notificationsTool : null}
            {narrowBar ? newSessionTool : null}
            <div className="topbar-tools-wrap" ref={toolsRef}>
              <IconButton
                icon={Menu}
                title="Tools"
                className="topbar-tools-toggle"
                active={toolsOpen}
                onClick={() => setToolsOpen((v) => !v)}
              />
              <div className={`topbar-tools ${toolsOpen ? "open" : ""}`}>
                <IconButton icon={Search} title={`Search sessions, actions and settings (${COMMAND_PALETTE_SHORTCUT.label})`} onClick={() => { setToolsOpen(false); openPalette(); }} />
                {workTools}
                {barShown("top:usage") || (barShown("top:notifications") && !narrowBar) ? <span className="topbar-tools-sep" aria-hidden="true" /> : null}
                {usageTool}
                {narrowBar ? null : notificationsTool}
                <span className="topbar-tools-sep" aria-hidden="true" />
                {settingsTool}
                {narrowBar ? null : newSessionTool}
              </div>
            </div>

          </div>
        </header>

        <div className="body">
          {/* Behind the grid, which paints over it (later in the tree, both positioned). */}
          {animatedBackground ? <AsciiBackdrop theme="graphite" seed={13} scrim="dim" /> : null}
          <main className="canvas" ref={canvasRef}>
            <ErrorBoundary label="The session grid"><Canvas /></ErrorBoundary>
          </main>
        </div>
      </div>
      <ErrorBoundary label="Setup" variant="dialog" resetKey={wizardOpen} onDismiss={() => setWizardOpen(false)}><SetupWizard open={wizardOpen} onClose={() => setWizardOpen(false)} /></ErrorBoundary>
      {/* The tour follows setup only while it is still to come: running setup again from Settings never replays a finished tour. */}
      {setupMounted ? <SetupScreen open={setupOpen} onDone={() => {
        if (onboardingPending()) whenLoaded(ONBOARDING, () => { setSetupOpen(false); setTourOpen(true); });
        else setSetupOpen(false);
      }} /> : null}
      {tourMounted ? <OnboardingTour open={tourOpen} onClose={() => setTourOpen(false)} /> : null}
      <ErrorBoundary label="Settings" variant="dialog" resetKey={settingsOpen} onDismiss={() => setSettingsOpen(false)}><SettingsHub onOpen={openSettings} helpRequest={helpRequest} open={settingsOpen} section={settingsSection} onSectionChange={setSettingsSection} onClose={() => setSettingsOpen(false)} syncRequest={syncRequest} onSyncingChange={setSyncing} /></ErrorBoundary>
    </ThemeProvider>
  );
}
