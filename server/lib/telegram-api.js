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

// ------------------------------------------------------------------ the token

const SERVICE = "PzzaCode Telegram bot";
const run = (args, input) => new Promise((resolve, reject) => {
  const child = execFile("/usr/bin/security", args, { encoding: "utf8", timeout: 10000 }, (error, stdout) => (error ? reject(new Error("The Keychain did not answer.")) : resolve(stdout)));
  child.stdin?.on("error", () => {});
  child.stdin?.end(input ?? "");
});

/** The login Keychain on a Mac. Elsewhere a file only this user can read, like the agent's own token. */
export function createTokenStore({ platform = process.platform, account = STATE_DIR, file = path.join(STATE_DIR, "telegram-token"), security = run } = {}) {
  if (platform !== "darwin") return {
    read: async () => { try { return fs.readFileSync(file, "utf8").trim() || null; } catch { return null; } },
    write: async (token) => {
      const next = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(next, token, { mode: 0o600 });
      fs.renameSync(next, file);
    },
    remove: async () => { fs.rmSync(file, { force: true }); },
  };
  const name = ["-s", SERVICE, "-a", account];
  const read = async () => { try { return (await security(["find-generic-password", ...name, "-w"])).trim() || null; } catch { return null; } };
  return {
    read,
    // Through stdin, since other programs can read a command line.
    write: async (token) => {
      if (!BOT_TOKEN.test(token) || /["\\\n\r]/.test(account)) throw new Error("The bot's token could not be kept in the Keychain.");
      await security(["-i"], `add-generic-password -U -s "${SERVICE}" -a "${account}" -w "${token}"\n`);
      if (await read() !== token) throw new Error("The bot's token could not be kept in the Keychain.");
    },
    remove: async () => { await security(["delete-generic-password", ...name]).catch(() => {}); },
  };
}
