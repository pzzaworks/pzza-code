import { Fragment, memo, useEffect, useState, type ReactNode, type RefObject } from "react";
import { CalendarClock, Paperclip, X } from "lucide-react";
import { turnSoFar } from "../../server/lib/agent-last-words.js";
import { dayValue } from "../ui/calendar";
import { openWebPage } from "../tileGit";
import { splitAttached } from "../ui/promptFileList";
import { answerBot, fetchBotOutput, fetchBotQuestion, fetchBotScreen, stopRun, type Bot, type BotJob, type BotQuestion, type BotReply, type BotRun } from "./botApi";
import { BotFace } from "./BotFace";
import { useBotHistory } from "./botHistory";
import { MoreLines } from "./MoreLines";
import { useBotsUi } from "./botStore";
import { clock, dayAndTime, lengthWords, scheduleWords, sentence } from "./botWords";

// The conversation with a bot: every order it got, whoever or whatever gave it,
// with its answer under it. While it works it says how far it is, and what it
// asks is answered with a button.

const LIVE_MS = 1500, QUESTION_MS = 2500;
const TURNS_FIRST = 8, TURNS_STEP = 20;
/** How many ended runs of a bot the list has in full (server/lib/bots.js); older ones are in the history. */
const RUNS_KEPT = 30;
/** An order longer than this is folded: a job's says the same every day. */
const LONG_ORDER = 260;

type Turn = Pick<BotRun, "id" | "jobId" | "prompt" | "state" | "note" | "said" | "output" | "startedAt" | "endedAt">;

export function BotChat({ bot, runs, jobs, active, now, scroller, onOpen, children }: {
  bot: Bot; runs: readonly BotRun[]; jobs: readonly BotJob[]; active: BotRun | undefined; now: number;
  scroller: RefObject<HTMLDivElement>; onOpen: () => void;
  /** What stands at the end of the conversation: how it moves or gets ready. */
  children?: ReactNode;
}) {
  const [shown, setShown] = useState(TURNS_FIRST);
  const ended = runs.filter((run) => run.endedAt !== null).sort((a, b) => (b.endedAt ?? 0) - (a.endedAt ?? 0));
  const queued = runs.filter((run) => run.state === "queued").sort((a, b) => a.at - b.at);
  const older = useBotHistory({ bot: bot.id, count: shown > ended.length ? shown + 1 : 0 });
  const all: Turn[] = [...ended, ...older.runs.filter((run) => !ended.some((item) => item.id === run.id)).map((run) => ({ ...run, jobId: null, note: null, output: false }))];
  const more = all.length > shown || older.more || (!older.loaded && ended.length >= RUNS_KEPT);
  const turns = all.slice(0, shown).reverse();
  const { act } = useBotsUi.getState();
  const jobOf = (turn: Turn) => jobs.find((job) => job.id === turn.jobId);
  const askedAt = (turn: Turn) => turn.startedAt ?? turn.endedAt ?? 0;
  const day = (at: number) => dayValue(new Date(at));
  return (
    // Turned around in the styles, so it opens at its end and stays there while something is added.
    <div className="bot-chat" ref={scroller}>
      <div className="bot-chat-lines" role="log" aria-label={`Conversation with ${bot.name}`}>
        {turns.length || active || queued.length ? null : (
          <div className="bot-chat-empty">
            <BotFace agent={bot.agent.id} mascot={bot.mascot} color={bot.color} mood="awake" size={bot.mascot === "agent" ? 72 : 112} />
            <h3>What should {bot.name} do?</h3>
            <p>Write it below. It answers here, also when it takes a while and you go back to your terminals.</p>
          </div>
        )}
        {more ? <MoreLines onClick={() => setShown(shown === TURNS_FIRST ? TURNS_STEP : shown + TURNS_STEP)}>Show earlier</MoreLines> : null}
        {turns.map((turn, index) => (
          <Fragment key={turn.id}>
            {index === 0 || day(askedAt(turns[index - 1])) !== day(askedAt(turn)) ? <DayLine at={askedAt(turn)} now={now} /> : null}
            <Order prompt={turn.prompt} job={jobOf(turn)} planned={turn.jobId !== null} now={now} />
            <Answer bot={bot} turn={turn} />
          </Fragment>
        ))}
        {active ? (
          <>
            {turns.length && day(askedAt(turns[turns.length - 1])) === day(active.startedAt ?? now) ? null : <DayLine at={active.startedAt ?? now} now={now} />}
            <Order prompt={active.prompt} job={jobOf(active)} planned={active.jobId !== null} now={now} />
            <Live key={active.id} bot={bot} run={active} now={now} onOpen={onOpen} />
          </>
        ) : null}
        {queued.map((run) => (
          <Order key={run.id} prompt={run.prompt} job={jobOf(run)} planned={run.jobId !== null} now={now}
            waits={run.note ?? (active ? "Does this next" : "Starts in a moment")} onTakeBack={() => void act(() => stopRun(run.id))} />
        ))}
        {children}
      </div>
    </div>
  );
}

const DayLine = ({ at, now }: { at: number; now: number }) => <p className="bot-chat-day">{sentence(dayAndTime(at, now).replace(/ [\d:]+$/, ""))}</p>;

/** What it was asked, by you or by a job of its schedule. */
function Order({ prompt, job, planned, now, waits, onTakeBack }: { prompt: string; job: BotJob | undefined; planned: boolean; now: number; waits?: string; onTakeBack?: () => void }) {
  const [open, setOpen] = useState(false);
  const { words, paths } = splitAttached(prompt);
  const long = words.length > LONG_ORDER || words.split("\n").length > 5;
  return (
    <div className={`bot-order ${waits ? "is-waiting" : ""}`}>
      <div className="bot-order-text">
        {words ? <p className={long && !open ? "is-folded" : ""}>{words}</p> : null}
        {long ? <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}>{open ? "Show less" : "Show all"}</button> : null}
        {paths.map((path) => <p key={path} className="bot-order-file" title={path}><Paperclip size={12} aria-hidden="true" />{path.split("/").pop()}</p>)}
      </div>
      {planned ? <p className="bot-turn-note"><CalendarClock size={12} aria-hidden="true" />{job ? sentence(scheduleWords(job.when, now)) : "From its schedule"}</p> : null}
      {waits ? <p className="bot-turn-note">{waits}{onTakeBack ? <button type="button" className="icon-btn" aria-label="Take it back" title="Take it back" onClick={onTakeBack}><X size={12} aria-hidden="true" /></button> : null}</p> : null}
    </div>
  );
}

// A run that ended never changes, so its answer is read once.
const answers = new Map<string, Promise<BotReply>>();
const ANSWERS_KEPT = 80;
function answerOf(id: string): Promise<BotReply> {
  let read = answers.get(id);
  if (!read) {
    read = fetchBotOutput(id);
    answers.set(id, read);
    read.catch(() => answers.delete(id));
    const [oldest] = answers.keys();
    if (answers.size > ANSWERS_KEPT) answers.delete(oldest);
  }
  return read;
}

/** What came of an order: all of its answer, or in short until that is read. */
const Answer = memo(function Answer({ bot, turn }: { bot: Bot; turn: Turn }) {
  const [reply, setReply] = useState<BotReply | "unread" | null>(null);
  const [tries, setTries] = useState(0);
  useEffect(() => {
    if (!turn.output) return;
    let current = true;
    void answerOf(turn.id).then((read) => { if (current) setReply(read); }, () => { if (current) setReply("unread"); });
    return () => { current = false; };
  }, [turn.id, turn.output, tries]);
  const { state, note, said, startedAt, endedAt } = turn;
  const blocks = Array.isArray(reply) && reply.length ? reply : said ? [{ fixed: false, text: said }] : [];
  const trouble = state === "done" ? null : note ?? (state === "failed" ? "It could not finish this." : state === "stopped" ? "Stopped." : "It missed this one.");
  return (
    <Said bot={bot} mood="awake">
      <Blocks blocks={blocks} />
      {trouble ? <p className={state === "failed" ? "bot-said-trouble" : "bot-said-quiet"}>{trouble}</p> : blocks.length ? null : <p className="bot-said-quiet">Done, without a word.</p>}
      <p className="bot-turn-note">
        {endedAt ? <time dateTime={new Date(endedAt).toISOString()} title={startedAt && state !== "missed" ? `Took ${lengthWords(endedAt - startedAt)}` : undefined}>{clock(endedAt)}</time> : null}
        {reply === "unread" ? <button type="button" onClick={() => { setReply(null); setTries(tries + 1); }}>Its device did not answer. Read all of it</button> : null}
      </p>
    </Said>
  );
});

/** What it says and does right now, and what it needs to know. */
function Live({ bot, run, now, onOpen }: { bot: Bot; run: BotRun; now: number; onOpen: () => void }) {
  const [turn, setTurn] = useState<{ reply: BotReply; step: string | null }>({ reply: [], step: null });
  const working = run.state === "working";
  useEffect(() => {
    if (!working) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const read = async () => {
      // A missed reading keeps what is shown; the next one is a moment away.
      const lines = await fetchBotScreen(bot.id, controller.signal).catch(() => null);
      if (controller.signal.aborted) return;
      if (lines) setTurn(turnSoFar(lines, bot.agent.id, run.prompt));
      timer = setTimeout(() => void read(), LIVE_MS);
    };
    void read();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [bot.id, bot.agent.id, run.prompt, working]);
  if (run.state === "waiting") return <Asks bot={bot} run={run} onOpen={onOpen} />;
  return (
    <Said bot={bot} mood="working">
      <Blocks blocks={turn.reply} />
      <p className="bot-doing">
        <span>{run.state === "starting" ? "Waking up" : turn.step ?? "Working on it"}</span>
        {run.startedAt && run.state !== "starting" ? <time>{lengthWords(now - run.startedAt)}</time> : null}
      </p>
    </Said>
  );
}

function Asks({ bot, run, onOpen }: { bot: Bot; run: BotRun; onOpen: () => void }) {
  // undefined until it was read; null when it has no options to pick from.
  const [question, setQuestion] = useState<BotQuestion | null | undefined>(undefined);
  const [answering, setAnswering] = useState<number | null>(null);
  const { act } = useBotsUi.getState();
  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const read = async () => {
      const asked = await fetchBotQuestion(bot.id, controller.signal).catch(() => undefined);
      if (controller.signal.aborted) return;
      if (asked !== undefined) setQuestion(asked);
      timer = setTimeout(() => void read(), QUESTION_MS);
    };
    void read();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [bot.id]);
  const pick = async (mark: string, option: number) => {
    if (answering !== null) return;
    setAnswering(option);
    await act(() => answerBot(bot.id, mark, option));
    setAnswering(null);
  };
  return (
    <Said bot={bot} mood="waiting">
      {question ? <Blocks blocks={question.said} /> : null}
      <div className="bot-question" role="group" aria-label={`${bot.name} needs an answer`}>
        <p>{question?.text ? flush(question.text) : (run.note ?? "It stopped to ask something.")}</p>
        {question ? (
          <div className="bot-question-options">
            {question.options.map((option, index) => (
              <button key={`${question.mark}:${index}`} type="button" className="btn" disabled={answering !== null} aria-busy={answering === index} onClick={() => void pick(question.mark, index)}>{option}</button>
            ))}
          </div>
        ) : question === null ? (
          <>
            <p className="bot-said-quiet">There is nothing to pick from here, as with a sign-in. Answer it where {bot.name} works.</p>
            <div className="bot-question-options"><button type="button" className="btn" onClick={onOpen}>Open it in a tile</button></div>
          </>
        ) : null}
      </div>
    </Said>
  );
}

function Said({ bot, mood, children }: { bot: Bot; mood: "awake" | "working" | "waiting"; children: ReactNode }) {
  return (
    <div className="bot-said">
      <span className="bot-said-face"><BotFace agent={bot.agent.id} mascot={bot.mascot} color={bot.color} mood={mood} size={bot.mascot === "agent" ? 24 : 32} /></span>
      <div className="bot-said-text">{children}</div>
    </div>
  );
}

/** Without the margin the text stood in on its screen. */
function flush(text: string): string {
  const rows = text.split("\n");
  const margin = Math.min(...rows.filter((row) => row.trim()).map((row) => row.length - row.trimStart().length));
  return rows.map((row) => row.slice(margin)).join("\n");
}

const Blocks = ({ blocks }: { blocks: BotReply }) => <>{blocks.map((block, index) => (block.fixed ? <pre key={index} tabIndex={0}>{block.text}</pre> : <p key={index}>{linked(block.text)}</p>))}</>;

const LINK = /(https?:\/\/[^\s<>"'`]*[^\s<>"'`.,;:!?)\]}])/;
/** The text with its web addresses to click. */
const linked = (text: string): ReactNode => text.split(LINK).map((part, index) => (index % 2 ? <a key={index} href={part} onClick={(event) => { event.preventDefault(); openWebPage(part); }}>{part}</a> : part));
