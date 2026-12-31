import { useEffect, useState, type FormEvent } from "react";
import { ArrowLeft, Ellipsis, ExternalLink, KeyRound, Palette, Unplug } from "lucide-react";
import { siTelegram } from "simple-icons";
import { TaskMenu } from "../tasks/TaskParts";
import { SplitStage } from "../ui/SplitStage";
import type { Bot } from "./botApi";
import { Background } from "./BotsToday";
import { HAS_BACKGROUND } from "./botBackground";
import { BotFace } from "./BotFace";
import { useBots, useBotsUi } from "./botStore";
import { QrCode } from "./QrCode";
import { cancelTelegram, chatUrl, connectTelegram, disconnectTelegram, openTelegram, pickFace, refreshTelegram, retryFace, useTelegram, type TelegramPairing } from "./telegram";

// The bots on the user's phone, each in a chat of its own: who is there,
// connecting one, and what to write to them.

const PAIRING_MS = 1200, IDLE_MS = 8000;

export const TelegramMark = ({ size = 18 }: { size?: number }) => <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d={siTelegram.path} /></svg>;

export function TelegramPage({ own: startOwn }: { own?: string }) {
  const bots = useBots((state) => state.bots);
  const { chats, pairing, managed } = useTelegram();
  const { go } = useBotsUi.getState();
  // The bot whose token is being pasted.
  const [own, setOwn] = useState(startOwn ?? null);
  const connecting = pairing ? bots.find((bot) => bot.id === pairing.bot) : undefined;
  const pasting = pairing ? undefined : bots.find((bot) => bot.id === own && !chats.some((chat) => chat.bot === own));
  useEffect(() => { void refreshTelegram(true); }, []);
  useEffect(() => {
    const timer = setInterval(() => void refreshTelegram(), pairing ? PAIRING_MS : IDLE_MS);
    return () => clearInterval(timer);
  }, [pairing]);
  const [title, text] = pairing && connecting ? (pairing.step === "create"
    ? [`Make ${connecting.name}'s bot in Telegram`, `Its name is filled in, so you only tap Create. The picture of ${connecting.name} follows once it is connected, and only you can write to it.`]
    : [`Open @${pairing.username} and press Start`, `That tells PzzaCode this chat with ${connecting.name} is yours. It listens to nobody else after that.`])
    : pasting ? [`Give ${pasting.name} a bot you made`, "It keeps the name and picture you gave it, unless you say otherwise here."]
    : ["Text your bots from anywhere", "Each has a chat of its own: give it orders, hear when a job is done, and answer it when it waits for you."];
  return (
    <div className="sw-scroll">
      <div className="bots-page">
        <header className="bots-today-head">
          <button type="button" className="icon-btn sw-back" aria-label="All bots" title="All bots" onClick={() => go({ kind: "crew" })}><ArrowLeft size={15} aria-hidden="true" /></button>
          <div>
            <h2>{title}</h2>
            <p>{text}</p>
          </div>
        </header>
        {pairing ? <Pairing pairing={pairing} /> : pasting ? <OwnBot bot={pasting} onClose={() => setOwn(null)} /> : (
          <>
            {chats.length ? null : <Exchange />}
            <ul className="tg-chats">{bots.map((bot) => <Chat key={bot.id} bot={bot} onOwn={() => setOwn(bot.id)} managed={managed} />)}</ul>
            {chats.length ? <Orders /> : null}
            {chats.length && HAS_BACKGROUND ? <Background off="Your bots only hear you while PzzaCode is open." on="Quit any time: your bots still hear you while this Mac is awake. What you send while it sleeps waits for up to a day." /> : null}
          </>
        )}
      </div>
    </div>
  );
}

/** One bot and its chat, or the way to give it one. */
function Chat({ bot, onOwn, managed }: { bot: Bot; onOwn: () => void; managed: boolean | null }) {
  const chat = useTelegram((state) => state.chats.find((item) => item.bot === bot.id));
  const failure = useTelegram((state) => (state.failure?.bot === bot.id ? state.failure.text : null));
  const faceProblem = useTelegram((state) => state.faceProblems[bot.id]);
  const { act } = useBotsUi.getState();
  const [busy, setBusy] = useState(false);
  const connect = async () => {
    if (managed === false) return onOwn();
    setBusy(true);
    await act(() => connectTelegram(bot.id));
    setBusy(false);
  };
  const problem = chat?.problem ?? failure ?? faceProblem ?? chat?.face.problem;
  return (
    <li>
      <BotFace agent={bot.agent.id} mascot={bot.mascot} color={bot.color} mood={chat ? "awake" : "asleep"} size={bot.mascot === "agent" ? 34 : 44} />
      <div>
        <strong>{bot.name}</strong>
        {problem ? <p className="bot-note is-warning" role="alert">{problem} {problem === faceProblem ? <button type="button" onClick={() => void retryFace(bot.id)}>Try again</button> : null}</p>
          : <p className="bot-note">{!chat ? "Not on Telegram" : chat.face.on && !chat.face.done ? `Giving @${chat.username} its name and picture…` : `@${chat.username}, listens to ${chat.owner || "you"} alone`}</p>}
      </div>
      {chat ? (
        <>
          <button type="button" className="btn" onClick={() => openTelegram(chatUrl(chat))}><TelegramMark size={14} />Open chat</button>
          <TaskMenu label={`More for ${bot.name} on Telegram`} title="More" actions={[
            { id: "face", label: chat.face.on ? "Stop changing its name and picture" : `Use ${bot.name}'s name and picture`, icon: Palette, run: () => void act(() => pickFace(bot.id, !chat.face.on)) },
            { id: "disconnect", label: "Disconnect", icon: Unplug, danger: true, run: () => void act(() => disconnectTelegram(bot.id)) },
          ]}><Ellipsis size={15} aria-hidden="true" /></TaskMenu>
        </>
      ) : (
        <>
          <button type="button" className="btn btn-accent" disabled={busy} aria-label={`Connect ${bot.name}`} onClick={() => void connect()}>Connect</button>
          <TaskMenu label={`Other ways to connect ${bot.name}`} title="More" actions={[{ id: "own", label: "Use a bot I made", icon: KeyRound, run: onOwn }]}><Ellipsis size={15} aria-hidden="true" /></TaskMenu>
        </>
      )}
    </li>
  );
}

/** The exchange as it looks on the phone, with the user's own first bot in it. */
function Exchange() {
  const bot = useBots((state) => state.bots[0]);
  if (!bot) return null;
  return (
    <SplitStage seed={47} className="tg-stage">
      <div className="tg-chat" role="img" aria-label={`Example: you write “run the tests” to ${bot.name}, and it asks before it goes on.`}>
        <p className="tg-mine">Run the tests and fix what fails</p>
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

/** A bot the user made in BotFather, by its token. */
function OwnBot({ bot, onClose }: { bot: Bot; onClose: () => void }) {
  const managed = useTelegram((state) => state.managed);
  const { act } = useBotsUi.getState();
  const [busy, setBusy] = useState(false);
  const [token, setToken] = useState("");
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!token.trim() || busy) return;
    setBusy(true);
    if (await act(() => connectTelegram(bot.id, token.trim()))) onClose();
    else setBusy(false);
  };
  return (
    <form className="tg-own" onSubmit={(event) => void submit(event)}>
      {managed === false ? <p className="bot-note">Connecting with one click is out of reach right now. A bot you make yourself works just the same.</p> : null}
      <ol>
        <li>Open <button type="button" onClick={() => openTelegram("https://t.me/BotFather")}>@BotFather<ExternalLink size={12} aria-hidden="true" /></button> in Telegram and send it <code>/newbot</code>.</li>
        <li>Pick a name. BotFather answers with a token.</li>
        <li><label htmlFor="tg-token">Paste the token here. It stays in this Mac's Keychain.</label></li>
      </ol>
      <div className="tg-token">
        <input id="tg-token" type="password" className="field-input" value={token} autoComplete="off" spellCheck={false} placeholder="123456789:AA…" onChange={(event) => setToken(event.target.value)} />
        <button type="submit" className="btn btn-accent" disabled={busy || !token.trim()}>{busy ? "Checking…" : "Connect"}</button>
        <button type="button" className="btn btn-ghost" onClick={onClose}>Cancel</button>
      </div>
    </form>
  );
}

function Pairing({ pairing }: { pairing: TelegramPairing }) {
  const { act } = useBotsUi.getState();
  return (
    <div className="tg-pair">
      <QrCode value={pairing.url} label="Code that opens this in Telegram on your phone" />
      <div>
        <p>Telegram opens on this Mac. If you only have it on your phone, point the phone's camera at the code.</p>
        {pairing.check && pairing.step === "create" ? <p>Go on there only if it shows the same letters: <strong className="tg-check">{pairing.check}</strong></p> : null}
        <div className="tg-ways">
          <button type="button" className="btn btn-accent" onClick={() => openTelegram(pairing.url)}><TelegramMark size={15} />Open Telegram</button>
          <button type="button" className="btn btn-ghost" onClick={() => void act(cancelTelegram)}>Cancel</button>
        </div>
        <p className="bot-note" role="status">{pairing.step === "create" ? "Waiting for its new bot…" : "Waiting for you to press Start…"}</p>
      </div>
    </div>
  );
}

const ORDERS: readonly [string, string][] = [
  ["run the tests", "any text is an order for that bot, now or right after the one it is on"],
  ["/status", "what it does, and what comes next"],
  ["/stop", "stops it in the middle of its job"],
  ["/screen", "what its session shows right now"],
  ["/pause and /resume", "holds its schedule and lets it go on"],
];
function Orders() {
  return (
    <section aria-labelledby="tg-say">
      <h3 id="tg-say" className="bot-heading">What to write</h3>
      <dl className="tg-commands">{ORDERS.map(([order, does]) => <div key={order}><dt>{order}</dt><dd>{does}</dd></div>)}</dl>
    </section>
  );
}
