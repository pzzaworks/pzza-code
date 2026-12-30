// The bots while PzzaCode is closed. The app's native background service
// (src-tauri/src/bots_service.rs) starts this when a bot has something to do;
// it runs the same engine on the same saved bots, without the HTTP server, and
// ends once nothing is due for a while, or stays to listen when Telegram is
// connected. It talks to the service in lines on
// stdout: news worth a system notification as it happens, and last when to
// start it again:
//
//   {"news":{"title":"...","body":"...","state":"done"}}
//   {"next":1767225600000}      or null when nothing is planned
//
// The service holds the other end of stdin and closes it when PzzaCode opens.
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { createBots } from "./bots.js";
import { createTelegram } from "./telegram.js";

const STEP_MS = 4000;
/** A job due sooner than this is waited for here rather than by starting again. */
const LINGER_MS = 60000;
const BODY_MAX = 200;

const TITLES = { done: "is done", failed: "could not finish", waiting: "needs you" };
/** The notification for a run, one line of its order when there is nothing better to say. */
export function newsLine({ bot, state, note, prompt }) {
  const said = (note ?? prompt).replace(/\s+/g, " ").trim();
  return { title: `${bot} ${TITLES[state]}`, body: said.length > BODY_MAX ? `${said.slice(0, BODY_MAX - 1)}…` : said, state };
}

/** Works until nothing is due within the minute and nobody is `listening`, or until `ended` says to stop; returns when to come back. */
export async function workThrough(bots, { ended = () => false, listening = () => false, pause, now = Date.now } = {}) {
  for (;;) {
    await bots.tick();
    const next = bots.nextWork();
    if (ended() || (!listening() && (next === null || next - now() > LINGER_MS))) return next;
    await pause(STEP_MS);
  }
}

async function main() {
  let ended = false;
  let wake = () => {};
  const end = () => { ended = true; wake(); };
  for (const event of ["end", "error"]) process.stdin.once(event, end);
  for (const signal of ["SIGTERM", "SIGINT"]) process.once(signal, end);
  process.stdin.resume();
  const say = (message) => new Promise(resolve => process.stdout.write(`${JSON.stringify(message)}\n`, () => resolve()));
  // A service that went away mid-line must not fail the step under way.
  process.stdout.on("error", end);
  const bots = createBots({ onNews: (news) => { void say({ news: newsLine(news) }); telegram.news(news); } });
  const telegram = createTelegram({ bots });
  await telegram.start();
  const pause = (ms) => (ended ? Promise.resolve() : new Promise(resolve => { const timer = setTimeout(resolve, ms); wake = () => { clearTimeout(timer); resolve(); }; }));
  const next = await workThrough(bots, { ended: () => ended, listening: telegram.listening, pause });
  await Promise.all([bots.stop(), telegram.stop()]);
  await say({ next });
  process.exit(0);
}

// Compared by real path: the app may sit behind a symlinked folder.
if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
