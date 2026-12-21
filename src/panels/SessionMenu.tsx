import { LiveSessionIcon } from "../ui/LiveSessionIcon";
import { DeviceIcon } from "../ui/DeviceIcon";
import { useEffect, useId, useRef, useState } from "react";
import { ChevronRight, CornerDownLeft, Eye, FilePen, GitBranch, History, LayoutGrid, ListChecks, ShieldCheck, ShieldOff, Sparkles, SquareTerminal, UserRound, X, type LucideIcon } from "lucide-react";
import { fileTileFolder, isFileTile, isSessionTile, useStore } from "../state/store";
import { tileTitle, sessionDisplayName } from "../sessionMeta";
import { Select } from "../ui/Select";
import { useAutoGrow } from "../ui/useAutoGrow";
import { createSessionInApp, useSessionCreation } from "../sessionActions";
import { accountAgent, accountDetail, accountName, hasAccountChoice, launchAccount, useDeviceAccounts } from "../agentAccounts";
import { AccountSelect } from "../ui/AccountSelect";
import { SESSION_NAME_MAX_LENGTH } from "../../server/lib/session-name.js";
import { SESSION_PROMPT_MAX_LENGTH, agentCanContinue, agentTakesPrompt, sessionAgent, sessionAgentMode, sessionPromptError, validAgentAccount, type SessionAgentChoice, type SessionAgentMode } from "../../server/lib/session-agents.js";
import { agentSelectOptions, continueHint } from "../agentChoices";
import { consumeNewSessionRequest, useNewSessionRequest } from "../state/newSession";
import { deviceHost } from "../devices";
import { PathField } from "../ui/PathField";
import { compactPath } from "../grid/compactPath";
import { AgentIcon } from "../icons/AgentIcon";
import { DEFAULT_WORKSPACE_ID } from "../workspaces";
import { folderLabel, recentFolders, rememberFolder } from "../folderShortcuts";

const DEVICE_KEY = "pzza.session.device";
// The name length is only worth showing when it gets close to the limit.
const SESSION_NAME_COUNTER_FROM = 100;

const MODE_ICONS: Record<string, LucideIcon> = { acceptEdits: FilePen, plan: ListChecks, readOnly: Eye };
const APPROVAL_ICONS: Record<SessionAgentMode["approval"], LucideIcon> = { ask: ShieldCheck, restricted: Eye, auto: Sparkles, bypass: ShieldOff };
/** The icon the new-session form (and the Tasks form) shows for an agent mode. */
export const modeIcon = (mode: SessionAgentMode): LucideIcon => MODE_ICONS[mode.id] ?? APPROVAL_ICONS[mode.approval];


// Quick folders under the form: this tile's folder and recent ones, at most three.
const RECENT_SHORTCUTS = 3;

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


// New-session dropdown content: choose the device, workspace, working folder
// and an optional coding agent, then create a named session or open an
// existing one.
export function SessionMenu({ close }: { close: () => void }) {
  const allWindows = useStore((s) => s.allWindows);
  const tiles = useStore((s) => s.tiles);
  const tileTitles = useStore((s) => s.tileTitles);
  const openWindow = useStore((s) => s.openWindow);
  const workspaces = useStore((s) => s.workspaces);
  const activeWorkspaceId = useStore((s) => s.activeWorkspaceId);
  // The All view is not a workspace a session can join: start in the default one.
  const targetWorkspaceId = workspaces.some((w) => w.id === activeWorkspaceId) ? activeWorkspaceId
    : (workspaces.find((w) => w.id === DEFAULT_WORKSPACE_ID) ?? workspaces[0])?.id ?? DEFAULT_WORKSPACE_ID;
  const devices = useStore((s) => s.activeDevices);
  const activeId = useStore((s) => s.activeId);
  const allSessions = useStore((s) => s.allSessions);

  const [name, setName] = useState("");
  const nameLimitId = useId();
  const creating = useSessionCreation(state => state.operation?.status === "running");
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

  // A plain terminal can still bind a Claude Code or Codex account for the
  // session (its CLAUDE_CONFIG_DIR / CODEX_HOME); an agent takes its own.
  const [accDir, setAccDir] = useState("");
  // The folder belongs to the selected device; empty means the device's home.
  const [folder, setFolder] = useState("");
  // A new session starts as a plain terminal; a folder can bring back the agent last used there.
  const [agent, setAgent] = useState<SessionAgentChoice | null>(null);
  const device = devices.find((d) => d.id === deviceId);
  const host = device ? deviceHost(device) : "";
  const agentDefinition = agent ? sessionAgent(agent.id) : undefined;

  const [prompt, setPrompt] = useState("");
  const promptRef = useRef<HTMLTextAreaElement>(null);
  useAutoGrow(promptRef, prompt, { maxLines: 4 });
  const [resume, setResume] = useState(false);
  const [worktree, setWorktree] = useState(false);
  const takesPrompt = agentTakesPrompt(agentDefinition);
  const canContinue = agentCanContinue(agentDefinition);
  // Some agents start a prompted session with another subcommand, which cannot continue.
  const continueBlocked = !!agentDefinition?.prompt.baseArgs && prompt.trim().length > 0;
  useEffect(() => {
    if (!takesPrompt) setPrompt("");
    if (!canContinue) setResume(false);
  }, [agent?.id]);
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
  const activeFolder = activeTile && isFileTile(activeTile) ? ((activeTile.host ?? "") === host ? fileTileFolder(activeTile) : undefined)
    : activeTile && (activeTile.host ?? "") === host
    ? activeTile.path ?? allSessions.find((s) => s.name === (activeTile.session ?? activeTile.name))?.path ?? activeTile.cwd
    : undefined;
  const folderShortcuts = [
    ...(activeFolder?.startsWith("/") ? [{ path: activeFolder, label: "This tile's folder", current: true }] : []),
    ...recentFolders(deviceId).filter((path) => path !== activeFolder).map((path) => ({ path, label: folderLabel(path), current: false })),
  ].slice(0, RECENT_SHORTCUTS);

  // The selected device's accounts, read again when another device is picked.
  const accounts = useDeviceAccounts(host);
  useEffect(() => setAccDir(""), [host]);

  const pickDevice = (id: string) => {
    setDeviceId(id);
    try {
      localStorage.setItem(DEVICE_KEY, id);
    } catch {
      /* ignore */
    }
  };

  const chooseAgent = (next: SessionAgentChoice | null) => setAgent(next);

  // A folder brings back the agent and mode last used there, without changing
  // the global default.
  const chooseFolder = (path: string) => {
    setFolder(path);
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
  for (const w of allWindows) counts[w.session] = (counts[w.session] ?? 0) + 1;

  const winDefaultName = (w: (typeof allWindows)[number]) =>
    (counts[w.session] ?? 1) > 1
      ? `${tileTitle(w.session)} · ${w.windowName}`
      : tileTitle(w.session);

  const winDisplay = (w: (typeof allWindows)[number]) =>
    sessionDisplayName({
      id: `${w.session}::w::${w.window}`,
      name: winDefaultName(w),
      session: w.session,
      window: w.window,
    }, tileTitles);

  const isWindowOpen = (w: (typeof allWindows)[number]) =>
    tiles.filter(isSessionTile).some(
      (t) =>
        !t.host && ((t.session === w.session && t.window === w.window) ||
        (t.id === w.session && w.active)),
    );
  const available = allWindows.filter((w) => !isWindowOpen(w));

  const createNew = async () => {
    if (!name.trim() || creating) return;
    setCreationError(null);
    // The agent's own account, when this device still has it; a plain
    // terminal binds the session account it was given.
    const agentAccount = agent && (accounts ?? []).some((item) => item.provider === agent.id && item.dir === agent.account) ? launchAccount(agent.id, agent.account) : undefined;
    const account = agent ? undefined : (accounts ?? []).find(item => item.dir === accDir);
    const withPrompt = takesPrompt && prompt.trim().length > 0;
    // Same rule the server applies, shown before anything is created.
    const promptError = withPrompt ? sessionPromptError(prompt.trim()) : null;
    if (promptError) { setCreationError(promptError); return; }
    try {
      const launch = agent ? { id: agent.id, mode: agent.mode, ...(agentAccount ? { account: agentAccount } : {}), ...(resume && canContinue && !continueBlocked ? { resume: true } : {}), ...(withPrompt ? { prompt: prompt.trim() } : {}) } : undefined;
      await createSessionInApp({ name, deviceId, workspaceId: wsId, cwd: folder || undefined, worktree: worktree && !!folder, agent: launch, account: account ? { provider: account.provider, dir: account.dir } : undefined });
      if (folder) { rememberFolder(deviceId, folder); rememberFolderAgent(deviceId, folder, agent && { id: agent.id, mode: agent.mode, ...(agentAccount ? { account: agentAccount } : {}) }); }
      setName(""); setAccDir(""); setFolder(""); setPrompt(""); setResume(false); setWorktree(false); close();
    } catch (error) { setCreationError(error instanceof Error ? error.message : "Could not create the session."); }
  };

  const nameTooLong = name.length >= SESSION_NAME_COUNTER_FROM;
  const selectedMode = agentDefinition && agent ? sessionAgentMode(agentDefinition, agent.mode) : undefined;
  const bypass = selectedMode?.approval === "bypass";

  return (
    <div className="menu-body new-session-form">
      {/* Command bar: one composer box for the name and, with an agent, its first prompt. */}
      <div className={`ns-composer ${agent && takesPrompt ? "has-prompt" : ""}`}>
        <div className="ns-composer-line">
          <SquareTerminal size={16} className="muted-icon" />
          <input
            className="ns-input"
            disabled={creating}
            aria-label="New session name"
            aria-describedby={nameTooLong ? nameLimitId : undefined}
            maxLength={SESSION_NAME_MAX_LENGTH}
            autoFocus
            placeholder="Name your session…"
            value={name}
            onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter") void createNew(); }}
          />
          {nameTooLong ? <span className="ns-name-limit" id={nameLimitId}>{name.length}/{SESSION_NAME_MAX_LENGTH}</span> : null}
          <button className="btn btn-accent ns-create" onClick={() => void createNew()} disabled={!name.trim() || creating}>
            {creating ? "Creating…" : "Create"}
            <CornerDownLeft size={12} strokeWidth={2.2} />
          </button>
        </div>
        {agent && takesPrompt ? (
          <textarea
            ref={promptRef}
            className="ns-prompt"
            rows={1}
            disabled={creating}
            aria-label="Starting prompt"
            maxLength={SESSION_PROMPT_MAX_LENGTH}
            placeholder={`First prompt for ${agentDefinition?.label ?? "the agent"} (optional)…`}
            value={prompt}
            // One line only: a newline would submit the agent command early,
            // so Enter creates the session and pasted line breaks become spaces.
            onChange={(e) => setPrompt(e.target.value.replace(/[\r\n]+/g, " "))}
            onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); void createNew(); } }}
          />
        ) : null}
      </div>

      {/* Where and what, as one segmented bar: device, folder, terminal or agent. */}
      <div className={`ns-seg ${workspaces.length > 1 ? "ns-seg-grid" : ""}`} role="group" aria-label="Session device, folder, agent and workspace">
        <Select
          value={deviceId}
          disabled={creating}
          ariaLabel="Session device"
          className="ns-pill ns-pill-fluid"
          onChange={pickDevice}
          options={devices.map((d) => ({ value: d.id, label: d.name, sub: d.host, icon: <DeviceIcon device={d} /> }))}
        />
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
        <Select
          value={agent?.id ?? ""}
          disabled={creating}
          ariaLabel="Agent to start"
          className="ns-pill"
          onChange={(id) => {
            const next = sessionAgent(id);
            chooseAgent(next ? agent?.id === next.id ? agent : { id: next.id, mode: next.defaultMode } : null);
          }}
          options={[
            { value: "", label: "Terminal", icon: <SquareTerminal size={13} /> },
            ...agentSelectOptions().map((option) => ({ ...option, icon: <AgentIcon id={option.value} size={13} /> })),
          ]}
        />

          {workspaces.length > 1 ? (
            <Select
              value={wsId}
              disabled={creating}
              ariaLabel="Session workspace"
              placeholder="Select workspace"
              className="ns-pill ns-pill-fluid"
              onChange={setWsId}
              options={workspaces.map((w) => ({ value: w.id, label: w.name, icon: <LayoutGrid size={13} /> }))}
            />
          ) : null}
      </div>

      {/* Options that apply only sometimes: the agent's mode, continuing its last
          conversation, a worktree, and the account when there is a choice. */}
      {agent || folder || (accounts?.length ?? 0) > 0 ? (
        <div className="ns-seg ns-seg-extra" role="group" aria-label="Session options">
          {agent && agentDefinition && selectedMode && agentDefinition.modes.length > 1 ? (
            <Select
              value={selectedMode.id}
              disabled={creating}
              className={`ns-pill ns-mode ${bypass ? "ns-mode-danger" : ""}`}
              ariaLabel={`${agentDefinition.label} mode`}
              title={`${agentDefinition.label} mode: ${selectedMode.description}`}
              onChange={(mode) => chooseAgent({ id: agent.id, mode })}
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
          {agent && accountAgent(agent.id) ? (
            hasAccountChoice(agent.id, accounts) ? (
              <AccountSelect agent={agent.id} accounts={accounts} value={agent.account ?? ""} disabled={creating}
                onChange={(dir) => chooseAgent({ id: agent.id, mode: agent.mode, ...(dir ? { account: dir } : {}) })} />
            ) : null
          ) : !agent && accounts?.length ? (
            <Select
              value={accDir}
              disabled={creating}
              ariaLabel="Session account"
              title="The Claude Code or Codex account an agent started by hand in this terminal uses"
              className="ns-pill ns-pill-fluid"
              onChange={setAccDir}
              options={[
                { value: "", label: "Default account", icon: <UserRound size={13} /> },
                ...accounts.map((a) => ({
                  value: a.dir,
                  label: `${sessionAgent(a.provider)?.label ?? a.provider} · ${accountName(a)}`,
                  sub: accountDetail(a),
                  icon: <UserRound size={13} />,
                })),
              ]}
            />
          ) : null}
        </div>
      ) : null}

      {bypass ? <p className="ns-warning" role="note"><ShieldOff size={11} /> {selectedMode?.label ?? "Bypass"} runs every command without asking</p> : null}

      {/* Errors, else recent folders: one quiet line, only when there is one. */}
      {creationError || folderShortcuts.length > 0 ? <div className="ns-actions">
        {creationError ? <p className="ns-error" role="alert">{creationError}</p>
          : (
            <div className="ns-suggest" aria-label="Quick folders">
              <span className="ns-suggest-label">Recent</span>
              {folderShortcuts.map((item) => (
                <button
                  key={item.path}
                  type="button"
                  className={`ns-suggest-item ${item.path === folder ? "on" : ""}`}
                  title={item.path}
                  disabled={creating}
                  onClick={() => chooseFolder(item.path)}
                >
                  {item.label}
                </button>
              ))}
            </div>
          )}
      </div> : null}
      {available.length > 0 ? (
        <>
          <div className="ns-divider">
            <span>open a terminal</span>
          </div>
          <div className="session-picker">
            {available.map((w) => (
              <button
                key={`${w.session}::w::${w.window}`}
                className="session-pick"
                onClick={() => {
                  openWindow(w, winDefaultName(w));
                  close();
                }}
              >
                <span className="session-pick-icon">
                  <LiveSessionIcon session={w.session} window={w.window} size={15} />
                </span>
                <span className="session-pick-main">
                  <span className="session-pick-name">{winDisplay(w)}</span>
                  <span className="session-pick-sub">
                    {w.command || w.windowName}
                    {w.active ? " · active" : ""}
                  </span>
                </span>
                <ChevronRight size={16} className="session-pick-arrow" />
              </button>
            ))}
          </div>
        </>
      ) : null}
    </div>
  );
}
