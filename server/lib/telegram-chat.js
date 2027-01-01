// One bot's chat on the user's phone: its own Telegram bot, which takes orders
// for it and brings back its news. telegram.js makes the connection and keeps
// what is known of it (`link`); from then on everything between the two is here.
import { pictureOf } from "./bot-mascots.js";
import { sessionAgent } from "./session-agents.js";
import { LinkError, TelegramError } from "./telegram-api.js";
import { cut, cutStart, foldHtml, html, questionHtml, replyHtml } from "./telegram-text.js";

const POLL_S = 50;
/** An order to stop or pause that waited longer than this no longer means what runs now. */
const STALE_MS = 10 * 60000;
const REPLY_MAX = 3200, QUESTION_MAX = 1800, BEFORE_MAX = 1200, OUTPUT_MAX = 3500, LABEL_MAX = 60;
const OUTBOX = 50;
export const UPDATES = ["message", "callback_query"];
/** A JPEG of the size the window draws, with room to spare. */
const PHOTO_MAX = 1024 * 1024, NAME_MAX = 64;
const COMMANDS = [
  ["status", "What it does and what comes next"], ["stop", "Stop what it is doing"], ["screen", "What its session shows"],
  ["pause", "Hold its schedule"], ["resume", "Let its schedule go on"], ["help", "How to give orders"],
].map(([command, description]) => ({ command, description }));

const isObject = (value) => !!value && typeof value === "object" && !Array.isArray(value);
const fold = (text) => text.toLocaleLowerCase("en").replace(/i\u0307/g, "i");
const button = (text, data) => ({ text: cut(text, LABEL_MAX), callback_data: data });
/** On this machine's clock, or that of a time zone. */
const clock = (at, timeZone) => new Date(at).toLocaleString("en-GB", { timeZone, weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });

/** `keep` saves the link after a change; `problem` is why it does not listen, when that is known. */
export function createChat({ botId, link, token, bots, call, sleep, now, log, keep, problem = null }) {
  let stopped = false;
  let listening = null;
  let sending = null;
  /** The name and the picture on their way to Telegram, and why one is not there yet. */
  const dressing = {}, troubles = {};
  const abort = new AbortController();
  const outbox = [];
  const me = () => bots.snapshot().bots.find(bot => bot.id === botId);

  // ---------------------------------------------------------------- sending

  async function send(text, { buttons, replyTo } = {}) {
    return call(token, "sendMessage", {
      chat_id: link.owner.id, text, parse_mode: "HTML", link_preview_options: { is_disabled: true },
      ...(buttons ? { reply_markup: { inline_keyboard: buttons } } : {}),
      ...(replyTo ? { reply_parameters: { message_id: replyTo, allow_sending_without_reply: true } } : {}),
    });
  }

  /** News waits here while Telegram is out of reach. */
  function flush() {
    sending ??= (async () => {
      for (let tries = 0; outbox.length && !stopped;) {
        const next = outbox[0];
        // A full outbox may have dropped it meanwhile.
        const sent = () => { if (outbox[0] === next) outbox.shift(); };
        try { await next(); sent(); tries = 0; }
        catch (error) {
          // Refused for good, not a matter of time: trying again cannot help.
          if (!(error instanceof TelegramError) || (error.code >= 400 && error.code < 500 && error.code !== 429)) { sent(); log(`PzzaCode agent: a Telegram message was not sent (${error.message})`); continue; }
          await sleep(error.retryAfter ? error.retryAfter * 1000 : Math.min(60000, 2000 * 2 ** tries++), abort.signal);
        }
      }
    })().finally(() => { sending = null; });
    return sending;
  }

  /** What bots.js reports of this bot: a run that ended, or one that stopped to ask. */
  function news(item) {
    if (!token || stopped) return;
    void rename();
    outbox.push(() => tell(item));
    if (outbox.length > OUTBOX) outbox.shift();
    void flush();
  }

  async function tell({ bot, runId, state, note, prompt, reply: blocks, output }) {
    const name = `<b>${html(bot)}</b>`;
    if (state === "waiting") return askOwner(name, note);
    const reply = replyHtml(blocks, REPLY_MAX);
    const order = `<i>${html(cut(prompt.replace(/\s+/g, " "), 160))}</i>`;
    const body = state === "done" ? reply || "It finished without a closing word." : note ? html(note) : reply || "It stopped before the job was done.";
    await send(`${name} ${state === "done" ? "is done" : "could not finish"}\n${order}\n\n${body}`, {
      buttons: output ? [[button("Full output", `o:${runId}`)]] : undefined,
    });
  }

  async function askOwner(name, note) {
    let asked = null;
    try { asked = await bots.question(botId); }
    // Answered at the machine before this got out. A screen that cannot be read just now is no reason to say nothing.
    catch (error) { if (error.status) return; }
    if (!asked) {
      return send(`${name} needs you\n${html(note ?? "It stopped to ask something.")}\n\nThis one cannot be answered with a tap. Open its session in PzzaCode.`, { buttons: [[button("Show its screen", `c:${botId}`)]] });
    }
    // What the bot said before it asks is there to unfold, apart from the question.
    const before = asked.said.filter(block => !block.fixed).map(block => block.text).join("\n\n");
    await send(`${name} needs you\n\n${questionHtml(asked.text, QUESTION_MAX) || html(note ?? "It stopped to ask something.")}${before ? `\n\n${foldHtml(html(cut(before, BEFORE_MAX)))}` : ""}`, {
      buttons: asked.options.map((option, index) => [button(option, `q:${botId}:${asked.mark}:${index}`)]),
    });
  }

  // ---------------------------------------------------------------- orders

  const runs = () => bots.snapshot().runs.filter(run => run.botId === botId);
  const working = () => runs().find(run => ["starting", "working", "waiting"].includes(run.state));

  async function overview(bot) {
    const run = working();
    const queued = runs().filter(item => item.state === "queued").length;
    const next = bots.snapshot().jobs.filter(job => job.botId === botId && job.nextAt !== null).sort((a, b) => a.nextAt - b.nextAt)[0];
    const doing = run ? `${run.state === "waiting" ? "Needs you" : "Working"}: ${cut(run.prompt.replace(/\s+/g, " "), 200)}` : "Free";
    await send([
      `<b>${html(bot.name)}</b> (${html(sessionAgent(bot.agent.id)?.label ?? bot.agent.id)})`, html(doing),
      ...(queued ? [`${queued} more waiting`] : []), ...(bot.paused ? ["Its schedule is on hold"] : next ? [`Next job ${html(clock(next.nextAt, next.when.zone))}`] : []),
    ].join("\n"));
  }

  const help = (bot) => send(`Write what <b>${html(bot.name)}</b> should do, for example:\n<code>run the tests and fix what fails</code>\n\nYou hear back when it is done, when it fails and when it needs you. Slash commands of ${html(sessionAgent(bot.agent.id)?.label ?? "its agent")} work too.\n\n${COMMANDS.filter(item => item.command !== "help").map(item => `/${item.command}: ${item.description.toLowerCase()}`).join("\n")}`);

  async function order(bot, prompt, replyTo, sentAt) {
    if (!prompt) return send(`What should <b>${html(bot.name)}</b> do?`);
    const busy = working();
    const { runId } = await bots.handle("/bots/ask", { id: botId, prompt });
    const late = now() - sentAt > STALE_MS ? " This machine was out of reach until now." : "";
    const state = busy?.state === "waiting" ? "waits for an answer first, then does this." : busy ? "does this next." : "is on it.";
    await send(`<b>${html(bot.name)}</b> ${state}${late}`, { replyTo, buttons: [[button(busy ? "Take it back" : "Stop", `s:${runId}`)]] });
  }

  async function screen(bot) {
    const { lines } = await bots.handle("/bots/screen", { id: botId });
    const text = lines.join("\n").trim();
    await send(text ? `<pre>${html(cutStart(text, OUTPUT_MAX))}</pre>` : `<b>${html(bot.name)}</b> has no session yet.`);
  }

  async function stopRun(bot, run) {
    await bots.handle("/bots/stop", { id: run.id });
    await send(`Stopped <b>${html(bot.name)}</b>.`);
  }

  async function pause(bot, paused) {
    bots.handle("/bots/pause", { id: botId, paused });
    await send(paused ? `<b>${html(bot.name)}</b> takes no scheduled jobs until you resume it. What you ask for still runs.` : `<b>${html(bot.name)}</b> is back on its schedule.`);
  }

  const ACTIONS = {
    status: overview, screen, start: help, help,
    stop: (bot) => { const run = working(); return run ? stopRun(bot, run) : send(`<b>${html(bot.name)}</b> is not doing anything.`); },
    pause: (bot) => pause(bot, true), resume: (bot) => pause(bot, false),
  };
  /** These mean what runs now, so they are no use late. */
  const TIMELY = new Set(["stop", "pause", "resume"]);

  async function onMessage(bot, message) {
    const sentAt = message.date * 1000;
    const text = typeof message.text === "string" ? message.text.trim() : "";
    if (!text) return send("I can only pass on text.");
    // Any other slash command is one of its agent's.
    const name = /^\/([a-z]+)(?:@\w+)?(?:\s|$)/i.exec(text)?.[1].toLowerCase();
    if (name && Object.hasOwn(ACTIONS, name)) {
      if (TIMELY.has(name) && now() - sentAt > STALE_MS) return send(`That /${name} is from ${html(clock(sentAt))}, when this machine was out of reach, so nothing was done. Send it again if you still want it.`);
      return ACTIONS[name](bot);
    }
    // "Nightwatch, run the tests" is the same order without its name.
    const rest = fold(text).startsWith(fold(bot.name)) ? text.slice(bot.name.length) : null;
    return order(bot, rest !== null && /^\s*[,:]/.test(rest) ? rest.replace(/^[\s,:]+/, "") : text, message.message_id, sentAt);
  }

  /** The question itself says how it was answered, in place of its buttons. */
  async function noteAnswer(message, bot, answer) {
    const note = `You answered: ${answer}`;
    const edited = typeof message?.text === "string" && await call(token, "editMessageText", {
      chat_id: link.owner.id, message_id: message.message_id, text: `${message.text}\n\n${note}`, link_preview_options: { is_disabled: true },
      entities: [...(Array.isArray(message.entities) ? message.entities : []), { type: "bold", offset: message.text.length + 2, length: note.length }],
    }).then(() => true, () => false);
    if (!edited) await send(`<b>${html(bot.name)}</b> has your answer: ${html(answer)}`);
  }

  async function onButton(bot, query) {
    let said;
    const [kind, id, mark, index] = String(query.data ?? "").split(":");
    const clear = () => call(token, "editMessageReplyMarkup", { chat_id: link.owner.id, message_id: query.message?.message_id }).catch(() => {});
    try {
      const run = runs().find(item => item.id === id);
      if (kind === "s" && run) { if (run.endedAt === null) await stopRun(bot, run); else said = "It has already ended."; await clear(); }
      else if (kind === "o" && run) await send(`<pre>${html(cutStart(bots.outputOf(run.id).join("\n").trim(), OUTPUT_MAX))}</pre>`);
      else if (kind === "c" && id === botId) await screen(bot);
      else if (kind === "q" && id === botId) {
        let answer;
        try { answer = cut(await bots.answer(id, mark, Number(index)), 180); }
        catch (error) { await clear(); throw error; }
        said = `Answered: ${answer}`;
        await noteAnswer(query.message, bot, answer);
      } else said = "That is no longer there.";
    } catch (error) { said = cut(error.message, 190); }
    await call(token, "answerCallbackQuery", { callback_query_id: query.id, ...(said ? { text: said } : {}) }).catch(() => {});
  }

  /** Only the owner, only in their private chat with the bot. */
  async function onUpdate(update) {
    const query = isObject(update.callback_query) ? update.callback_query : null;
    const message = query ? query.message : update.message;
    const from = (query ?? message)?.from;
    if (!isObject(message) || message.chat?.type !== "private" || message.chat.id !== link.owner.id || from?.id !== link.owner.id) return;
    const bot = me();
    if (!bot) return;
    try { await (query ? onButton(bot, query) : onMessage(bot, message)); }
    catch (error) { if (!stopped && !(error instanceof TelegramError)) await send(html(cut(error.message, 500))).catch(() => {}); }
  }

  // ---------------------------------------------------------------- listening

  async function listen() {
    for (let tries = 0, told = false; !stopped;) {
      const { signal } = abort;
      try {
        const updates = await call(token, "getUpdates", { offset: link.offset, timeout: POLL_S, allowed_updates: UPDATES }, { signal, timeoutMs: (POLL_S + 15) * 1000 });
        problem = null;
        tries = 0;
        // What it understands may be new since it was connected.
        if (!told) { told = true; void call(token, "setMyCommands", { commands: COMMANDS }).catch(() => {}); }
        for (const update of updates) {
          if (stopped) return;
          // Kept first: an order cut short is not given twice.
          link.offset = update.update_id + 1;
          keep();
          await onUpdate(update);
        }
      } catch (error) {
        if (signal.aborted) return;
        if (error.code === 401 || error.code === 404) { problem = "Telegram no longer accepts this bot's token. Disconnect it and connect again."; return; }
        problem = error.code === 409 ? "Something else is reading this bot's messages. Use a bot that only PzzaCode uses." : "Telegram is out of reach. Trying again.";
        await sleep(error.retryAfter ? error.retryAfter * 1000 : Math.min(60000, 2000 * 2 ** tries++), signal);
      }
    }
  }

  // ---------------------------------------------------------------- its looks

  /** Whether it has the bot's name and picture, and whether Telegram shows them yet. */
  function face() {
    const bot = me();
    const done = !link.face || !bot || (link.worn.name === cut(bot.name, NAME_MAX) && link.worn.picture === pictureOf(bot));
    const problem = [troubles.name, troubles.picture].filter(Boolean).join(" ");
    return { on: link.face, done, ...(problem && !done ? { problem } : {}) };
  }
  function pickFace(on) { link.face = on; keep(); if (on) void rename(); }
  /**
   * Gives Telegram the name or the picture. It takes a new one only so often,
   * so a refused one goes out again once it may. Resolves after the first try.
   */
  function dress(what, wanted, change) {
    if (!token || stopped) return Promise.resolve();
    return dressing[what] ??= new Promise(tried => {
      void (async () => {
        for (let tries = 0; !stopped;) {
          const value = wanted();
          if (!link.face || !value || link.worn[what] === value) { delete troubles[what]; return; }
          try {
            await change(value);
            if (stopped) return;
            link.worn = { ...link.worn, [what]: value };
            keep();
          } catch (error) {
            if (stopped) return;
            if (error.code >= 400 && error.code < 500 && error.code !== 429) { troubles[what] = `Telegram did not take its ${what}: ${error.message}`; return; }
            const pause = error.retryAfter ? error.retryAfter * 1000 : Math.min(3600000, 60000 * 2 ** tries++);
            troubles[what] = `${error.code === 429 ? `Telegram lets a bot change its ${what} only so often.` : `Its ${what} did not reach Telegram.`} It goes out again by itself, ${clock(now() + pause)}.`;
            log(`PzzaCode agent: Telegram did not take a bot's ${what} yet (${error.message})`);
            tried();
            await sleep(pause, abort.signal);
          }
        }
      })().finally(() => { dressing[what] = null; tried(); });
    });
  }
  const rename = () => dress("name", () => { const bot = me(); return bot && cut(bot.name, NAME_MAX); }, async name => {
    // The user may have given it in Telegram already; asking costs nothing, a change counts.
    if ((await call(token, "getMyName"))?.name !== name) await call(token, "setMyName", { name });
  });
  /** What the window drew last. */
  let drawn = null;
  const repaint = () => dress("picture", () => { const bot = me(); return bot && drawn?.picture === pictureOf(bot) ? drawn.picture : null; },
    () => call(token, "setMyProfilePhoto", { photo: { type: "static", photo: "attach://face" } }, { files: { face: drawn.bytes }, timeoutMs: 25000 }));
  /** The window draws the picture, since the mascots are drawn there; what is already right is not sent again. */
  async function wearFace({ picture, photo }) {
    const bot = me();
    // It changed meanwhile; the window asks again.
    if (!link.face || !bot || pictureOf(bot) !== picture) return;
    const bytes = typeof photo === "string" && photo.length < PHOTO_MAX * 1.4 ? Buffer.from(photo, "base64") : Buffer.alloc(0);
    if (bytes.length > PHOTO_MAX || bytes.length < 4 || bytes.readUInt16BE(0) !== 0xffd8) throw new LinkError("That is not a JPEG picture.");
    drawn = { picture, bytes };
    await Promise.all([rename(), repaint()]);
  }

  return {
    link, news, face, pickFace, wearFace,
    status: () => ({ bot: botId, username: link.username, owner: link.owner.name, problem, face: face() }),
    listening: () => listening !== null,
    begin: () => { void rename(); if (token && !stopped) listening ??= listen().finally(() => { listening = null; }); },
    greet: () => help(me()),
    /** Ends it here; `goodbye` is said in the chat first. */
    async disconnect(goodbye) {
      stopped = true;
      outbox.length = 0;
      abort.abort();
      if (token) await call(token, "sendMessage", { chat_id: link.owner.id, text: goodbye }, { timeoutMs: 5000 }).catch(() => {});
    },
    /** Lets the order under way and news already waiting go out, until `late`. */
    async stop(late) {
      await Promise.race([sending, late]);
      stopped = true;
      abort.abort();
      await Promise.race([Promise.all([listening, sending]), late]);
    },
  };
}
