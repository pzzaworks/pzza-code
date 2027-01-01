import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { ArrowRight, Bot as BotIcon, CalendarClock, Plus, X } from "lucide-react";
import { HubModal } from "../ui/HubModal";
import { SplitStage } from "../ui/SplitStage";
import { useNow } from "../ui/useNow";
import type { Bot, BotRun } from "./botApi";
import { moodOf } from "./botActions";
import { BOT_RECIPES } from "./botRecipes";
import { SOFT_COLORS } from "../../server/lib/bot-mascots.js";
import { BotFace, type BotMood } from "./BotFace";
import { BotForm } from "./BotForm";
import { BotPage } from "./BotPage";
import { BotsToday } from "./BotsToday";
import { activeRun, lastRun, nextJob, useBots, useBotsUi } from "./botStore";
import { shortWhen, untilWords } from "./botWords";
import { refreshTelegram, useTelegram } from "./telegram";
import { TelegramMark, TelegramPage } from "./TelegramPage";
import "../ui/SplitWindow.css";
import "../tasks/Tasks.css";
import "./Bots.css";

// The Bots window: the crew on the left; beside it the chat with one of them,
// the calendar of all, or the form that makes one. Without a bot yet it opens
// on a few to start from.

export function BotsWindow() {
  const view = useBotsUi((state) => state.view);
  const problem = useBotsUi((state) => state.problem);
  const { bots, runs, loaded, error } = useBots();
  // Until one is picked: whoever needs you or works, then the one heard from last. It stays while the window is open.
  const latest = useRef<string | null>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  if (!bots.some((bot) => bot.id === latest.current)) latest.current = [...bots].sort((a, b) => heardAt(runs, b) - heardAt(runs, a))[0]?.id ?? null;
  const wanted = view.kind === "bot" || view.kind === "edit" ? view.id : view.kind === "crew" ? latest.current : null;
  const picked = bots.find((bot) => bot.id === wanted);
  const main = view.kind === "new" ? <BotForm key="new" draft={view.draft} />
    : view.kind === "edit" && picked ? <BotForm key={picked.id} bot={picked} />
    : picked ? <BotPage key={picked.id} bot={picked} draft={view.kind === "bot" ? view.draft : undefined} inputRef={input} />
    : bots.length && view.kind === "telegram" ? <TelegramPage own={view.own} />
    : bots.length ? <BotsToday />
    : loaded ? <Welcome /> : <p className="usage-empty bots-waking">{error ?? "Waking the bots…"}</p>;
  return (
    <HubModal onClose={() => useBotsUi.getState().close()} title="Bots" icon={BotIcon} initialFocusRef={input} className="sw-modal bots-window">
      <div className="sw">
        {bots.length ? <Crew bots={bots} selected={picked?.id} onPick={() => requestAnimationFrame(() => input.current?.focus({ preventScroll: true }))} /> : null}
        <section className="sw-main" aria-label={picked?.name ?? "Bots"}>
          {main}
          {problem ?? (loaded ? error : null) ? (
            <div className="sw-notice">
              <div className="set-note task-notice is-error" role="alert">
                <span>{problem ?? error}</span>
                {problem ? <button type="button" className="dismiss-btn" aria-label="Dismiss" onClick={() => useBotsUi.setState({ problem: null })}><X size={14} aria-hidden="true" /></button> : null}
              </div>
            </div>
          ) : null}
        </section>
      </div>
    </HubModal>
  );
}

/** When there was last something new from a bot; one at work comes before all, one that asks before that. */
function heardAt(runs: readonly BotRun[], bot: Bot): number {
  const active = activeRun(runs, bot.id);
  return active ? (active.state === "waiting" ? Number.MAX_SAFE_INTEGER : Number.MAX_SAFE_INTEGER - 1) : lastRun(runs, bot.id)?.endedAt ?? 0;
}

/** `onPick`: a bot was clicked, and the next thing is to write to it; the keyboard stays in the list. */
function Crew({ bots, selected, onPick }: { bots: readonly Bot[]; selected: string | undefined; onPick: () => void }) {
  const view = useBotsUi((state) => state.view.kind);
  const today = view === "today";
  const { runs, jobs } = useBots();
  const { chats, pairing } = useTelegram();
  const troubled = chats.some((chat) => chat.problem);
  // Their Telegram bots look like them, so they hear of a new name or mascot.
  const looks = JSON.stringify(bots.map(({ id, name, mascot, color, agent }) => [id, name, mascot, color, agent.id]));
  useEffect(() => { void refreshTelegram(); }, [looks]);
  const now = useNow(true, 15000);
  const rail = useRef<HTMLElement>(null);
  const { go } = useBotsUi.getState();
  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if ((event.key !== "ArrowUp" && event.key !== "ArrowDown") || !(event.target instanceof HTMLElement)) return;
    const rows = [...(rail.current?.querySelectorAll<HTMLElement>(".sw-item") ?? [])];
    const target = rows[rows.indexOf(event.target) + (event.key === "ArrowDown" ? 1 : -1)];
    if (!target) return;
    event.preventDefault();
    target.focus();
  };
  const doing = (bot: Bot) => {
    const run = activeRun(runs, bot.id);
    if (run) return run.state === "waiting" ? "Needs you" : run.state === "starting" ? "Waking up" : "Working";
    if (bot.paused) return "Paused";
    const said = lastRun(runs, bot.id)?.said;
    if (said) return said;
    const next = nextJob(jobs, bot.id);
    return next?.nextAt ? `Wakes ${untilWords(next.nextAt, now)}` : "Asleep";
  };
  return (
    <nav className={`sw-rail ${view === "crew" ? "is-shown" : ""}`} aria-label="Bots" ref={rail} onKeyDown={onKeyDown}>
      <div className="sw-rail-head">
        <button type="button" className={`btn ${view === "new" ? "btn-on" : ""}`} onClick={() => go({ kind: "new" })}><Plus size={14} aria-hidden="true" />New bot</button>
      </div>
      <div className="sw-rail-list">
        <button type="button" className={`sw-item bot-row bot-row-place ${today ? "is-selected" : ""}`} aria-current={today || undefined} onClick={() => go({ kind: "today" })}>
          <span className="bot-row-face"><CalendarClock size={19} strokeWidth={1.7} aria-hidden="true" /></span>
          <span className="bot-row-name">Calendar</span>
        </button>
        {bots.map((bot) => {
          const run = activeRun(runs, bot.id);
          const heard = run ? null : lastRun(runs, bot.id)?.endedAt;
          return (
            <button key={bot.id} type="button" className={`sw-item bot-row ${bot.id === selected ? "is-selected" : ""} ${run?.state === "waiting" ? "is-waiting" : ""}`} aria-current={bot.id === selected || undefined} onClick={(event) => { go({ kind: "bot", id: bot.id }); if (event.detail) onPick(); }}>
              <span className="bot-row-face"><BotFace agent={bot.agent.id} mascot={bot.mascot} color={bot.color} mood={moodOf(run)} size={bot.mascot === "agent" ? 26 : 34} /></span>
              <span className="bot-row-name">{bot.name}</span>
              {heard ? <time className="bot-row-time" dateTime={new Date(heard).toISOString()}>{shortWhen(heard, now)}</time> : null}
              <span className="bot-row-doing">{doing(bot)}</span>
            </button>
          );
        })}
      </div>
      <div className="sw-rail-foot">
        <button type="button" className={`sw-item bot-row ${view === "telegram" ? "is-selected" : ""} ${troubled ? "is-waiting" : ""}`} aria-current={view === "telegram" || undefined} onClick={() => go({ kind: "telegram" })}>
          <span className="bot-row-face"><TelegramMark /></span>
          <span className="bot-row-name">Telegram</span>
          <span className="bot-row-doing">{troubled ? "Needs a look" : pairing ? "Connecting" : !chats.length ? "Not connected" : chats.length === bots.length ? (bots.length === 1 ? "Connected" : "All connected") : `${chats.length} of ${bots.length} connected`}</span>
        </button>
      </div>
    </nav>
  );
}

const shuffled = <T,>(items: readonly T[]): T[] => items.map((item) => ({ item, at: Math.random() })).sort((a, b) => a.at - b.at).map(({ item }) => item);
/** Only one of the four naps while the others are up to something. */
const WELCOME_MOODS: readonly BotMood[] = ["working", "awake", "working", "asleep"];

function Welcome() {
  const { go } = useBotsUi.getState();
  // Other colors and moods every time it opens; a bot made from one keeps its color.
  const [crew] = useState(() => {
    const colors = shuffled(SOFT_COLORS), moods = shuffled(WELCOME_MOODS);
    return BOT_RECIPES.map((recipe, index) => ({ recipe: { ...recipe, color: colors[index] }, mood: moods[index % moods.length] }));
  });
  return (
    <div className="sw-scroll">
      <div className="bots-welcome">
        <SplitStage seed={29}>
          <div className="bots-welcome-cast">
            {crew.map(({ recipe, mood }) => <BotFace key={recipe.name} agent={recipe.agent} mascot={recipe.mascot} color={recipe.color} mood={mood} size={68} />)}
          </div>
          <h2>Give an agent a name and a job</h2>
          <p>A bot is an agent with its own session, folder and system prompt. Ask it now, set it for tonight, or have it come back every Monday.</p>
          <button type="button" className="btn btn-accent" onClick={() => go({ kind: "new" })}><Plus size={14} aria-hidden="true" />New bot</button>
        </SplitStage>
        <h3 className="bot-heading">Or start from one of these</h3>
        <ul className="bot-recipes">
          {crew.map(({ recipe, mood }) => (
            <li key={recipe.name}>
              <button type="button" onClick={() => go({ kind: "new", draft: recipe })}>
                <BotFace agent={recipe.agent} mascot={recipe.mascot} color={recipe.color} mood={mood} size={38} />
                <span><strong>{recipe.name}</strong><span>{recipe.blurb}</span></span>
                <ArrowRight size={15} aria-hidden="true" />
              </button>
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}
