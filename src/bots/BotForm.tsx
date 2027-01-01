import { useEffect, useRef, useState } from "react";
import { freeLook, type BotMascot } from "../../server/lib/bot-mascots.js";
import { agentTakesSystem, sessionAgent, sessionAgentMode, type SessionAgentId } from "../../server/lib/session-agents.js";
import { accountsForAgent, hasAccountChoice, useDeviceAccounts } from "../agentAccounts";
import { agentSelectOptions } from "../agentChoices";
import { deviceHost, deviceNameFor } from "../devices";
import { readRecentFolders } from "../folderShortcuts";
import { compactPath } from "../grid/compactPath";
import { AgentIcon } from "../icons/AgentIcon";
import { modeIcon } from "../panels/SessionMenu";
import { draftText, forgetDraftText, keepDraftText } from "../state/draftText";
import { fileTileFolder, isFileTile, useStore } from "../state/store";
import { useNow } from "../ui/useNow";
import { AccountSelect } from "../ui/AccountSelect";
import { DeviceIcon } from "../ui/DeviceIcon";
import { PathField } from "../ui/PathField";
import { Segmented } from "../ui/Segmented";
import { Select } from "../ui/Select";
import { SplitStage } from "../ui/SplitStage";
import { SubmitKey } from "../ui/SubmitKey";
import { useAutoGrow } from "../ui/useAutoGrow";
import { askBot, saveBot, type Bot, type BotAgent, type BotFields } from "./botApi";
import { moodOf } from "./botActions";
import { BotComposer } from "./BotComposer";
import { BotFace } from "./BotFace";
import { BotFiles } from "./BotFiles";
import { BotReads } from "./BotReads";
import { MascotColor, MascotPicker } from "./MascotPicker";
import { activeRun, useBots, useBotsUi, type BotDraft } from "./botStore";
import { planFrom, planSchedule } from "./BotWhen";
import { scheduleWords } from "./botWords";

// Makes a bot, or changes one: its name and mascot, the agent behind it,
// where it works, its system prompt, and for a new one its first job.

const NAME_MAX = 40, SYSTEM_MAX = 8000;
const AGENT_OPTIONS = agentSelectOptions().map((option) => ({ ...option, icon: <AgentIcon id={option.value} size={13} /> }));
const MEMORY = [
  { value: "keep", label: "Carries on" },
  { value: "fresh", label: "Starts fresh" },
] as const;
const MEMORY_NOTE = { keep: "One conversation that goes on: it remembers what it told you last time.", fresh: "A new conversation for every job, with nothing left over from the last one." } as const;

function agentOf(id: SessionAgentId): BotAgent {
  const definition = sessionAgent(id);
  return { id, mode: definition ? sessionAgentMode(definition, undefined).id : "default" };
}

/** Where the user is working on this device: the active tile's folder, else the last one picked. */
function likelyFolder(): string {
  const { tiles, activeId, activeDevices, allSessions } = useStore.getState();
  const tile = tiles.find((item) => item.id === activeId);
  const folder = !tile || tile.host ? undefined : isFileTile(tile) ? fileTileFolder(tile) : tile.path ?? allSessions.find((session) => session.name === (tile.session ?? tile.name))?.path ?? tile.cwd;
  const here = activeDevices.find((device) => deviceHost(device) === "");
  return (folder?.startsWith("/") ? folder : undefined) ?? (here ? readRecentFolders()[here.id]?.[0] : undefined) ?? "";
}

/** The same folder as another device has it, under its own home folder. */
const sameFolder = (path: string) => path.replace(/^(\/Users\/[^/]+|\/home\/[^/]+|\/root)(?=\/|$)/, "~");

/** What was written here and not saved, for when the window comes back: of a new bot, or of one as it is now. */
interface Written extends Omit<BotFields, "trusted" | "home"> { away: boolean; prompt: string; plan: ReturnType<typeof planFrom> }
let unsaved: { of: string; written: Written } | null = null;
const formOf = (bot?: Bot, draft?: BotDraft): string => JSON.stringify(bot
  ? [bot.id, bot.name, bot.mascot, bot.color, bot.agent, bot.host, bot.home, bot.cwd, bot.memory, bot.files, bot.declined, bot.reads, bot.brief] : ["new", draft ?? null]);

export function BotForm({ bot, draft }: { bot?: Bot; draft?: BotDraft }) {
  const [of] = useState(() => formOf(bot, draft));
  const [kept] = useState(() => (unsaved?.of === of ? unsaved.written : undefined));
  const devices = useStore((state) => state.activeDevices);
  const others = useBots((state) => state.bots.length > 0);
  const run = useBots((state) => (bot ? activeRun(state.runs, bot.id) : undefined));
  const now = useNow(true, 15000);
  const { go, act } = useBotsUi.getState();
  const [name, setName] = useState(kept?.name ?? bot?.name ?? draft?.name ?? "");
  // A new one looks like nobody else until the user says how.
  const [look] = useState(() => freeLook(useBots.getState().bots));
  const [mascot, setMascot] = useState<BotMascot>(kept?.mascot ?? bot?.mascot ?? draft?.mascot ?? look.mascot);
  const [color, setColor] = useState<string | null>(kept ? kept.color : bot ? bot.color : draft?.color ?? look.color);
  const [agent, setAgent] = useState<BotAgent>(kept?.agent ?? bot?.agent ?? agentOf(draft?.agent ?? "claude"));
  const [host, setHost] = useState(kept?.host ?? bot?.host ?? "");
  const [away, setAway] = useState(kept?.away ?? !!bot?.home);
  const [cwd, setCwd] = useState(() => kept?.cwd ?? bot?.cwd ?? likelyFolder());
  const [files, setFiles] = useState<string[]>(kept?.files ?? bot?.files ?? []);
  const [declined, setDeclined] = useState<string[]>(kept?.declined ?? bot?.declined ?? []);
  const [reads, setReads] = useState<string[]>(kept?.reads ?? bot?.reads ?? []);
  const [memory, setMemory] = useState<BotFields["memory"]>(kept?.memory ?? bot?.memory ?? draft?.memory ?? "keep");
  const [brief, setBrief] = useState(kept?.brief ?? draftText(`bot-form:${of}`) ?? bot?.brief ?? draft?.brief ?? "");
  const [prompt, setPrompt] = useState(kept?.prompt ?? draft?.prompt ?? "");
  const [plan, setPlan] = useState(() => kept?.plan ?? planFrom(draft?.when));
  const [saving, setSaving] = useState(false);
  const nameInput = useRef<HTMLInputElement>(null), systemInput = useRef<HTMLTextAreaElement>(null);
  useAutoGrow(systemInput, brief, { minLines: 4, maxLines: 16 });
  useEffect(() => { nameInput.current?.focus(); }, []);
  const shown = useRef(false);
  useEffect(() => {
    if (shown.current) unsaved = { of, written: { name, mascot, color, agent, host, away, cwd, memory, files, declined, reads, brief, prompt, plan } };
    // The system prompt is the long one: it also outlives a restart.
    if (shown.current) keepDraftText(`bot-form:${of}`, brief, bot?.brief ?? draft?.brief);
    shown.current = true;
  }, [of, name, mascot, color, agent, host, away, cwd, memory, files, declined, reads, brief, prompt, plan]);

  const accounts = useDeviceAccounts(host);
  const definition = sessionAgent(agent.id);
  const mode = definition ? sessionAgentMode(definition, agent.mode) : undefined;
  const calmer = definition?.modes.find((item) => item.approval === "auto");
  // One that was removed from the device is not kept. A device that could not be read lists none, which says nothing.
  const account = agent.account && (!accounts?.length || accountsForAgent(accounts, agent.id).some((item) => item.dir === agent.account)) ? agent.account : undefined;
  const { when, problem: planProblem } = planSchedule(plan, now);
  const first = bot ? "" : prompt.trim();
  const problem = !name.trim() ? "Give it a name." : !cwd ? "Choose the folder it works in." : first ? planProblem : undefined;
  const label = bot ? "Save" : !first ? "Create bot" : when ? `Create, ${scheduleWords(when, now)}` : "Create and start";

  const submit = async () => {
    if (problem || saving) return;
    setSaving(true);
    let id = "";
    const saved = await act(async () => {
      id = await saveBot({ name: name.trim(), mascot, color, agent: { id: agent.id, mode: agent.mode, ...(account ? { account } : {}) }, host, home: away ? host : "", cwd, memory, files, declined, reads, brief: brief.trim(), trusted: true }, bot?.id);
    });
    if (!saved) { setSaving(false); return; }
    unsaved = null;
    forgetDraftText(`bot-form:${of}`);
    // The bot exists from here on: when its first job is refused, its page keeps the text and says why.
    let refused: string | null = null;
    if (first && !(await act(() => askBot(id, first, when ? { when, catchUp: plan.catchUp } : undefined)))) refused = useBotsUi.getState().problem;
    go({ kind: "bot", id, ...(refused ? { draft: { prompt: first, when } } : {}) });
    if (refused) useBotsUi.setState({ problem: refused });
  };

  return (
    <form className="bot-form" onSubmit={(event) => { event.preventDefault(); void submit(); }}
      onKeyDown={(event) => { if (event.key === "Enter" && (event.metaKey || event.ctrlKey) && !event.defaultPrevented) { event.preventDefault(); void submit(); } }}>
      <div className="sw-scroll">
        <SplitStage seed={bot ? bot.createdAt % 97 : 41} back={{ label: others ? "All bots" : "Back", run: () => go({ kind: others ? "crew" : "today" }) }}>
          <BotFace key={mascot === "agent" ? agent.id : mascot} agent={agent.id} mascot={mascot} color={color} mood={bot && run ? moodOf(run) : name.trim() ? "working" : "awake"} size={mascot === "agent" ? 54 : 78} />
          <div className="sw-stage-who">
            <h2 className="bot-name-title">
              <input ref={nameInput} value={name} maxLength={NAME_MAX} spellCheck={false} autoComplete="off" aria-label="Name" placeholder="Name your bot" onChange={(event) => setName(event.target.value)} />
            </h2>
            <p>{definition?.label ?? agent.id}{mode ? `, ${mode.label}` : ""}</p>
          </div>
        </SplitStage>
        <div className="bots-page">
          <div className="mascot-choice">
            <MascotPicker value={mascot} color={color} agent={agent.id} onChange={setMascot} />
            {mascot === "agent" ? null : <MascotColor value={color} onChange={setColor} />}
          </div>
          <div className="bot-pair">
            <div className="bot-field">
              <h3 className="bot-heading">Agent</h3>
              <div className="bot-picks">
                <Select value={agent.id} ariaLabel="Agent" className="ns-pill" options={AGENT_OPTIONS} onChange={(id) => { const next = sessionAgent(id); if (next) setAgent(agentOf(next.id)); }} />
                {definition && mode && definition.modes.length > 1 ? (
                  <Select value={mode.id} ariaLabel="Mode" className={`ns-pill ns-mode ${mode.approval === "bypass" ? "ns-mode-danger" : ""}`} title={mode.description} onChange={(next) => setAgent({ ...agent, mode: next })}
                    options={definition.modes.map((item) => { const Icon = modeIcon(item); return { value: item.id, label: item.label, sub: item.description, icon: <Icon size={13} /> }; })} />
                ) : null}
                {hasAccountChoice(agent.id, accounts) ? (
                  <AccountSelect agent={agent.id} accounts={accounts} ariaLabel="Account" value={account ?? ""} onChange={(dir) => setAgent({ id: agent.id, mode: agent.mode, ...(dir ? { account: dir } : {}) })} />
                ) : null}
              </div>
              {mode?.approval === "ask" || mode?.approval === "restricted" ? (
                <p className="bot-note">In this mode it stops when it needs approval, and waits until you answer. {calmer ? <button type="button" onClick={() => setAgent({ ...agent, mode: calmer.id })}>Use {calmer.label} instead</button> : null}</p>
              ) : mode?.approval === "bypass" ? <p className="bot-note is-warning">It never asks, and on a schedule nobody is watching. Give it a folder you can restore.</p> : null}
            </div>
            <div className="bot-field">
              <h3 className="bot-heading">Works in</h3>
              <div className="bot-picks">
                {devices.length > 1 ? (
                  <Select value={host} ariaLabel="Device" className="ns-pill" onChange={(next) => { setHost(next); if (!next) setAway(false); setCwd(bot && next === bot.host ? bot.cwd : sameFolder(cwd)); setAgent({ id: agent.id, mode: agent.mode }); }}
                    options={devices.map((device) => ({ value: deviceHost(device), label: device.name, icon: <DeviceIcon device={device} /> }))} />
                ) : null}
                <PathField key={host} value={cwd} label={cwd ? compactPath(cwd) : undefined} mode="folder" host={host} fixedHost start={cwd || undefined} placeholder="Choose a folder" pickerTitle="Choose the folder it works in" className="ns-pill" onChange={(path) => setCwd(path)} />
              </div>
              <p className="bot-note">Its agent starts here without asking whether you trust the folder, so pick one whose code you know.</p>
              {bot && host !== bot.host ? <p className="bot-note">Its conversation, plugins, skills and MCP servers go along, and so does this folder when {host ? deviceNameFor(devices, host) : "this device"} does not have it. Its agent has to be installed and signed in there.</p> : null}
            </div>
          </div>
          {host ? (
            <div className="bot-field">
              <h3 className="bot-heading">Run by</h3>
              <Segmented<"here" | "there"> value={away ? "there" : "here"} options={[{ value: "here", label: "This device" }, { value: "there", label: deviceNameFor(devices, host) }]} ariaLabel="Run by" onChange={(next) => setAway(next === "there")} />
              <p className="bot-note">
                {away ? `${deviceNameFor(devices, host)} keeps its schedule, history and Telegram, so it works while this device is off. It uses the sign-ins and the browser it finds there.`
                  : `This device starts its jobs and listens to its Telegram, so it has to be on. The bot works on ${deviceNameFor(devices, host)}.`}
              </p>
            </div>
          ) : null}
          {host ? <BotFiles id={bot?.id} files={files} declined={declined} reads={reads} text={brief} device={deviceNameFor(devices, host)} stay={away} onChange={setFiles} onDecline={(path) => setDeclined((all) => [...all, path])} /> : null}
          <div className="bot-field">
            <h3 className="bot-heading">Between jobs</h3>
            <Segmented<BotFields["memory"]> value={memory} options={MEMORY} ariaLabel="Between jobs" onChange={setMemory} />
            <p className="bot-note">{MEMORY_NOTE[memory]}</p>
          </div>
          <div className="bot-field">
            <h3 className="bot-heading"><label htmlFor="bot-system">System prompt</label></h3>
            <BotReads reads={reads} onChange={setReads}>
            <textarea id="bot-system" ref={systemInput} rows={4} className="bot-system" value={brief} maxLength={SYSTEM_MAX}
              placeholder="You look after this repository at night. Fix the code, never the test. Never push."
              onChange={(event) => setBrief(event.target.value)} />
            </BotReads>
            <p className="bot-note">
              {!agentTakesSystem(definition) ? `${definition?.label ?? agent.id} cannot be started with one, so it reads this at the start of every conversation. ` : null}
              {reads.length ? "It reads its files at the start of every conversation. " : null}
              {bot ? "A change starts a new conversation at the next job." : null}
            </p>
          </div>
          {bot ? null : (
            <div className="bot-field">
              <h3 className="bot-heading">First job</h3>
              <BotComposer prompt={prompt} plan={plan} now={now} onPrompt={setPrompt} onPlan={setPlan} onSubmit={() => void submit()} placeholder="Leave empty to only create it, and ask it later." />
            </div>
          )}
        </div>
      </div>
      <footer className="bot-form-foot">
        <span className="tw-form-hint">{problem ?? (bot && run ? "It takes this up with its next conversation." : "")}</span>
        <button type="button" className="btn" disabled={saving} onClick={() => { unsaved = null; forgetDraftText(`bot-form:${of}`); go(bot ? { kind: "bot", id: bot.id } : { kind: "crew" }); }}>Cancel</button>
        <button type="submit" className="btn btn-accent" disabled={!!problem || saving}>{label}<SubmitKey /></button>
      </footer>
    </form>
  );
}
