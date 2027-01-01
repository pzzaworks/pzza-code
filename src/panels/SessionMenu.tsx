import { LiveSessionIcon } from "../ui/LiveSessionIcon";
import { DeviceIcon } from "../ui/DeviceIcon";
import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { ChevronRight, CornerDownLeft, Eye, FilePen, Folder, GitBranch, History, LayoutGrid, ListChecks, ShieldCheck, ShieldOff, Sparkles, X, type LucideIcon } from "lucide-react";
import { TerminalIcon } from "../icons/TerminalIcon";
import { useDraftText } from "../state/draftText";
import { isSessionTile, tileFolder, useStore } from "../state/store";
import { useRunningWindows } from "../state/runningWindows";
import { useSessionFolders } from "../state/sessionFolders";
import type { RemoteWindow } from "../serverApi";
import { tileTitle, sessionDisplayName } from "../sessionMeta";
import { Select } from "../ui/Select";
import { useAutoGrow } from "../ui/useAutoGrow";
import { usePromptFiles } from "../ui/PromptFiles";
import { createSessionInApp, sessionNamesInUse, useSessionCreation } from "../sessionActions";
import { focusTileTerminal } from "../terminal/broadcast";
import { accountAgent, deviceAccounts, hasAccountChoice, launchAccount, useDeviceAccounts } from "../agentAccounts";
import { AccountSelect } from "../ui/AccountSelect";
import { SESSION_NAME_MAX_LENGTH } from "../../server/lib/session-name.js";
import { SESSION_PROMPT_MAX_LENGTH, agentCanContinue, agentTakesPrompt, sessionAgent, sessionAgentMode, sessionPromptError, validAgentAccount, type SessionAgentChoice, type SessionAgentMode } from "../../server/lib/session-agents.js";
import { agentSelectOptions, continueHint } from "../agentChoices";
import { consumeNewSessionRequest, useNewSessionRequest } from "../state/newSession";
import { deviceHost } from "../devices";
import { PathField } from "../ui/PathField";
import { compactPath } from "../grid/compactPath";
import { AgentIcon } from "../icons/AgentIcon";
import { existingWorkspaceId, wsKeyOf } from "../workspaces";
import { folderLabel, recentFolders, rememberFolder } from "../folderShortcuts";
import { suggestedSessionName } from "../sessionNames";
import { dialogOnScreen } from "../shortcuts";
import "./SessionMenu.css";

const DEVICE_KEY = "pzza.session.device";
// The name length is only worth showing when it gets close to the limit.
const SESSION_NAME_COUNTER_FROM = 100;

const MODE_ICONS: Record<string, LucideIcon> = { acceptEdits: FilePen, plan: ListChecks, readOnly: Eye };
const APPROVAL_ICONS: Record<SessionAgentMode["approval"], LucideIcon> = { ask: ShieldCheck, restricted: Eye, auto: Sparkles, bypass: ShieldOff };
/** The icon the new-session form (and the Tasks form) shows for an agent mode. */
export const modeIcon = (mode: SessionAgentMode): LucideIcon => MODE_ICONS[mode.id] ?? APPROVAL_ICONS[mode.approval];


// Quick folders under the form: this tile's folder and recent ones.
const RECENT_SHORTCUTS = 4;
// Agents with a button of their own; the rest are one list away.
const QUICK_AGENTS = 4;

const FOLDER_AGENTS_KEY = "pzza.session.folderAgents.v1";
const FOLDER_AGENTS_MAX = 100;

// Agent, mode and account last used per device folder; null records "plain terminal".
function readFolderAgents(): Record<string, SessionAgentChoice | null> {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(FOLDER_AGENTS_KEY) ?? "{}");
    if (!value || typeof value !== "object" || Array.isArray(value)) return {};
    const out: Record<string, SessionAgentChoice | null> = {};
    for (const [key, choice] of Object.entries(value)) {
      if (choice === null) { out[key] = null; continue; }
      if (!choice || typeof choice !== "object" || !("id" in choice) || !("mode" in choice)) continue;
      // A mode the catalog no longer has falls back to the agent's default mode.
      const agent = sessionAgent(choice.id);
      const account = "account" in choice && validAgentAccount(agent, choice.account) ? { account: choice.account } : {};
      if (agent) out[key] = { id: agent.id, mode: sessionAgentMode(agent, choice.mode).id, ...account };
    }
    return out;
  } catch {
    return {};
  }
}

function folderAgent(deviceId: string, folder: string): SessionAgentChoice | null | undefined {
  return readFolderAgents()[`${deviceId}\n${folder}`];
}

function rememberFolderAgent(deviceId: string, folder: string, agent: SessionAgentChoice | null) {
  const all = readFolderAgents();
  const key = `${deviceId}\n${folder}`;
  delete all[key];
  all[key] = agent ? { id: agent.id, mode: agent.mode, ...(agent.account ? { account: agent.account } : {}) } : null;
  const entries = Object.entries(all);
  try {
    localStorage.setItem(FOLDER_AGENTS_KEY, JSON.stringify(Object.fromEntries(entries.slice(Math.max(0, entries.length - FOLDER_AGENTS_MAX)))));
  } catch {
    /* ignore */
  }
}


/** The agents used last in any folder, newest first, then the catalog's own order. */
function quickAgentOptions(): ReturnType<typeof agentSelectOptions> {
  const options = agentSelectOptions();
  const used = Object.values(readFolderAgents()).reverse().flatMap((choice) => (choice ? [choice.id] : []));
  const rank = (id: string) => { const at = used.indexOf(id as SessionAgentChoice["id"]); return at < 0 ? used.length : at; };
  return [...options].sort((a, b) => rank(a.value) - rank(b.value)).slice(0, QUICK_AGENTS);
}

/** A first prompt that was written and not sent, for when the form or an agent that takes one comes back. */
const PROMPT_DRAFT = "new-session";

// The New session dialog: what to start (a terminal or an agent) and what it
// should do, where and how, then the sessions that already run without a tile.
export function SessionMenu({ close, embedded = false }: {
  close: () => void;
  /** Shown in an empty workspace, where it takes the keyboard only if nothing is open over it. */
  embedded?: boolean;
}) {
  const [takesFocus] = useState(() => !embedded || !dialogOnScreen());
  const tiles = useStore((s) => s.tiles);
  const tileTitles = useStore((s) => s.tileTitles);
  const openWindow = useStore((s) => s.openWindow);
  const openSession = useStore((s) => s.openSession);
  const assignSession = useStore((s) => s.assignSession);
  const revealTile = useStore((s) => s.revealTile);
  const workspaces = useStore((s) => s.workspaces);
  // The All view is not a workspace a session can join: start in the default one.
  const targetWorkspaceId = useStore((s) => existingWorkspaceId(s, s.activeWorkspaceId));
  const devices = useStore((s) => s.activeDevices);
  const activeId = useStore((s) => s.activeId);
  const allSessions = useStore((s) => s.allSessions);
  const sessionPaths = useSessionFolders();
  const connectionHost = useStore((s) => s.connection.host ?? "");

  const [name, setName] = useState("");
  // Suggested names a device refused, such as one of a session only it knows.
  const [refusedNames, setRefusedNames] = useState<string[]>([]);
  const nameLimitId = useId();
  const launching = useSessionCreation(state => state.operation?.status === "running");
  const [creationError, setCreationError] = useState<string | null>(null);
  const [wsId, setWsId] = useState(targetWorkspaceId);
  const [savedDeviceId, setDeviceId] = useState(() => {
    try {
      return localStorage.getItem(DEVICE_KEY) ?? devices[0]?.id ?? "";
    } catch {
      return devices[0]?.id ?? "";
    }
  });
  // A saved device that was disabled or removed falls back to this device.
  const deviceId = devices.some((d) => d.id === savedDeviceId) ? savedDeviceId : (devices[0]?.id ?? "");

  // The folder belongs to the selected device; empty means the device's home.
  const [folder, setFolder] = useState("");
  // A new session starts as a plain terminal; a folder can bring back the agent last used there.
  const [agent, setAgent] = useState<SessionAgentChoice | null>(null);
  // Once the user picks the agent (or Terminal), its mode or its account, a
  // folder chosen afterwards never replaces that choice.
  const agentPicked = useRef(false);
  const device = devices.find((d) => d.id === deviceId);
  const host = device ? deviceHost(device) : "";
  const agentDefinition = agent ? sessionAgent(agent.id) : undefined;
  const running = useRunningWindows(host);

  const [prompt, setPrompt] = useDraftText(PROMPT_DRAFT);
  const promptRef = useRef<HTMLTextAreaElement>(null);
  const nameRef = useRef<HTMLInputElement>(null);
  useAutoGrow(promptRef, prompt, { maxLines: 10 });
  const [resume, setResume] = useState(false);
  const [worktree, setWorktree] = useState(false);
  const takesPrompt = agentTakesPrompt(agentDefinition);
  // An agent is asked what to do; a plain terminal only has a name.
  const asks = !!agent && takesPrompt;
  const quickAgents = useMemo(quickAgentOptions, []);
  const boxRef = useRef<HTMLDivElement>(null);
  const files = usePromptFiles({ id: "session", box: boxRef, enabled: asks && !launching, onProblem: (problem) => setCreationError(problem) });
  const creating = launching || files.sending;
  const canContinue = agentCanContinue(agentDefinition);
  // Some agents start a prompted session with another subcommand, which cannot continue.
  const continueBlocked = !!agentDefinition?.prompt.baseArgs && (prompt.trim().length > 0 || files.any);
  useEffect(() => { if (!canContinue) setResume(false); }, [agent?.id]);
  // A folder chosen together with its device (a canvas drop) survives the
  // device switch that would otherwise reset the folder.
  const pendingFolder = useRef<string | null>(null);

  useEffect(() => setWsId(targetWorkspaceId), [targetWorkspaceId]);
  useEffect(() => {
    setFolder(pendingFolder.current ?? "");
    pendingFolder.current = null;
  }, [deviceId]);
  useEffect(() => { if (!folder) setWorktree(false); }, [folder]);

  // One-click folders: the active tile's folder when it lives on the selected
  // device, then this device's recent session folders.
  const activeTile = tiles.find((t) => t.id === activeId);
  // A file tile's folder is the one holding its file, on the tile's device.
  const activeFolder = activeTile && (activeTile.host ?? "") === host ? tileFolder(activeTile, sessionPaths) : undefined;
  const folderShortcuts = [
    ...(activeFolder?.startsWith("/") ? [{ path: activeFolder, label: "This tile's folder", current: true }] : []),
    ...recentFolders(deviceId).filter((path) => path !== activeFolder).map((path) => ({ path, label: folderLabel(path), current: false })),
  ].slice(0, RECENT_SHORTCUTS);

  // What the session is called when nothing is typed.
  const suggestedName = suggestedSessionName({ folder, agent: agentDefinition?.label, taken: [
    ...tiles.filter(isSessionTile).filter((t) => (t.host ?? "") === host).map((t) => t.session ?? t.name),
    ...(host === connectionHost ? allSessions.map((s) => s.name) : []),
    ...refusedNames,
  ] });

  // The selected device's accounts, read again when another device is picked.
  const accounts = useDeviceAccounts(host);

  const pickDevice = (id: string) => {
    setDeviceId(id);
    // An account folder belongs to the device it was picked on.
    if (id !== deviceId) setAgent((current) => current && { id: current.id, mode: current.mode });
    try {
      localStorage.setItem(DEVICE_KEY, id);
    } catch {
      /* ignore */
    }
  };

  const chooseAgent = (next: SessionAgentChoice | null) => {
    agentPicked.current = true;
    setAgent(next);
  };

  const pickAgent = (id: string) => {
    const next = sessionAgent(id);
    chooseAgent(next ? agent?.id === next.id ? agent : { id: next.id, mode: next.defaultMode } : null);
  };

  // A folder brings back the agent and mode last used there, without changing
  // the global default or an agent the user already picked in this form.
  const chooseFolder = (path: string) => {
    setFolder(path);
    if (agentPicked.current) return;
    const remembered = folderAgent(deviceId, path);
    if (remembered !== undefined) setAgent(remembered);
  };

  // A folder dropped on the canvas opens this form with that folder chosen.
  const newSessionRequest = useNewSessionRequest((s) => s.request);
  useEffect(() => {
    if (!newSessionRequest) return;
    const request = consumeNewSessionRequest();
    if (!request) return;
    const target = devices.find((d) => deviceHost(d) === request.host);
    if (target && target.id !== deviceId) {
      pendingFolder.current = request.folder;
      pickDevice(target.id);
    } else if (target) chooseFolder(request.folder);
  }, [newSessionRequest]);

  const counts: Record<string, number> = {};
  for (const w of running) counts[w.session] = (counts[w.session] ?? 0) + 1;

  const winDefaultName = (w: RemoteWindow) =>
    (counts[w.session] ?? 1) > 1
      ? `${tileTitle(w.session)} · ${w.windowName}`
      : tileTitle(w.session);

  // One that has a single window opens as the session itself, as a new one does.
  const sessionId = (w: RemoteWindow) => `${host ? `${host}::` : ""}${w.session}`;
  const runningTileId = (w: RemoteWindow) => ((counts[w.session] ?? 1) > 1 ? `${sessionId(w)}::w::${w.window}` : sessionId(w));
  const winDisplay = (w: RemoteWindow) =>
    sessionDisplayName({
      id: runningTileId(w),
      name: winDefaultName(w),
      session: w.session,
      window: w.window,
    }, tileTitles);

  const isWindowOpen = (w: RemoteWindow) =>
    tiles.filter(isSessionTile).some(
      (t) =>
        (t.host ?? "") === host && (t.session ?? t.name) === w.session && (t.window === undefined ? w.active : t.window === w.window),
    );
  const available = running.filter((w) => !isWindowOpen(w));
  const openRunning = (w: RemoteWindow) => {
    const id = runningTileId(w);
    // Its workspace is the session's: one that has a tile already stays where that is.
    if (!tiles.some((t) => wsKeyOf(t) === sessionId(w))) assignSession(sessionId(w), wsId);
    if (id === sessionId(w)) openSession(w.session, w.path || undefined, host);
    else openWindow(w, winDefaultName(w), host || undefined);
    revealTile(id);
    close();
    requestAnimationFrame(() => focusTileTerminal(id));
  };

  const submitting = useRef(false);
  const createNew = async () => {
    if (creating || submitting.current) return;
    submitting.current = true;
    try { await submit(); } finally { submitting.current = false; }
  };
  const submit = async () => {
    setCreationError(null);
    const agentAccount = agent ? launchAccount(agent.id, agent.account) : undefined;
    // A picked account the device does not report is never swapped for the
    // default one silently: the form says so and shows what it would use.
    if (agent && agentAccount && !(await deviceAccounts(host)).some((item) => item.provider === agent.id && item.dir === agentAccount)) {
      setAgent({ id: agent.id, mode: agent.mode });
      setCreationError(`That ${agentDefinition?.label ?? "agent"} account could not be found on ${device?.name ?? "this device"}. Create again to use the default account.`);
      return;
    }
    const withPrompt = takesPrompt && (prompt.trim().length > 0 || files.any);
    // Same rule the server applies, shown before anything is created.
    const promptError = takesPrompt && prompt.trim() ? sessionPromptError(prompt.trim()) : null;
    if (promptError) { setCreationError(promptError); return; }
    let chosenName = name.trim();
    try {
      const [fullPrompt] = withPrompt ? await files.send([prompt.trim()], host, SESSION_PROMPT_MAX_LENGTH) : [""];
      const launch = agent ? { id: agent.id, mode: agent.mode, ...(agentAccount ? { account: agentAccount } : {}), ...(resume && canContinue && !continueBlocked ? { resume: true } : {}), ...(withPrompt ? { prompt: fullPrompt } : {}) } : undefined;
      // Nothing typed: the next free name on the device, which can run sessions that have no tile here.
      chosenName ||= suggestedSessionName({ folder, agent: agentDefinition?.label, taken: [...await sessionNamesInUse(host), ...refusedNames] });
      const tileId = await createSessionInApp({ name: chosenName, deviceId, workspaceId: wsId, cwd: folder || undefined, worktree: worktree && !!folder, agent: launch, folderPicked: !!folder });
      if (folder) { rememberFolder(deviceId, folder); rememberFolderAgent(deviceId, folder, agent && { id: agent.id, mode: agent.mode, ...(agentAccount ? { account: agentAccount } : {}) }); }
      setName(""); setFolder(""); if (withPrompt) { setPrompt(""); files.clear(); } setResume(false); setWorktree(false); close();
      // Closing gives the keyboard back to what had it before the form opened.
      requestAnimationFrame(() => { if (useStore.getState().activeId === tileId) focusTileTerminal(tileId); });
    } catch (error) {
      const reason = error instanceof Error ? error.message : "Could not create the session.";
      // A worktree left behind can hold a name that no session uses.
      if (!name.trim() && /already|exist/i.test(reason)) setRefusedNames((names) => [...names, chosenName]);
      setCreationError(reason);
    }
  };

  const nameTooLong = name.length >= SESSION_NAME_COUNTER_FROM;
  const selectedMode = agentDefinition && agent ? sessionAgentMode(agentDefinition, agent.mode) : undefined;
  const bypass = selectedMode?.approval === "bypass";

  const agentButton = (id: SessionAgentChoice["id"] | "", label: string, icon: ReactNode) => <button key={id} type="button" role="radio" aria-checked={(agent?.id ?? "") === id} className="ns-agent" disabled={creating}
    onClick={() => { pickAgent(id); requestAnimationFrame(() => (promptRef.current ?? nameRef.current)?.focus()); }}>{icon}<span>{label}</span></button>;
  const nameField = <input
    ref={nameRef}
    className="ns-input"
    disabled={creating}
    aria-label={`New session name, ${suggestedName} if left empty`}
    aria-describedby={nameTooLong ? nameLimitId : undefined}
    maxLength={SESSION_NAME_MAX_LENGTH}
    autoFocus={!asks && takesFocus}
    placeholder={asks ? suggestedName : `Name it, or leave empty for "${suggestedName}"`}
    value={name}
    onChange={(e) => setName(e.target.value)}
    onKeyDown={(e) => { if (e.key === "Enter" && !e.nativeEvent.isComposing) void createNew(); }}
  />;
  const nameLimit = nameTooLong ? <span className="ns-name-limit" id={nameLimitId}>{name.length}/{SESSION_NAME_MAX_LENGTH}</span> : null;

  return (
    <div className="new-session-form">
      {/* What runs in it comes first: it decides what the box below asks for. */}
      <div className="ns-agents" role="radiogroup" aria-label="What to start">
        {agentButton("", "Terminal", <TerminalIcon size={15} />)}
        {quickAgents.map((option) => agentButton(option.value, option.label, <AgentIcon id={option.value} size={15} />))}
        <Select
          value={agent && !quickAgents.some((option) => option.value === agent.id) ? agent.id : ""}
          disabled={creating}
          ariaLabel="Another agent"
          placeholder="More"
          className="ns-agent ns-agent-more"
          onChange={pickAgent}
          options={agentSelectOptions().filter((option) => !quickAgents.includes(option)).map((option) => ({ ...option, icon: <AgentIcon id={option.value} size={13} /> }))}
        />
      </div>

      {/* One box: what to do (or the name of a plain terminal), and where. */}
      <div ref={boxRef} className={`ns-box ${files.over ? "takes-files" : ""}`}>
        {asks ? (
          <textarea
            key={agent?.id}
            ref={promptRef}
            className="ns-ask"
            rows={3}
            autoFocus={takesFocus}
            disabled={creating}
            aria-label="Starting prompt"
            maxLength={SESSION_PROMPT_MAX_LENGTH}
            placeholder={`What should ${agentDefinition?.label ?? "the agent"} do? Leave it empty to just open it.`}
            value={prompt}
            // Enter creates the session, Shift+Enter starts a new line.
            onChange={(e) => setPrompt(e.target.value)}
            onPaste={files.onPaste}
            onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); void createNew(); } }}
          />
        ) : <div className="ns-name-line">{nameField}{nameLimit}</div>}
        {asks ? files.list : null}
        <div className="ns-where" role="group" aria-label="Where the session runs">
          {asks ? files.button : null}
          <span className={`ns-pill-path ${folder ? "has-value" : ""}`}>
            <PathField
              key={deviceId}
              value={folder}
              label={folder ? compactPath(folder) : undefined}
              mode="folder"
              host={host}
              fixedHost
              disabled={creating}
              placeholder="Home folder"
              title={folder || "Choose a folder"}
              pickerTitle={`Choose a folder on ${device?.name ?? "this device"}`}
              className="ns-pill"
              start={folder || undefined}
              onChange={(path) => chooseFolder(path)}
            />
            {folder ? (
              <button type="button" className="ns-clear" title="Use the home folder" aria-label="Use the home folder" disabled={creating} onClick={() => setFolder("")}>
                <X size={11} />
              </button>
            ) : null}
          </span>
          {devices.length > 1 ? <Select
            value={deviceId}
            disabled={creating}
            ariaLabel="Session device"
            className="ns-pill"
            onChange={pickDevice}
            options={devices.map((d) => ({ value: d.id, label: d.name, sub: d.host, icon: <DeviceIcon device={d} /> }))}
          /> : null}
          {workspaces.length > 1 ? <Select
            value={wsId}
            disabled={creating}
            ariaLabel="Session workspace"
            placeholder="Select workspace"
            className="ns-pill"
            onChange={setWsId}
            options={workspaces.map((w) => ({ value: w.id, label: w.name, icon: <LayoutGrid size={13} /> }))}
          /> : null}
          <button type="button" className="btn btn-accent ns-create" onClick={() => void createNew()} disabled={creating}>
            {creating ? "Starting…" : asks && (prompt.trim() || files.any) ? "Start" : "Open"}
            <CornerDownLeft size={12} strokeWidth={2.2} />
          </button>
        </div>
      </div>
      {creationError ? <p className="ns-error" role="alert">{creationError}</p> : null}

      {/* How it runs, for an agent: its mode, its last conversation, its own checkout, its account, its name. */}
      {agent || folder ? (
        <div className="ns-how" role="group" aria-label="Session options">
          {agent && agentDefinition && selectedMode && agentDefinition.modes.length > 1 ? (
            <Select
              value={selectedMode.id}
              disabled={creating}
              className={`ns-pill ns-mode ${bypass ? "ns-mode-danger" : ""}`}
              ariaLabel={`${agentDefinition.label} mode`}
              title={`${agentDefinition.label} mode: ${selectedMode.description}`}
              onChange={(mode) => chooseAgent({ ...agent, mode })}
              options={agentDefinition.modes.map((m) => {
                const Icon = modeIcon(m);
                return { value: m.id, label: m.label, sub: m.description, icon: <Icon size={13} /> };
              })}
            />
          ) : null}
          {agent && agentDefinition && canContinue ? (
            <button type="button" className={`ns-toggle ${resume && !continueBlocked ? "on" : ""}`} aria-pressed={resume && !continueBlocked} aria-label="Continue last" disabled={creating || continueBlocked} onClick={() => setResume(!resume)}
              title={continueBlocked ? `${agentDefinition.label} cannot continue a conversation with a starting prompt` : continueHint(agentDefinition)}>
              <History size={12} /> Continue
            </button>
          ) : null}
          {folder ? (
            <button type="button" className={`ns-toggle ${worktree ? "on" : ""}`} aria-pressed={worktree} aria-label="New worktree" disabled={creating} onClick={() => setWorktree(!worktree)}
              title="New worktree: a git worktree on a new pzza/<name> branch next to the repository, so parallel agents never share a checkout">
              <GitBranch size={12} /> Worktree
            </button>
          ) : null}
          {agent && accountAgent(agent.id) && hasAccountChoice(agent.id, accounts) ? (
            <AccountSelect agent={agent.id} accounts={accounts} value={agent.account ?? ""} disabled={creating}
              onChange={(dir) => chooseAgent({ id: agent.id, mode: agent.mode, ...(dir ? { account: dir } : {}) })} />
          ) : null}
          {asks ? <label className="ns-name-pill"><span>Name</span>{nameField}{nameLimit}</label> : null}
        </div>
      ) : null}
      {bypass ? <p className="ns-warning" role="note"><ShieldOff size={11} /> {selectedMode?.label ?? "Bypass"} runs every command without asking</p> : null}

      {folderShortcuts.length > 0 ? (
        <section className="ns-folders" aria-label="Recent folders">
          <h3 className="ns-heading">Recent folders</h3>
          {folderShortcuts.map((item) => (
            <button key={item.path} type="button" className={`ns-folder ${item.path === folder ? "on" : ""}`} aria-pressed={item.path === folder} title={item.path} disabled={creating} onClick={() => chooseFolder(item.path)}>
              <Folder size={14} aria-hidden="true" />
              <span className="ns-folder-name">{folderLabel(item.path)}</span>
              <span className="ns-folder-path">{item.current ? "where you are now" : compactPath(item.path)}</span>
            </button>
          ))}
        </section>
      ) : null}
      {available.length > 0 ? (
        <section aria-label="Sessions already running">
          <h3 className="ns-heading">Already running{devices.length > 1 && device ? ` on ${device.name}` : ""}</h3>
          <div className="session-picker">
            {available.map((w) => (
              <button
                key={`${w.session}::w::${w.window}`}
                className="session-pick"
                onClick={() => openRunning(w)}
              >
                <span className="session-pick-icon">
                  <LiveSessionIcon session={w.session} window={w.window} host={host} size={15} />
                </span>
                <span className="session-pick-main">
                  <span className="session-pick-name">{winDisplay(w)}</span>
                  <span className="session-pick-sub">
                    {w.command || w.windowName}
                    {w.path ? ` · ${compactPath(w.path)}` : ""}
                  </span>
                </span>
                <ChevronRight size={16} className="session-pick-arrow" />
              </button>
            ))}
          </div>
        </section>
      ) : null}
    </div>
  );
}
