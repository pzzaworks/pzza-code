import { nextBotRun } from "../../server/lib/bot-schedule.js";
import { StatusDot, useNow } from "../tasks/TaskParts";
import { agentLastWords } from "../../server/lib/agent-last-words.js";
import { SplitStage } from "../ui/SplitStage";
import { Switch } from "../ui/Switch";
import type { Bot, BotJob, BotRun } from "./botApi";
import { moodOf, openBotSession } from "./botActions";
import { HAS_BACKGROUND, setBotBackground, useBotBackground } from "./botBackground";
import { BotFace } from "./BotFace";
import { activeRun, useBots, useBotsUi } from "./botStore";
import { RUN_TONE, RUN_WORDS, clock, dayAndTime, lengthWords, untilWords } from "./botWords";

// The day: the crew on the banner, a lane per bot from six hours back to
// eighteen ahead for each that has something there (what it did is a bar as long as it took, what it will do a
// mark), and the last things they said.

const HOUR = 3600000;
const BACK = 6 * HOUR, SPAN = 24 * HOUR;
const LIST_MAX = 6, CAST_MAX = 7;

/** Every time a job is due up to `until`; a job every few minutes fills its lane and no more. */
function dueTimes(job: BotJob, until: number): number[] {
  const times: number[] = [];
  let at = job.nextAt;
  while (at !== null && at < until && times.length < 100) {
    times.push(at);
    at = nextBotRun(job.when, at, at);
  }
  return times;
}

function headline(bots: readonly Bot[], runs: readonly BotRun[]): string {
  const of = (test: (run: BotRun) => boolean) => bots.filter((bot) => { const run = activeRun(runs, bot.id); return !!run && test(run); });
  const say = (list: readonly Bot[], one: string, many: string) => (list.length === 1 ? `${list[0].name} ${one}` : `${list.length} bots ${many}`);
  const waiting = of((run) => run.state === "waiting"), working = of((run) => run.state !== "waiting");
  if (waiting.length) return say(waiting, "needs you", "need you");
  if (working.length) return say(working, "is working", "are working");
  return bots.length === 1 ? `${bots[0].name} is asleep` : "Everyone is asleep";
}

export function BotsToday() {
  const { bots, jobs, runs } = useBots();
  const now = useNow(true, 10000);
  const { go, act } = useBotsUi.getState();
  const from = now - BACK, until = from + SPAN;
  const place = (at: number) => `${Math.min(100, Math.max(0, ((at - from) / SPAN) * 100))}%`;
  const hours = Array.from({ length: 9 }, (_, index) => new Date(from).setHours(Math.ceil((new Date(from).getHours() + 1) / 3) * 3 + index * 3, 0, 0, 0)).filter((at) => at < until - HOUR / 2);
  const named = (id: string) => bots.find((bot) => bot.id === id);
  const upcoming = jobs.flatMap((job) => { const bot = named(job.botId); return bot && !bot.paused && job.nextAt !== null ? [{ job, bot, at: job.nextAt }] : []; }).sort((a, b) => a.at - b.at);
  const waiting = runs.flatMap((run) => { const bot = named(run.botId); return bot && run.state === "waiting" ? [{ run, bot }] : []; });
  const lately = runs.flatMap((run) => { const bot = named(run.botId); return bot && run.endedAt !== null ? [{ run, bot, at: run.endedAt }] : []; }).sort((a, b) => b.at - a.at).slice(0, LIST_MAX);
  const first = upcoming[0];
  // Whoever needs you or works stands in front when the banner has no room for all.
  const busy = (bot: Bot) => { const run = activeRun(runs, bot.id); return run ? (run.state === "waiting" ? 0 : 1) : bot.paused ? 3 : 2; };
  const cast = [...bots].sort((a, b) => busy(a) - busy(b)).slice(0, CAST_MAX);
  const lanes = bots.map((bot) => ({
    bot, active: activeRun(runs, bot.id),
    past: runs.filter((run) => run.botId === bot.id && run.state !== "queued" && (run.endedAt ?? now) > from),
    due: jobs.filter((job) => job.botId === bot.id && job.enabled && !bot.paused).flatMap((job) => dueTimes(job, until).map((at) => ({ job, at }))),
  })).filter((lane) => lane.past.length || lane.due.length);
  return (
    <div className="sw-scroll">
      <SplitStage seed={29} className="bots-today-stage" back={{ label: "All bots", run: () => go({ kind: "crew" }) }}>
        <div className="sw-stage-who">
          <h2>{headline(bots, runs)}</h2>
          <p>{first ? `Next up: ${first.bot.name}, ${untilWords(first.at, now)}.` : "Nothing is planned. Give a bot something for later, and it shows up here."}</p>
        </div>
        <div className="bots-cast">
          {cast.map((bot) => {
            const run = activeRun(runs, bot.id);
            return <button key={bot.id} type="button" title={bot.name} aria-label={`Open ${bot.name}`} onClick={() => go({ kind: "bot", id: bot.id })}><BotFace agent={bot.agent.id} mascot={bot.mascot} color={bot.color} mood={moodOf(run)} size={cast.length > 5 ? 56 : 76} /></button>;
          })}
        </div>
      </SplitStage>
      <div className="bots-page">
        {waiting.length ? (
          <ul className="bot-lines bot-asks">
            {waiting.map(({ run, bot }) => (
              <li key={run.id}>
                <BotFace agent={bot.agent.id} mascot={bot.mascot} color={bot.color} mood="waiting" size={34} />
                <button type="button" className="bot-line" onClick={() => go({ kind: "bot", id: bot.id })}><strong>{bot.name}</strong><span>{run.note ?? "It stopped to ask something."}</span></button>
                <button type="button" className="btn btn-sm" onClick={() => void act(async () => { openBotSession(bot); useBotsUi.getState().close(); })}>Answer</button>
              </li>
            ))}
          </ul>
        ) : null}

        {lanes.length ? <div className="bot-day" style={{ ["--now-part" as string]: BACK / SPAN }}>
          <div className="bot-hours" aria-hidden="true">
            <div>{hours.map((at) => <span key={at} style={{ left: place(at) }}>{clock(at)}</span>)}</div>
          </div>
          {lanes.map(({ bot, active, past, due }) => {
            const says = [active ? RUN_WORDS[active.state] : bot.paused ? "Paused" : "Asleep", `${past.length} ${past.length === 1 ? "run" : "runs"} in the last six hours`, `${due.length} ahead`].join(", ");
            return (
              <button key={bot.id} type="button" className={`bot-lane ${bot.paused ? "is-paused" : ""}`} aria-label={`${bot.name}: ${says}`} onClick={() => go({ kind: "bot", id: bot.id })}>
                <span className="bot-lane-name">{bot.name}</span>
                <span className="bot-lane-track">
                  {hours.map((at) => <span key={at} className="bot-lane-hour" style={{ left: place(at) }} />)}
                  {past.map((run) => {
                    const start = run.startedAt ?? run.at, end = run.endedAt ?? now;
                    return <span key={run.id} className={`bot-bar task-tone-${RUN_TONE[run.state]} ${run.state === "missed" ? "is-missed" : ""}`} title={`${clock(start)} ${RUN_WORDS[run.state]}: ${run.prompt.slice(0, 120)}`}
                      style={{ left: place(start), width: `calc(${((Math.max(0, end - Math.max(start, from))) / SPAN) * 100}% + 4px)` }} />;
                  })}
                  {due.map(({ job, at }) => <span key={`${job.id}:${at}`} className="bot-due" title={`${dayAndTime(at, now)}: ${job.prompt.slice(0, 120)}`} style={{ left: place(at) }} />)}
                </span>
              </button>
            );
          })}
        </div> : null}

        <section aria-labelledby="bots-lately">
          <h3 id="bots-lately" className="bot-heading">Lately</h3>
          {lately.length ? (
            <ul className="bot-lines">
              {lately.map(({ run, bot, at }) => (
                <li key={run.id}>
                  <BotFace agent={bot.agent.id} mascot={bot.mascot} color={bot.color} mood="awake" size={bot.mascot === "agent" ? 24 : 32} />
                  <button type="button" className="bot-line" onClick={() => go({ kind: "bot", id: bot.id })}>
                    <strong>{bot.name}{run.state === "done" ? null : <StatusDot tone={RUN_TONE[run.state]} label={RUN_WORDS[run.state]} />}</strong>
                    <span>{run.note ?? agentLastWords(run.tail, bot.agent.id) ?? run.prompt}</span>
                  </button>
                  <time className="bot-next" dateTime={new Date(at).toISOString()} title={run.startedAt ? `Took ${lengthWords(at - run.startedAt)}` : undefined}>{dayAndTime(at, now)}</time>
                </li>
              ))}
            </ul>
          ) : <p className="bot-none">Nothing done yet.</p>}
        </section>

        {HAS_BACKGROUND ? <Background on="Quit any time: jobs still start on time while this Mac is awake, and you read what they did when you come back." off="Jobs wait until you open PzzaCode again." /> : null}
      </div>
    </div>
  );
}

/** Whether the crew goes on when the app is closed, and why it cannot when it cannot. */
export function Background({ on: whenOn, off: whenOff }: { on: string; off: string }) {
  const { on, problem } = useBotBackground();
  return (
    <div className="bot-background">
      <Switch small on={on} title="Keep working while PzzaCode is closed" onToggle={() => setBotBackground(!on)} />
      <div>
        <p>Keep working while PzzaCode is closed</p>
        <p className={`bot-note ${on && problem ? "is-warning" : ""}`} role={on && problem ? "alert" : undefined}>
          {on ? problem ?? whenOn : whenOff}
        </p>
      </div>
    </div>
  );
}
