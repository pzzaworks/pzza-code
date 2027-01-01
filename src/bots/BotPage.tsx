import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { ArrowLeft, ArrowUp, CalendarClock, Check, Ellipsis, Pause, Pencil, Play, Square, SquareArrowOutUpRight, Trash2, X } from "lucide-react";
import { deviceNameFor } from "../devices";
import { IS_MAC } from "../shortcuts";
import { confirmAction } from "../state/confirmations";
import { draftText, keepDraftText } from "../state/draftText";
import { useStore } from "../state/store";
import { StatusDot, TaskMenu } from "../tasks/TaskParts";
import { useNow } from "../ui/useNow";
import { Segmented } from "../ui/Segmented";
import { usePromptFiles } from "../ui/PromptFiles";
import { useAutoGrow } from "../ui/useAutoGrow";
import { askBot, pauseBot, removeBot, retryBotSetup, stopRun, updateJob, type Bot, type BotJob } from "./botApi";
import { openBotSession } from "./botActions";
import { BotChat } from "./BotChat";
import { PROMPT_MAX } from "./BotComposer";
import { BotJobs } from "./BotJobs";
import { activeRun, nextJob, useBots, useBotsUi, type BotDraft } from "./botStore";
import { BotWhen, planFrom, planSchedule } from "./BotWhen";
import { chatUrl, connectTelegram, openTelegram, useTelegram } from "./telegram";
import { TelegramMark } from "./TelegramPage";
import { RUN_TONE, lengthWords, scheduleWords, untilWords } from "./botWords";
import "./BotChat.css";

// One bot: the conversation with it, what it does by itself, and the box to
// write to it, now or for later.

/** What was written to each bot and not sent yet, for when its page comes back. */
const unsent = new Map<string, { prompt: string; plan: ReturnType<typeof planFrom>; tab: "chat" | "jobs" }>();
/** Drafts that were put in the field once: the view that brought one outlives the page. */
const taken = new WeakSet<BotDraft>();

export function BotPage({ bot, draft, inputRef: input }: { bot: Bot; draft?: BotDraft; inputRef: RefObject<HTMLTextAreaElement> }) {
  const telegramChat = useTelegram((state) => state.chats.find((item) => item.bot === bot.id));
  const reachable = useTelegram((state) => state.loaded);
  const devices = useStore((state) => state.devices);
  const runs = useBots((state) => state.runs).filter((run) => run.botId === bot.id);
  const jobs = useBots((state) => state.jobs).filter((job) => job.botId === bot.id).sort((a, b) => (a.nextAt ?? Infinity) - (b.nextAt ?? Infinity));
  const active = activeRun(runs, bot.id);
  const now = useNow(true, active ? 1000 : 15000);
  const { go, act } = useBotsUi.getState();
  const [start] = useState(() => (draft && !taken.has(draft) ? { prompt: draft.prompt ?? "", plan: planFrom(draft.when), tab: "chat" as const } : unsent.get(bot.id)));
  const [tab, setTab] = useState<"chat" | "jobs">(start?.tab ?? "chat");
  const [prompt, setPrompt] = useState(start?.prompt ?? draftText(`bot:${bot.id}`) ?? "");
  const [plan, setPlan] = useState(() => start?.plan ?? planFrom(undefined));
  const [editing, setEditing] = useState<string | null>(null);
  useEffect(() => { if (draft) taken.add(draft); }, [draft]);
  useEffect(() => {
    // A job being changed keeps its own text among the jobs.
    if (prompt.trim() && !editing) unsent.set(bot.id, { prompt, plan, tab });
    else unsent.delete(bot.id);
    keepDraftText(`bot:${bot.id}`, prompt.trim() && !editing ? prompt : "");
  }, [bot.id, prompt, plan, tab, editing]);
  const [sending, setSending] = useState(false);
  const scroller = useRef<HTMLDivElement>(null);
  const latest = useRef(prompt);
  latest.current = prompt;
  useAutoGrow(input, prompt, { minLines: 1, maxLines: 10 });
  const next = nextJob(jobs, bot.id);
  const { when, problem } = planSchedule(plan, now);
  const editedJob = jobs.find((job) => job.id === editing);
  const later = plan.mode !== "now";
  const box = useRef<HTMLDivElement>(null);
  // The box floats over the conversation, so that one ends as far up as the box is tall.
  const page = useRef<HTMLDivElement>(null);
  const write = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const footer = write.current;
    if (!footer) return;
    const measure = () => page.current?.style.setProperty("--write-height", `${footer.offsetHeight}px`);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(footer);
    return () => observer.disconnect();
  }, []);
  // Only a message takes files: a job can run long after the copies on its device are gone.
  const attaches = !later && (!bot.setup || bot.setup.state === "remark") && !bot.waits;
  const files = usePromptFiles({ id: bot.id, box, enabled: attaches && !sending, onProblem: (problem) => { if (problem) void act(() => Promise.reject(new Error(problem))); } });

  const reset = (mode: "now" | "later") => { setPrompt(""); setPlan({ ...planFrom(undefined), mode }); setEditing(null); };
  // In the chat you write a message, among its jobs a job; what is written stays.
  const show = (to: "chat" | "jobs") => {
    if (to === tab) return;
    setTab(to);
    if (editing) reset(to === "jobs" ? "later" : "now");
    else setPlan({ ...plan, mode: to === "chat" ? "now" : later ? plan.mode : "later" });
  };
  const submit = async () => {
    const text = prompt.trim();
    const withFiles = attaches && files.any;
    if ((!text && !withFiles) || problem || sending) return;
    setSending(true);
    const sent = await act(async () => {
      if (editedJob && when) return updateJob(editedJob.id, text, { when, catchUp: plan.catchUp });
      const [message] = withFiles ? await files.send([text], bot.host, PROMPT_MAX) : [text];
      return askBot(bot.id, message, when ? { when, catchUp: plan.catchUp } : undefined);
    });
    setSending(false);
    if (!sent) return;
    if (withFiles) files.clear();
    // What was planned is seen among the jobs, what was asked at the end of the chat.
    setTab(when ? "jobs" : "chat");
    reset(when ? "later" : "now");
    // What was typed while it was on its way is the next message.
    setPrompt(latest.current.startsWith(prompt) ? latest.current.slice(prompt.length).trimStart() : latest.current);
    if (!when) scroller.current?.scrollTo({ top: 0 });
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
    if (agreed && await act(() => removeBot(bot.id, true))) go({ kind: "crew" });
  };
  const open = async () => { if (await act(() => openBotSession(bot))) useBotsUi.getState().close(); };
  // Its chat, or the first step to one: that goes on in the Telegram page.
  const telegram = async () => {
    if (telegramChat && !telegramChat.problem) return openTelegram(chatUrl(telegramChat));
    const { managed, pairing } = useTelegram.getState();
    go({ kind: "telegram", ...(managed === false && !telegramChat ? { own: bot.id } : {}) });
    if (!telegramChat && managed !== false && pairing?.bot !== bot.id) await act(() => connectTelegram(bot.id));
  };
  const place = bot.host ? ` on ${deviceNameFor(devices, bot.host)}` : "";
  const status = active?.state === "waiting" ? `Needs you${place}` : active?.state === "starting" ? `Waking up${place}`
    : active ? `Working${place}${active.startedAt ? `, ${lengthWords(now - active.startedAt)}` : ""}`
    : bot.paused ? `Paused${place}` : `Asleep${place}${next?.nextAt ? `, wakes ${untilWords(next.nextAt, now)}` : ""}`;
  const planned = when ? scheduleWords(when, now) : "";
  const stops = active && !later && !prompt.trim() && !files.any ? active : undefined;

  return (
    <div className="bot-page" ref={page}>
      <header className="bot-head">
        <button type="button" className="icon-btn sw-back" aria-label="All bots" title="All bots" onClick={() => go({ kind: "crew" })}><ArrowLeft size={15} aria-hidden="true" /></button>
        <div className="bot-head-who">
          <h2>{bot.name}</h2>
          <p role="status" className={active?.state === "waiting" ? "is-waiting" : ""}>{status}</p>
        </div>
        <Segmented value={tab} options={[{ value: "chat", label: "Chat" }, { value: "jobs", label: jobs.length ? `Jobs ${jobs.length}` : "Jobs" }]} onChange={show} ariaLabel="Its chat or its jobs" />
        {reachable ? (
          <button type="button" className="icon-btn" aria-label={telegramChat ? `${bot.name} on Telegram` : `Connect ${bot.name} to Telegram`} title={!telegramChat ? `Give ${bot.name} a chat on Telegram` : telegramChat.problem ?? `Open @${telegramChat.username} in Telegram`} onClick={() => void telegram()}><TelegramMark size={16} /></button>
        ) : null}
        <TaskMenu label={`More for ${bot.name}`} title="More" actions={[
          { id: "edit", label: "Edit", icon: Pencil, run: () => go({ kind: "edit", id: bot.id }) },
          { id: "pause", label: bot.paused ? "Wake" : "Pause its jobs", icon: bot.paused ? Play : Pause, run: async () => { await act(() => pauseBot(bot.id, !bot.paused)); } },
          { id: "open", label: "Open in a tile", icon: SquareArrowOutUpRight, run: open },
          { id: "delete", label: "Delete", icon: Trash2, danger: true, run: remove },
        ]}><Ellipsis size={16} aria-hidden="true" /></TaskMenu>
      </header>

      {tab === "chat" ? (
        <BotChat bot={bot} runs={runs} jobs={jobs} active={active} now={now} scroller={scroller} onOpen={() => void open()}>
          {bot.waits && (!bot.setup || bot.setup.state === "remark") ? <MovingIn bot={bot} /> : null}
          {bot.setup && (!active || bot.setup.state === "offline") ? <Setup bot={bot} onOpen={() => void open()} onRetry={() => void act(() => retryBotSetup(bot.id))} /> : null}
        </BotChat>
      ) : <BotJobs bot={bot} jobs={jobs} now={now} editing={editing} onEdit={edit} onRun={() => show("chat")} onRemoved={(id) => { if (id === editing) reset("later"); }} />}

      <footer className="bot-write" ref={write}>
        {bot.paused ? <p className="bot-write-note">Its jobs wait until you wake it. <button type="button" onClick={() => void act(() => pauseBot(bot.id, false))}>Wake it</button></p> : null}
        <div ref={box} className={`bot-write-box ${later ? "is-planned" : ""} ${files.over ? "takes-files" : ""}`}>
          {attaches ? files.list : null}
          <textarea ref={input} rows={1} className="bot-prompt" value={prompt} maxLength={PROMPT_MAX} aria-label={later ? `What should ${bot.name} do?` : `Message ${bot.name}`}
            placeholder={later ? `Plan a job for ${bot.name}` : active ? `Message ${bot.name}, it gets to it next` : `Message ${bot.name}`}
            onChange={(event) => setPrompt(event.target.value)}
            onPaste={files.onPaste}
            onKeyDown={(event) => {
              if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
              event.preventDefault();
              void submit();
            }} />
          <div className="bot-write-actions">
            {attaches ? files.button : null}
            {later ? <BotWhen plan={plan} onChange={setPlan} now={now} /> : null}
            {editedJob ? <button type="button" className="bot-write-cancel" onClick={() => reset("later")}>Cancel</button>
              : tab === "chat" ? <button type="button" className="icon-btn" aria-label={later ? "Send it now instead" : "Do it later or repeat it"} title={later ? "Send it now instead" : "Do it later or repeat it"} onClick={() => { setPlan({ ...plan, mode: later ? "now" : "later" }); input.current?.focus(); }}>{later ? <X size={15} aria-hidden="true" /> : <CalendarClock size={16} aria-hidden="true" />}</button> : null}
            {later ? <span className="bot-write-gap" /> : null}
            {stops ? <button type="button" className="bot-send" aria-label="Stop" title="Stop" onClick={() => void act(() => stopRun(stops.id))}><Square size={11} fill="currentColor" aria-hidden="true" /></button>
              : later ? <button type="button" className="bot-send" aria-label={editedJob ? "Save the job" : "Plan it"} title={problem ?? (editedJob ? `Save, ${planned}` : plan.mode === "repeat" ? `Repeat it ${planned}` : `Do it ${planned}`)} disabled={!prompt.trim() || !!problem || sending} onClick={() => void submit()}>{editedJob ? <Check size={16} strokeWidth={2.4} aria-hidden="true" /> : <ArrowUp size={17} strokeWidth={2.2} aria-hidden="true" />}</button>
              : <button type="button" className="bot-send" aria-label="Send" title={`Send (Enter, ${IS_MAC ? "⇧" : "Shift+"}Enter for a new line)`} disabled={(!prompt.trim() && !files.any) || sending} onClick={() => void submit()}><ArrowUp size={17} strokeWidth={2.2} aria-hidden="true" /></button>}
          </div>
        </div>
      </footer>
    </div>
  );
}

/** What still keeps it from living on its device. */
function MovingIn({ bot }: { bot: Bot }) {
  const devices = useStore((state) => state.devices);
  return (
    <section className="bot-setup" role="status" aria-label={`${bot.name} is moving`}>
      <StatusDot tone={RUN_TONE.working} live />
      <p>{deviceNameFor(devices, bot.home)} takes over running it soon. {bot.waits}</p>
    </section>
  );
}

/** How it gets ready on the device it moved to. */
function Setup({ bot, onOpen, onRetry }: { bot: Bot; onOpen: () => void; onRetry: () => void }) {
  const devices = useStore((state) => state.devices);
  if (!bot.setup) return null;
  const { state, note } = bot.setup;
  const device = bot.host ? deviceNameFor(devices, bot.host) : "this device";
  const words = state === "copying" ? (bot.host ? `Copying its files to ${device}. Its jobs wait until they are there.` : "Bringing back what it changed on its last device.")
    : state === "folder" ? `Bringing the folder it works in to ${device}.`
    : state === "extensions" ? `Bringing its plugins, skills and MCP servers to ${device}.`
    : state === "memory" ? `Bringing its conversation to ${device}.`
    : state === "opening" ? `Starting it on ${device}.`
    : state === "asks" ? `Its agent has a question on ${device} before it can work there.`
    : state === "offline" ? `${device} does not answer. This is how things were when it last did; the bot goes on there by itself.`
    : note ?? `It could not get ready on ${device}.`;
  return (
    <section className="bot-setup" role="status" aria-label={`${bot.name} on ${device}`}>
      <StatusDot tone={RUN_TONE[state === "failed" || state === "offline" ? "failed" : state === "asks" || state === "remark" ? "waiting" : "working"]} live={state !== "asks" && state !== "failed" && state !== "remark" && state !== "offline"} />
      <p>{words}</p>
      {state === "asks" ? <button type="button" className="btn btn-sm btn-accent" onClick={onOpen}>Answer</button> : state === "failed" || state === "offline" ? <button type="button" className="btn btn-sm" onClick={onRetry}>Try again</button> : state === "remark" ? <button type="button" className="btn btn-sm" onClick={onRetry}>Got it</button> : null}
    </section>
  );
}
