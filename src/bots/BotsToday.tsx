import { useNow } from "../tasks/TaskParts";
import { SplitStage } from "../ui/SplitStage";
import { Switch } from "../ui/Switch";
import type { Bot, BotRun } from "./botApi";
import { moodOf, openBotSession } from "./botActions";
import { HAS_BACKGROUND, setBotBackground, useBotBackground } from "./botBackground";
import { BotFace } from "./BotFace";
import { BotsCalendar } from "./BotsCalendar";
import { activeRun, useBots, useBotsUi } from "./botStore";
import { untilWords } from "./botWords";

// Where the crew stands: all of it on the banner, whoever waits for an answer,
// and the calendar with what they did and will do.

const CAST_MAX = 7;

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
  const named = (id: string) => bots.find((bot) => bot.id === id);
  const upcoming = jobs.flatMap((job) => { const bot = named(job.botId); return bot && !bot.paused && job.nextAt !== null ? [{ job, bot, at: job.nextAt }] : []; }).sort((a, b) => a.at - b.at);
  const waiting = runs.flatMap((run) => { const bot = named(run.botId); return bot && run.state === "waiting" ? [{ run, bot }] : []; });
  const first = upcoming[0];
  // Whoever needs you or works stands in front when the banner has no room for all.
  const busy = (bot: Bot) => { const run = activeRun(runs, bot.id); return run ? (run.state === "waiting" ? 0 : 1) : bot.paused ? 3 : 2; };
  const cast = [...bots].sort((a, b) => busy(a) - busy(b)).slice(0, CAST_MAX);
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
                <button type="button" className="btn btn-sm" onClick={() => void act(async () => { await openBotSession(bot); useBotsUi.getState().close(); })}>Answer</button>
              </li>
            ))}
          </ul>
        ) : null}

        <BotsCalendar now={now} />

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
