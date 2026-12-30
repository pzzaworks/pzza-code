import { useEffect, useState, type FormEvent } from "react";
import { ArrowLeft, ExternalLink } from "lucide-react";
import { siTelegram } from "simple-icons";
import { SplitStage } from "../ui/SplitStage";
import { Background } from "./BotsToday";
import { HAS_BACKGROUND } from "./botBackground";
import { BotFace } from "./BotFace";
import { useBots, useBotsUi } from "./botStore";
import { QrCode } from "./QrCode";
import { cancelTelegram, connectTelegram, disconnectTelegram, openTelegram, pickFace, refreshTelegram, retryFace, useTelegram, type TelegramStatus } from "./telegram";

// The crew on the user's phone: connecting a Telegram bot, and what it can do
// once it is there.

const PAIRING_MS = 1200, IDLE_MS = 8000;

export const TelegramMark = ({ size = 18 }: { size?: number }) => <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d={siTelegram.path} /></svg>;

export function TelegramPage() {
  const status = useTelegram((state) => state.status);
  const { go } = useBotsUi.getState();
  const pairing = status?.state === "pairing";
  useEffect(() => { void refreshTelegram(true); }, []);
  useEffect(() => {
    const timer = setInterval(() => void refreshTelegram(), pairing ? PAIRING_MS : IDLE_MS);
    return () => clearInterval(timer);
  }, [pairing]);
  return (
    <div className="sw-scroll">
      <div className="bots-page">
        <header className="bots-today-head">
          <button type="button" className="icon-btn sw-back" aria-label="All bots" title="All bots" onClick={() => go({ kind: "crew" })}><ArrowLeft size={15} aria-hidden="true" /></button>
          <div>
            <h2>{status?.state === "on" ? "Your crew is on Telegram" : pairing ? (status.step === "create" ? "Make your bot in Telegram" : `Open @${status.username} and press Start`) : "Text your bots from anywhere"}</h2>
            <p>{status?.state === "on" ? `@${status.username} listens to ${status.owner || "you"} and nobody else.` : pairing ? (status.step === "create" ? "Any name will do: once it is connected it takes the name and picture of your bot. Only you can write to it." : "That tells PzzaCode the bot is yours. It listens to nobody else after that.") : "Give orders, hear when a job is done, and answer a bot that waits for you, all from Telegram."}</p>
          </div>
        </header>
        {status?.state === "on" ? <Connected status={status} /> : pairing ? <Pairing status={status} /> : <Connect problem={status?.problem ?? null} />}
      </div>
    </div>
  );
}

/** The exchange as it looks on the phone, with the user's own first bot in it. */
function Exchange() {
  const bot = useBots((state) => state.bots[0]);
  if (!bot) return null;
  return (
    <SplitStage seed={47} className="tg-stage">
      <div className="tg-chat" role="img" aria-label={`Example: you write “${bot.name}, run the tests”, and ${bot.name} asks before it goes on.`}>
        <p className="tg-mine">{bot.name}, run the tests and fix what fails</p>
        <div className="tg-theirs">
          <BotFace agent={bot.agent.id} mascot={bot.mascot} color={bot.color} mood="waiting" size={44} />
          <div>
            <p><strong>{bot.name}</strong> needs you<code>npm install --save-dev vitest</code></p>
            <div className="tg-taps"><span>Yes</span><span>No</span></div>
          </div>
        </div>
      </div>
    </SplitStage>
  );
}

function Connect({ problem }: { problem: string | null }) {
  const managed = useTelegram((state) => state.managed);
  const { act } = useBotsUi.getState();
  const [busy, setBusy] = useState(false);
  const [own, setOwn] = useState(false);
  const [token, setToken] = useState("");
  const connect = async (value?: string) => {
    setBusy(true);
    if (await act(() => connectTelegram(value))) setToken("");
    setBusy(false);
  };
  const submit = (event: FormEvent) => { event.preventDefault(); if (token.trim() && !busy) void connect(token.trim()); };
  const showOwn = own || managed === false;
  return (
    <>
      <Exchange />
      {problem ? <p className="bot-note is-warning" role="alert">{problem}</p> : null}
      {managed === false ? <p className="bot-note">Connecting with one click is out of reach right now. A bot you make yourself works just the same:</p> : (
        <div className="tg-ways">
          <button type="button" className="btn btn-accent" disabled={busy || managed === null} onClick={() => void connect()}><TelegramMark size={15} />Connect Telegram</button>
          {showOwn ? null : <button type="button" className="btn btn-ghost" onClick={() => setOwn(true)}>Use a bot of my own</button>}
        </div>
      )}
      {showOwn ? (
        <form className="tg-own" onSubmit={submit}>
          <ol>
            <li>Open <button type="button" onClick={() => openTelegram("https://t.me/BotFather")}>@BotFather<ExternalLink size={12} aria-hidden="true" /></button> in Telegram and send it <code>/newbot</code>.</li>
            <li>Pick a name. BotFather answers with a token.</li>
            <li><label htmlFor="tg-token">Paste the token here. It stays in this Mac's Keychain.</label></li>
          </ol>
          <div className="tg-token">
            <input id="tg-token" type="password" className="field-input" value={token} autoComplete="off" spellCheck={false} placeholder="123456789:AA…" onChange={(event) => setToken(event.target.value)} />
            <button type="submit" className="btn" disabled={busy || !token.trim()}>{busy ? "Checking…" : "Connect"}</button>
          </div>
        </form>
      ) : null}
    </>
  );
}

function Pairing({ status }: { status: Extract<TelegramStatus, { state: "pairing" }> }) {
  const { act } = useBotsUi.getState();
  return (
    <div className="tg-pair">
      <QrCode value={status.url} label="Code that opens this in Telegram on your phone" />
      <div>
        <p>Telegram opens on this Mac. If you only have it on your phone, point the phone's camera at the code.</p>
        {status.check && status.step === "create" ? <p>Go on there only if it shows the same letters: <strong className="tg-check">{status.check}</strong></p> : null}
        <div className="tg-ways">
          <button type="button" className="btn btn-accent" onClick={() => openTelegram(status.url)}><TelegramMark size={15} />Open Telegram</button>
          <button type="button" className="btn btn-ghost" onClick={() => void act(cancelTelegram)}>Cancel</button>
        </div>
        <p className="bot-note" role="status">{status.step === "create" ? "Waiting for your new bot…" : "Waiting for you to press Start…"}</p>
      </div>
    </div>
  );
}

const WAYS: readonly [string, string][] = [
  ["/bots", "who is doing what, and what comes next"],
  ["/stop", "stops a bot in the middle of its job"],
  ["/screen", "what a bot's session shows right now"],
  ["/pause and /resume", "holds a schedule and lets it go on"],
];

/** Which bot the one in Telegram looks like. It still reaches the whole crew. */
function Face({ face }: { face: Extract<TelegramStatus, { state: "on" }>["face"] }) {
  const bots = useBots((state) => state.bots);
  const problem = useTelegram((state) => state.faceProblem);
  const { act } = useBotsUi.getState();
  const worn = bots.find((bot) => bot.id === face.bot);
  if (!bots.length) return null;
  return (
    <section aria-labelledby="tg-face">
      <h3 id="tg-face" className="bot-heading">Looks like</h3>
      <div className="tg-faces" role="group" aria-labelledby="tg-face">
        {bots.map((bot) => (
          <button key={bot.id} type="button" className={`mascot-pick ${bot === worn ? "on" : ""}`} aria-pressed={bot === worn} onClick={() => void act(() => pickFace(bot.id))}>
            <BotFace agent={bot.agent.id} mascot={bot.mascot} color={bot.color} mood="awake" size={bot.mascot === "agent" ? 34 : 44} /><span>{bot.name}</span>
          </button>
        ))}
        <button type="button" className={`mascot-pick ${worn ? "" : "on"}`} aria-pressed={!worn} onClick={() => void act(() => pickFace(null))}><TelegramMark size={34} /><span>As it is</span></button>
      </div>
      {problem ? <p className="bot-note is-warning" role="alert">{problem} <button type="button" onClick={() => void retryFace()}>Try again</button></p>
        : <p className="bot-note" role="status">{!worn ? "Its name and picture stay as they are in Telegram." : face.done ? `It has ${worn.name}'s name and picture in Telegram, and follows when you change them.` : `Giving it ${worn.name}'s name and picture…`}</p>}
    </section>
  );
}

function Connected({ status }: { status: Extract<TelegramStatus, { state: "on" }> }) {
  const name = useBots((state) => state.bots[0]?.name ?? "Nightwatch");
  const { act } = useBotsUi.getState();
  return (
    <>
      {status.problem ? <p className="bot-note is-warning" role="alert">{status.problem}</p> : null}
      <div className="tg-ways">
        <button type="button" className="btn btn-accent" onClick={() => openTelegram(`https://t.me/${status.username}`)}><TelegramMark size={15} />Open the chat</button>
        <button type="button" className="btn btn-ghost" onClick={() => void act(disconnectTelegram)}>Disconnect</button>
      </div>
      <Face face={status.face} />
      <section aria-labelledby="tg-say">
        <h3 id="tg-say" className="bot-heading">What to write</h3>
        <dl className="tg-commands">
          <div><dt>{name}, run the tests</dt><dd>gives that bot an order, now or right after the one it is on</dd></div>
          {WAYS.map(([command, does]) => <div key={command}><dt>{command}</dt><dd>{does}</dd></div>)}
        </dl>
      </section>
      {HAS_BACKGROUND ? <Background off="Your bots only hear you while PzzaCode is open." on="Quit any time: your bots still hear you while this Mac is awake. What you send while it sleeps waits for up to a day." /> : null}
    </>
  );
}
