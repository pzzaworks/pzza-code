import { useEffect, useRef, useState } from "react";
import { ChevronRight, Ellipsis, Folder, MessageSquarePlus, MessagesSquare, Pause, Pencil, Play, Square, SquareTerminal, Trash2 } from "lucide-react";
import { sessionAgent, sessionAgentMode } from "../../server/lib/session-agents.js";
import { deviceNameFor } from "../devices";
import { compactPath } from "../grid/compactPath";
import { AgentIcon } from "../icons/AgentIcon";
import { confirmAction } from "../state/confirmations";
import { useStore } from "../state/store";
import { StatusDot, TaskMenu, useNow } from "../tasks/TaskParts";
import { agentLastWords, agentReply } from "../../server/lib/agent-last-words.js";
import { SplitStage } from "../ui/SplitStage";
import { SubmitKey } from "../ui/SubmitKey";
import { Switch } from "../ui/Switch";
import { askBot, enableJob, fetchBotScreen, pauseBot, removeBot, removeJob, runJob, stopRun, updateJob, type Bot, type BotJob, type BotRun } from "./botApi";
import { moodOf, openBotSession } from "./botActions";
import { BotComposer } from "./BotComposer";
import { BotFace } from "./BotFace";
import { activeRun, nextJob, useBots, useBotsUi, type BotDraft } from "./botStore";
import { planFrom, planSchedule } from "./BotWhen";
import { RUN_TONE, RUN_WORDS, dayAndTime, lengthWords, scheduleWords, untilWords } from "./botWords";

// One bot: who it is and what it is doing, the box to give it an order for now
// or later, its live screen while it works, its jobs and what it did before.

const SCREEN_MS = 1500, SCREEN_LINES = 22;

export function BotPage({ bot, draft }: { bot: Bot; draft?: BotDraft }) {
  const runs = useBots((state) => state.runs).filter((run) => run.botId === bot.id);
  const jobs = useBots((state) => state.jobs).filter((job) => job.botId === bot.id).sort((a, b) => (a.nextAt ?? Infinity) - (b.nextAt ?? Infinity));
  const active = activeRun(runs, bot.id);
  const now = useNow(true, active ? 1000 : 15000);
  const { go, act } = useBotsUi.getState();
  const [prompt, setPrompt] = useState(draft?.prompt ?? "");
  const [plan, setPlan] = useState(() => planFrom(draft?.when));
  const [editing, setEditing] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const input = useRef<HTMLTextAreaElement>(null);
  const definition = sessionAgent(bot.agent.id);
  const queued = runs.filter((run) => run.state === "queued").sort((a, b) => a.at - b.at);
  const past = runs.filter((run) => run.endedAt !== null).sort((a, b) => (b.endedAt ?? 0) - (a.endedAt ?? 0));
  const next = nextJob(jobs, bot.id);
  const { when, problem } = planSchedule(plan, now);
  const editedJob = jobs.find((job) => job.id === editing);

  const reset = () => { setPrompt(""); setPlan(planFrom(undefined)); setEditing(null); };
  const submit = async () => {
    const text = prompt.trim();
    if (!text || problem || sending) return;
    setSending(true);
    const sent = await act(() => (editedJob && when ? updateJob(editedJob.id, text, { when, catchUp: plan.catchUp }) : askBot(bot.id, text, when ? { when, catchUp: plan.catchUp } : undefined)));
    setSending(false);
    if (sent) reset();
  };
  const edit = (job: BotJob) => {
    setEditing(job.id);
    setPrompt(job.prompt);
    setPlan(planFrom(job.when, job.catchUp));
    input.current?.focus();
  };
  const remove = async () => {
    const agreed = await confirmAction({
      title: "Delete bot", message: `Delete ${bot.name}?`, danger: true, confirmLabel: "Delete",
      rows: [{ label: "Jobs", value: String(jobs.length) }, ...(bot.session ? [{ label: "Session", value: active ? "Working, will be closed" : "Will be closed" }] : [])],
      note: "Its files and its agent's saved conversations stay.",
    });
    if (agreed && await act(() => removeBot(bot.id, true))) go({ kind: "today" });
  };
  const open = () => void act(async () => { openBotSession(bot); useBotsUi.getState().close(); });
  const status = active ? `${RUN_WORDS[active.state]}${active.startedAt && active.state !== "starting" ? ` for ${lengthWords(now - active.startedAt)}` : ""}`
    : bot.paused ? "Paused. Its jobs wait until you wake it."
    : next?.nextAt ? `Asleep. Wakes ${untilWords(next.nextAt, now)}.` : "Asleep. Nothing planned.";
  const words = when ? scheduleWords(when, now) : "";

  return (
    <div className="sw-scroll">
      <SplitStage seed={bot.createdAt % 97} back={{ label: "All bots", run: () => go({ kind: "crew" }) }}>
        <button type="button" className="bot-self" title="Change its mascot" aria-label={`Change the mascot of ${bot.name}`} onClick={() => go({ kind: "edit", id: bot.id })}>
          <BotFace agent={bot.agent.id} mascot={bot.mascot} color={bot.color} mood={moodOf(active)} size={bot.mascot === "agent" ? 68 : 104} />
        </button>
        <div className="sw-stage-who">
          <h2>{bot.name}</h2>
          <p role="status">{status}</p>
        </div>
        <div className="sw-stage-actions">
          {bot.session ? <button type="button" className="btn" onClick={open}><SquareTerminal size={14} aria-hidden="true" />Open session</button> : null}
          <button type="button" className="btn" onClick={() => void act(() => pauseBot(bot.id, !bot.paused))} title={bot.paused ? "Let its jobs run again" : "Hold its jobs until you wake it"}>
            {bot.paused ? <Play size={13} aria-hidden="true" /> : <Pause size={13} aria-hidden="true" />}{bot.paused ? "Wake" : "Pause"}
          </button>
          <TaskMenu label={`More for ${bot.name}`} title="More" actions={[
            { id: "edit", label: "Edit", icon: Pencil, run: () => go({ kind: "edit", id: bot.id }) },
            { id: "delete", label: "Delete", icon: Trash2, danger: true, run: remove },
          ]}><Ellipsis size={15} aria-hidden="true" /></TaskMenu>
        </div>
      </SplitStage>

      <div className="bots-page">
        <div className="bot-about">
          <p>
            <span><AgentIcon id={bot.agent.id} size={14} />{definition?.label ?? bot.agent.id}, {definition ? sessionAgentMode(definition, bot.agent.mode).label : bot.agent.mode}</span>
            <span title={bot.cwd}><Folder size={14} aria-hidden="true" />{compactPath(bot.cwd)}{bot.host ? <DeviceName host={bot.host} /> : null}</span>
            <span>{bot.memory === "keep" ? <MessagesSquare size={14} aria-hidden="true" /> : <MessageSquarePlus size={14} aria-hidden="true" />}{bot.memory === "keep" ? "Carries on its conversation" : "Starts fresh every time"}</span>
          </p>
          {bot.brief ? <p className="bot-about-brief" title={bot.brief}>Always told: {bot.brief}</p> : null}
        </div>

        {active ? <Screen bot={bot} run={active} now={now} onStop={() => void act(() => stopRun(active.id))} onOpen={open} /> : null}

        <section aria-label={editedJob ? "Edit job" : `Ask ${bot.name}`}>
          <BotComposer inputRef={input} prompt={prompt} plan={plan} now={now} onPrompt={setPrompt} onPlan={setPlan} onSubmit={() => void submit()} scheduleOnly={!!editedJob}
            placeholder={`What should ${bot.name} do? Slash commands of ${definition?.label ?? "its agent"} work too.`}>
            {editedJob ? <button type="button" className="btn" onClick={reset}>Cancel</button> : null}
            <button type="button" className="btn btn-accent" disabled={!prompt.trim() || !!problem || sending} title={problem} onClick={() => void submit()}>
              {problem ?? (editedJob ? `Save, ${words}` : plan.mode === "now" ? (active || queued.length ? "Do it next" : "Do it now") : plan.mode === "later" ? `Do it ${words}` : `Repeat ${words}`)}
              <SubmitKey />
            </button>
          </BotComposer>
        </section>

        {queued.length ? (
          <section aria-labelledby="bot-queue">
            <h3 id="bot-queue" className="bot-heading">In line</h3>
            <ul className="bot-lines">
              {queued.map((run) => <li key={run.id}><p className="bot-line"><span>{run.prompt}</span></p><button type="button" className="btn btn-sm" onClick={() => void act(() => stopRun(run.id))}>Remove</button></li>)}
            </ul>
          </section>
        ) : null}

        {jobs.length ? (
          <section aria-labelledby="bot-jobs">
            <h3 id="bot-jobs" className="bot-heading">Jobs</h3>
            <ul className="bot-lines">
              {jobs.map((job) => (
                <li key={job.id} className={job.enabled ? "" : "is-off"}>
                  <Switch small on={job.enabled} title={job.enabled ? "Turn this job off" : "Turn this job on"} onToggle={() => void act(() => enableJob(job.id, !job.enabled))} />
                  <div className="bot-line"><strong>{sentence(scheduleWords(job.when, now))}</strong><span>{job.prompt}</span></div>
                  {job.nextAt !== null && !bot.paused && (job.when.kind === "every" || (job.when.kind === "weekly" && job.when.zone)) ? <time className="bot-next" dateTime={new Date(job.nextAt).toISOString()}>{untilWords(job.nextAt, now)}</time> : null}
                  <TaskMenu label="Job actions" title="More" actions={[
                    { id: "run", label: "Run now", icon: Play, run: async () => { await act(() => runJob(job.id)); } },
                    { id: "edit", label: "Edit", icon: Pencil, run: () => edit(job) },
                    { id: "remove", label: "Remove", icon: Trash2, danger: true, run: async () => { if (await act(() => removeJob(job.id)) && editing === job.id) reset(); } },
                  ]}><Ellipsis size={15} aria-hidden="true" /></TaskMenu>
                </li>
              ))}
            </ul>
          </section>
        ) : null}

        {past.length ? (
          <section aria-labelledby="bot-past">
            <h3 id="bot-past" className="bot-heading">What it did</h3>
            <ul className="bot-lines">{past.map((run, index) => <PastRun key={run.id} run={run} bot={bot} now={now} latest={index === 0} />)}</ul>
          </section>
        ) : null}
      </div>
    </div>
  );
}

const sentence = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

function DeviceName({ host }: { host: string }) {
  const devices = useStore((state) => state.devices);
  return <> on {deviceNameFor(devices, host)}</>;
}

/** What the bot's terminal shows right now. */
function Screen({ bot, run, now, onStop, onOpen }: { bot: Bot; run: BotRun; now: number; onStop: () => void; onOpen: () => void }) {
  const [lines, setLines] = useState<string[]>([]);
  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const read = async () => {
      // A missed reading keeps the last screen; the next one is a moment away.
      const shown = await fetchBotScreen(bot.id, controller.signal).catch(() => null);
      if (controller.signal.aborted) return;
      if (shown) setLines(shown);
      timer = setTimeout(() => void read(), SCREEN_MS);
    };
    void read();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [bot.id]);
  let end = lines.length;
  while (end > 0 && !lines[end - 1].trim()) end -= 1;
  const shown = lines.slice(Math.max(0, end - SCREEN_LINES), end);
  return (
    <section className={`bot-screen ${run.state === "waiting" ? "is-waiting" : ""}`} aria-label={`What ${bot.name} is doing`}>
      <header>
        <StatusDot tone={RUN_TONE[run.state]} live={run.state !== "waiting"} />
        <p title={run.prompt}>{run.state === "waiting" ? run.note ?? "It stopped to ask something." : run.prompt}</p>
        {run.startedAt ? <time>{lengthWords(now - run.startedAt)}</time> : null}
        {run.state === "waiting" ? <button type="button" className="btn btn-sm btn-accent" onClick={onOpen}>Answer</button> : null}
        <button type="button" className="btn btn-sm" onClick={onStop}><Square size={11} aria-hidden="true" />Stop</button>
      </header>
      <pre tabIndex={0} aria-label="Its screen">{shown.length ? shown.join("\n") : "Opening its session…"}</pre>
    </section>
  );
}

/** One thing it did: what you asked, and its answer to read. The latest is open; the terminal behind it is one more click away. */
function PastRun({ run, bot, now, latest }: { run: BotRun; bot: Bot; now: number; latest: boolean }) {
  const [picked, setPicked] = useState<boolean | null>(null);
  const [screen, setScreen] = useState(false);
  const ended = run.endedAt ?? run.at;
  const reply = agentReply(run.tail, bot.agent.id);
  const open = run.tail.length > 0 && (picked ?? (latest && reply.length > 0));
  const said = run.note ?? agentLastWords(run.tail, bot.agent.id);
  const raw = screen || !reply.length;
  return (
    <li className="bot-past">
      <button type="button" className="bot-past-ask" aria-expanded={open} disabled={!run.tail.length} onClick={() => setPicked(!open)}>
        <StatusDot tone={RUN_TONE[run.state]} label={RUN_WORDS[run.state]} />
        <span title={run.prompt}>{run.prompt}</span>
        <time dateTime={new Date(ended).toISOString()}>{dayAndTime(ended, now)}{run.startedAt ? `, ${lengthWords(ended - run.startedAt)}` : ""}</time>
        <ChevronRight size={14} className={`usage-agent-chevron ${open ? "is-open" : ""}`} style={run.tail.length ? undefined : { visibility: "hidden" }} aria-hidden="true" />
      </button>
      {said && !(open && reply.length) ? <p className="bot-past-said">{said}</p> : null}
      {open ? (
        <>
          {run.note && reply.length ? <p className="bot-past-said">{run.note}</p> : null}
          {reply.map((block, index) => (block.fixed ? <pre key={index}>{block.text}</pre> : <p key={index} className="bot-past-reply">{block.text}</p>))}
          {reply.length ? <button type="button" className="bot-past-raw" aria-expanded={screen} onClick={() => setScreen(!screen)}>{screen ? "Hide its terminal" : "Show its terminal"}</button> : null}
          {raw ? <pre className="bot-past-screen" tabIndex={0} aria-label="Its terminal when it ended">{run.tail.join("\n")}</pre> : null}
        </>
      ) : null}
    </li>
  );
}
