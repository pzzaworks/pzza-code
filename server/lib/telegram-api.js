// The Telegram Bot API over plain HTTPS, and where a bot's token rests. The
// token is part of every address, so no error here ever carries one.
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { STATE_DIR } from "./config.js";

const API = "https://api.telegram.org";
export const BOT_TOKEN = /^\d{5,20}:[A-Za-z0-9_-]{30,100}$/;

export class TelegramError extends Error {
  constructor(message, code = 0, retryAfter = 0) { super(message); this.code = code; this.retryAfter = retryAfter; }
}

/** What the user is told, with the HTTP status it goes out with. */
export class LinkError extends Error { constructor(message, status = 400) { super(message); this.status = status; } }

/** A method call that carries files, which its parameters name as attach://<name>. */
function form(params, files) {
  const body = new FormData();
  for (const [name, value] of Object.entries(params)) body.set(name, typeof value === "string" ? value : JSON.stringify(value));
  for (const [name, bytes] of Object.entries(files)) body.set(name, new Blob([bytes]), name);
  return { body };
}

/** One method call. `code` is Telegram's own error number, 0 when it could not be reached. */
export async function telegramCall(token, method, params = {}, { signal, timeoutMs = 15000, files } = {}) {
  if (!BOT_TOKEN.test(token)) throw new TelegramError("That is not a bot token.", 401);
  const limit = AbortSignal.timeout(timeoutMs);
  let value;
  try {
    const response = await fetch(`${API}/bot${token}/${method}`, {
      method: "POST", ...(files ? form(params, files) : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(params) }), redirect: "error",
      signal: signal ? AbortSignal.any([signal, limit]) : limit,
    });
    value = await response.json();
  } catch { throw new TelegramError("Telegram could not be reached."); }
  if (value?.ok === true) return value.result;
  const reason = typeof value?.description === "string" ? value.description.slice(0, 200) : "Telegram refused the request.";
  throw new TelegramError(reason, Number(value?.error_code) || 500, Number(value?.parameters?.retry_after) || 0);
}

// ------------------------------------------------------------------ the tokens

const SERVICE = "PzzaCode Telegram bot";
const run = (args, input) => new Promise((resolve, reject) => {
  const child = execFile("/usr/bin/security", args, { encoding: "utf8", timeout: 10000 }, (error, stdout) => (error ? reject(new Error("The Keychain did not answer.")) : resolve(stdout)));
  child.stdin?.on("error", () => {});
  child.stdin?.end(input ?? "");
});

/**
 * Each bot's token, by the bot's id; null stands for the one all bots shared
 * before 0.3.31. The login Keychain on a Mac. Elsewhere files only this user
 * can read, like the agent's own token.
 */
export function createTokenStore({ platform = process.platform, account = STATE_DIR, file = path.join(STATE_DIR, "telegram-token"), security = run } = {}) {
  const suffix = (bot, mark) => {
    if (bot !== null && !/^[\w-]{1,64}$/.test(bot)) throw new Error("The bot's token could not be kept.");
    return bot === null ? "" : `${mark}${bot}`;
  };
  if (platform !== "darwin") {
    const of = (bot) => `${file}${suffix(bot, "-")}`;
    return {
      read: async (bot) => { try { return fs.readFileSync(of(bot), "utf8").trim() || null; } catch { return null; } },
      write: async (bot, token) => {
        const next = `${of(bot)}.${process.pid}.tmp`;
        fs.writeFileSync(next, token, { mode: 0o600 });
        fs.renameSync(next, of(bot));
      },
      remove: async (bot) => { fs.rmSync(of(bot), { force: true }); },
    };
  }
  const of = (bot) => `${account}${suffix(bot, "#")}`;
  const name = (bot) => ["-s", SERVICE, "-a", of(bot)];
  const read = async (bot) => { try { return (await security(["find-generic-password", ...name(bot), "-w"])).trim() || null; } catch { return null; } };
  return {
    read,
    // Through stdin, since other programs can read a command line.
    write: async (bot, token) => {
      if (!BOT_TOKEN.test(token) || /["\\\n\r]/.test(account)) throw new Error("The bot's token could not be kept in the Keychain.");
      await security(["-i"], `add-generic-password -U -s "${SERVICE}" -a "${of(bot)}" -w "${token}"\n`);
      if (await read(bot) !== token) throw new Error("The bot's token could not be kept in the Keychain.");
    },
    remove: async (bot) => { await security(["delete-generic-password", ...name(bot)]).catch(() => {}); },
  };
}
