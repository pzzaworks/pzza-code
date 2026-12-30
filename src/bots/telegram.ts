import { create } from "zustand";
import { pictureOf } from "../../server/lib/bot-mascots.js";
import { openUrl } from "../forward";
import { telegramRequest } from "../serverApi";
import { HAS_TAURI } from "../tauriEnv";
import { useBots } from "./botStore";
import { botPhoto } from "./portrait";

// The user's Telegram link as the device agent has it (server/lib/telegram.js).

export type TelegramStatus =
  | { state: "off"; problem: string | null }
  | {
    state: "pairing"; way: "managed" | "own";
    /** create: the user makes the bot in Telegram. start: they open it and press Start. */
    step: "create" | "start";
    url: string;
    /** The letters the manager bot shows as well. */
    check: string | null; username: string | null;
  }
  | {
    state: "on"; username: string; owner: string; problem: string | null;
    /** The bot whose name and picture it has, null when it keeps its own; done once Telegram shows them. */
    face: { bot: string | null; done: boolean };
  };

interface TelegramState {
  status: TelegramStatus | null;
  /** Whether PzzaCode's own bot can be reached to make one; null until asked. */
  managed: boolean | null;
  /** Why the Telegram bot does not look like the one picked for it. */
  faceProblem: string | null;
}
export const useTelegram = create<TelegramState>(() => ({ status: null, managed: null, faceProblem: null }));

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown): string | null => (typeof value === "string" && value ? value : null);

function readStatus(value: unknown): TelegramStatus {
  if (isRecord(value)) {
    const username = text(value.username), url = text(value.url), problem = text(value.problem);
    if (value.state === "on" && username) return { state: "on", username, owner: text(value.owner) ?? "", problem, face: isRecord(value.face) ? { bot: text(value.face.bot), done: value.face.done === true } : { bot: null, done: true } };
    if (value.state === "pairing" && url?.startsWith("https://t.me/")) {
      return { state: "pairing", way: value.way === "own" ? "own" : "managed", step: value.step === "create" ? "create" : "start", url, check: text(value.check), username };
    }
    if (value.state === "off") return { state: "off", problem };
  }
  throw new Error("Telegram is unavailable right now.");
}

/** Set by a click on Connect: its next step then opens by itself too, on this machine. */
let opening = false;
function take(value: unknown): void {
  const before = useTelegram.getState().status;
  const status = readStatus(value);
  useTelegram.setState({ status, ...(isRecord(value) && typeof value.managed === "boolean" ? { managed: value.managed } : {}) });
  if (status.state === "on") void wearFace(status.face);
  if (status.state !== "pairing") opening = false;
  else if (opening && (before?.state !== "pairing" || before.url !== status.url)) openTelegram(status.url);
}

/** What was sent last, so one that Telegram refused is not sent over and over. */
let sent = "";
/** Gives the Telegram bot the name and picture of the bot picked for it. */
async function wearFace({ bot: id, done }: { bot: string | null; done: boolean }): Promise<void> {
  const bot = useBots.getState().bots.find((item) => item.id === id);
  if (done) { sent = ""; useTelegram.setState({ faceProblem: null }); }
  if (done || !bot) return;
  const picture = pictureOf(bot), look = JSON.stringify([bot.id, bot.name, picture]);
  if (look === sent) return;
  sent = look;
  useTelegram.setState({ faceProblem: null });
  try { take(await telegramRequest("/wear", { bot: bot.id, picture, photo: await botPhoto(bot) })); }
  catch (cause) { if (sent === look) useTelegram.setState({ faceProblem: cause instanceof Error ? cause.message : "The new name and picture did not reach Telegram." }); }
}
export async function pickFace(bot: string | null): Promise<void> { sent = ""; take(await telegramRequest("/face", { bot })); }
export async function retryFace(): Promise<void> { sent = ""; await refreshTelegram(); }

export async function refreshTelegram(ways = false): Promise<void> {
  // An agent that does not answer already shows as the window's own error.
  await telegramRequest(ways ? "?ways" : "").then(take).catch(() => {});
}
/** Without a token PzzaCode's manager bot makes the bot. */
export async function connectTelegram(token?: string): Promise<void> {
  opening = true;
  try { take(await telegramRequest("/connect", token === undefined ? {} : { token })); }
  catch (cause) { opening = false; throw cause; }
}
export async function cancelTelegram(): Promise<void> { take(await telegramRequest("/cancel", {})); }
export async function disconnectTelegram(): Promise<void> { take(await telegramRequest("/disconnect", {})); }

export function openTelegram(url: string): void {
  if (HAS_TAURI) void openUrl(url).catch(() => { /* the code beside the button does the same */ });
  else window.open(url, "_blank", "noopener,noreferrer");
}
