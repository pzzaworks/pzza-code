import { create } from "zustand";
import { pictureOf } from "../../server/lib/bot-mascots.js";
import { openUrl } from "../forward";
import { telegramRequest } from "../serverApi";
import { HAS_TAURI } from "../tauriEnv";
import { useBots } from "./botStore";
import { botPhoto } from "./portrait";

// Which bots are on the user's Telegram, each in a chat of its own, as the
// device agent has it (server/lib/telegram.js).

export interface TelegramChat {
  bot: string; username: string; owner: string; problem: string | null;
  /** Whether its Telegram bot has the bot's name and picture; done once Telegram shows them. */
  face: { on: boolean; done: boolean; problem: string | null };
}
export interface TelegramPairing {
  bot: string;
  /** create: the user makes the bot in Telegram. start: they open it and press Start. */
  step: "create" | "start";
  url: string;
  /** The letters the manager bot shows as well. */
  check: string | null; username: string | null;
}
interface TelegramState {
  loaded: boolean;
  chats: TelegramChat[];
  /** The bot being connected; one at a time. */
  pairing: TelegramPairing | null;
  /** Why the last one was not connected. */
  failure: { bot: string; text: string } | null;
  /** Whether PzzaCode's own bot can be reached to make one; null until asked. */
  managed: boolean | null;
  /** Why a Telegram bot does not look like its bot, by the bot. */
  faceProblems: Readonly<Record<string, string>>;
}
export const useTelegram = create<TelegramState>(() => ({ loaded: false, chats: [], pairing: null, failure: null, managed: null, faceProblems: {} }));

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown): string | null => (typeof value === "string" && value ? value : null);

function readChat(value: unknown): TelegramChat[] {
  if (!isRecord(value)) return [];
  const bot = text(value.bot), username = text(value.username);
  if (!bot || !username) return [];
  return [{ bot, username, owner: text(value.owner) ?? "", problem: text(value.problem), face: isRecord(value.face) ? { on: value.face.on === true, done: value.face.done === true, problem: text(value.face.problem) } : { on: false, done: true, problem: null } }];
}
function readPairing(value: unknown): TelegramPairing | null {
  if (!isRecord(value)) return null;
  const bot = text(value.bot), url = text(value.url);
  return bot && url?.startsWith("https://t.me/") ? { bot, step: value.step === "create" ? "create" : "start", url, check: text(value.check), username: text(value.username) } : null;
}

/** Set by a click on Connect: its next step then opens by itself too, on this machine. */
let opening = false;
function take(value: unknown): void {
  if (!isRecord(value) || !Array.isArray(value.bots)) throw new Error("Telegram is unavailable right now.");
  const before = useTelegram.getState().pairing;
  const chats = value.bots.flatMap(readChat), pairing = readPairing(value.pairing);
  const failure = isRecord(value.failure) ? { bot: text(value.failure.bot) ?? "", text: text(value.failure.text) ?? "" } : null;
  useTelegram.setState({ loaded: true, chats, pairing, failure, ...(typeof value.managed === "boolean" ? { managed: value.managed } : {}) });
  for (const chat of chats) void wearFace(chat);
  if (!pairing) opening = false;
  else if (opening && before?.url !== pairing.url) openTelegram(pairing.url);
}

/** What was sent last for each bot, so one that Telegram refused is not sent over and over. */
const sent = new Map<string, string>();
function faceProblem(bot: string, problem: string | null): void {
  const { [bot]: before, ...others } = useTelegram.getState().faceProblems;
  if ((before ?? null) !== problem) useTelegram.setState({ faceProblems: problem ? { ...others, [bot]: problem } : others });
}
/** Gives a bot's Telegram bot its name and picture. */
async function wearFace({ bot: id, face }: TelegramChat): Promise<void> {
  const bot = useBots.getState().bots.find((item) => item.id === id);
  if (face.done) { sent.delete(id); faceProblem(id, null); }
  if (face.done || !bot) return;
  const picture = pictureOf(bot), look = JSON.stringify([bot.name, picture]);
  if (look === sent.get(id)) return;
  sent.set(id, look);
  faceProblem(id, null);
  try { take(await telegramRequest("/wear", { bot: id, picture, photo: await botPhoto(bot) })); }
  catch (cause) { if (sent.get(id) === look) faceProblem(id, cause instanceof Error ? cause.message : "The new name and picture did not reach Telegram."); }
}
export async function pickFace(bot: string, on: boolean): Promise<void> { sent.delete(bot); take(await telegramRequest("/face", { bot, on })); }
export async function retryFace(bot: string): Promise<void> { sent.delete(bot); await refreshTelegram(); }

export async function refreshTelegram(ways = false): Promise<void> {
  // One the agent neither has nor waits with, as after a restart, is drawn for it again.
  for (const { bot, face } of useTelegram.getState().chats) if (!face.done && !face.problem) sent.delete(bot);
  // An agent that does not answer already shows as the window's own error.
  await telegramRequest(ways ? "?ways" : "").then(take).catch(() => {});
}
/** Without a token PzzaCode's manager bot makes the Telegram bot. */
export async function connectTelegram(bot: string, token?: string): Promise<void> {
  opening = true;
  try { take(await telegramRequest("/connect", { bot, ...(token === undefined ? {} : { token }) })); }
  catch (cause) { opening = false; throw cause; }
}
export async function cancelTelegram(): Promise<void> { take(await telegramRequest("/cancel", {})); }
export async function disconnectTelegram(bot: string): Promise<void> { take(await telegramRequest("/disconnect", { bot })); }

export const chatUrl = (chat: TelegramChat): string => `https://t.me/${chat.username}`;
export function openTelegram(url: string): void {
  if (HAS_TAURI) void openUrl(url).catch(() => { /* the code beside the button does the same */ });
  else window.open(url, "_blank", "noopener,noreferrer");
}
