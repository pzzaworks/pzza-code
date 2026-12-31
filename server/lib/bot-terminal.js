// What a bot does to its own tmux session: type a message, read the screen,
// interrupt. Fixed POSIX scripts, through /bin/sh here and over one ssh call
// on another device; the message only ever travels on stdin.
import { execFile } from "node:child_process";
import crypto from "node:crypto";
import { SSH_TOKEN, deviceEnv, shQuote } from "./shell.js";
import { tmuxCommand } from "./tmux-client.js";

const SCREEN_LINES = 240;

export class BotTerminalError extends Error {}

function runScript(host, script, input, run) {
  if (host && !SSH_TOKEN.test(host)) return Promise.reject(new BotTerminalError("Invalid session device."));
  const [file, args] = host
    ? ["ssh", ["-T", "-o", "BatchMode=yes", "-o", "ConnectTimeout=8", "-o", "StrictHostKeyChecking=yes", "-o", "ForwardAgent=no", "--", host, `sh -c ${shQuote(script)}`]]
    : ["/bin/sh", ["-c", script]];
  return new Promise((resolve, reject) => {
    const child = run(file, args, { timeout: 15000, maxBuffer: 1024 * 1024, env: deviceEnv(host) }, (error, stdout) => {
      if (error) reject(new BotTerminalError("Could not reach the bot's session on this device."));
      else resolve(String(stdout));
    });
    child.stdin?.on("error", () => {});
    child.stdin?.end(input ?? "");
  });
}

const targetOf = (session) => shQuote(`=${session}:`);

/** Text safe inside a bracketed paste: line breaks and tabs stay, every other control character goes. */
export const pasteText = (text) => text.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "").trim();

/** Pastes a message into the agent's input and submits it. A pane left scrolled back returns to its prompt first. */
export function pasteScript(host, session, buffer) {
  const tmux = tmuxCommand(host), target = targetOf(session);
  return `[ "$(${tmux} display-message -p -t ${target} '#{pane_in_mode}')" != 1 ] || ${tmux} send-keys -t ${target} -X cancel
${tmux} load-buffer -b ${buffer} - && ${tmux} paste-buffer -d -p -b ${buffer} -t ${target} && sleep 0.5 && ${tmux} send-keys -t ${target} Enter`;
}

export async function pasteToSession(host, session, text, run = execFile) {
  await runScript(host, pasteScript(host, session, `pzza-bot-${crypto.randomUUID()}`), pasteText(text), run);
}

/** The session's screen with some history above it, trailing blank rows dropped. */
export async function readSessionScreen(host, session, run = execFile) {
  const text = await runScript(host, `${tmuxCommand(host)} capture-pane -p -J -S -${SCREEN_LINES} -t ${targetOf(session)}`, "", run);
  return text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "").replace(/\s+$/, "").split("\n").map(line => line.trimEnd())
    // A tall pane that is not full has a long gap above its input.
    .filter((line, at, all) => line || all[at - 1] || all[at - 2] || !at);
}

// Agents that stop a turn on Ctrl+C; the others stop on Escape, and Ctrl+C
// could close them. OpenCode asks for Escape twice.
const INTERRUPT = { aider: ["C-c"], goose: ["C-c"], opencode: ["Escape", "Escape"], kilo: ["Escape", "Escape"] };

export async function interruptSession(host, session, agent, run = execFile) {
  const keys = (INTERRUPT[agent] ?? ["Escape"]).map(key => `${tmuxCommand(host)} send-keys -t ${targetOf(session)} ${key}`);
  await runScript(host, keys.join(" && sleep 0.3 && "), "", run);
}

// An agent that stopped to ask: a highlighted option with another one next to
// it, or a y/n question at the bottom. The highlight alone is not enough: agents
// mark the user's own message ("> yes, do that") the same way.
const CHOICE = /^[\s│┃|]*[❯›▶➤●>]\s*(?:\d+[.)]\s*)?(?:yes|no|allow|always|approve|accept|trust|proceed|deny|reject|cancel)\b/i;
const OPTION = /^[\s│┃|]*(?:\d+[.)]\s*)?(?:yes|no|allow|always|deny|reject|cancel|don.t|never|skip|exit|quit)\b/i;
const YES_NO = /[([](?:y(?:es)?\s*\/\s*n(?:o)?)(?:\s*\/[^)\]]*)?[)\]]/i;
const MENU_HINT = /\benter (?:to )?(?:select|confirm|continue)\b|\br to (?:retry|continue)\b/i;

const MARKED = /^[\s│┃|]*[❯›▶➤●>]\s*(\S.*?)[\s│┃|]*$/;
const NUMBERED = /^(\d{1,2})[.)]\s+(\S.*)$/;
const TICKS = /\[[ xX✓✔]\]|[☐☑☒◻◼]/;
const bare = (row) => row.replace(/^[\s│┃|]*[❯›▶➤●>]?\s*/, "").replace(/[\s│┃|]+$/, "");

// Agents set a question apart from what they said before it: with a rule across
// the pane or the top of a box, or else it follows a message they marked.
const EDGE = /^\s*(?:[─━]{8,}|[╭┌][─━]+.*[╮┐])\s*$/;
const SAID = /^[⏺●•]\s/;

/** Where the question that ends at the last of `lines` begins. */
function questionStart(lines, most) {
  let end = lines.length;
  while (end > 0 && (!lines[end - 1].trim() || EDGE.test(lines[end - 1]))) end--;
  const above = lines.slice(0, end);
  const edge = above.findLastIndex(line => EDGE.test(line));
  if (edge >= 0) return edge + 1;
  const said = above.findLastIndex(line => SAID.test(line));
  if (said >= 0) {
    // What continues a message is indented by two; a question by less.
    const next = above.findIndex((line, at) => at > said && line.trim() && !/^\s{2}/.test(line));
    const gap = above.findIndex((line, at) => at > said && !line.trim());
    return next >= 0 ? next : gap >= 0 ? gap + 1 : said;
  }
  return above.map((line, at) => (line.trim() ? at : -1)).filter(at => at >= 0).at(-most) ?? 0;
}

/** The question's rows without the box around them; its paragraphs stay apart. */
const questionRows = (lines) => lines.filter(line => !EDGE.test(line) && !/^\s*[╰└][─━]+/.test(line))
  .map(line => line.replace(/^\s*[│┃|]/, "").replace(/[\s│┃|]+$/, ""))
  .filter((line, at, all) => line || (at > 0 && all[at - 1]))
  .join("\n").replace(/^\n+|\s+$/g, "").split("\n");

/**
 * What an agent that stopped asks, as a list to pick from: its options, the one
 * highlighted now, the rows that ask, and the line they start at. Null when it is laid out in a way
 * that cannot be answered with a single pick. For a session known to wait.
 */
export function readChoices(lines) {
  const places = lines.map((line, at) => (line.trim() ? at : -1)).filter(at => at >= 0).slice(-40);
  const rows = places.map(at => lines[at]);
  const asking = (end, most) => { const start = questionStart(lines.slice(0, end), most); return { question: questionRows(lines.slice(start, end)), start }; };
  if (YES_NO.test(rows.at(-1) ?? "")) return { kind: "letter", options: ["Yes", "No"], selected: -1, ...asking(places.at(-1) + 1, 8) };
  // The list nearest the bottom is the one that takes the keys.
  for (let at = rows.length - 1; at >= 0; at--) {
    const marked = MARKED.exec(rows[at]);
    if (!marked) continue;
    const numbered = NUMBERED.test(marked[1]);
    if (!numbered && !OPTION.test(marked[1])) continue;
    const options = [];
    let selected = -1, first = at;
    if (numbered) {
      // From 1 up; what an option says about itself sits between the numbers.
      const number = (row) => Number(NUMBERED.exec(bare(row))?.[1] ?? 0);
      while (first > 0 && number(rows[first]) !== 1) first--;
      if (number(rows[first]) !== 1) return null;
      for (let row = first; row < rows.length; row++) {
        if (number(rows[row]) !== options.length + 1) continue;
        if (row === at) selected = options.length;
        options.push(NUMBERED.exec(bare(rows[row]))[2]);
      }
    } else {
      while (first > 0 && OPTION.test(bare(rows[first - 1]))) first--;
      for (let row = first; row < rows.length && OPTION.test(bare(rows[row])); row++) {
        if (row === at) selected = options.length;
        options.push(bare(rows[row]));
      }
    }
    if (selected < 0 || options.length < 2 || options.length > 9 || options.some(option => TICKS.test(option))) return null;
    return { kind: "list", options, selected, ...asking(places[first], 14) };
  }
  return null;
}

/** Sends keys by their tmux names. */
export async function pressKeys(host, session, keys, run = execFile) {
  if (!keys.every(key => /^(?:Up|Down|Enter|[yn])$/.test(key))) throw new BotTerminalError("Invalid key.");
  if (keys.length) await runScript(host, keys.map(key => `${tmuxCommand(host)} send-keys -t ${targetOf(session)} ${key}`).join(" && sleep 0.1 && "), "", run);
}

export function screenAsks(lines) {
  const rows = lines.filter(line => line.trim()).slice(-24);
  const listed = (at) => [at - 1, at + 1, at + 2].some(index => OPTION.test(rows[index] ?? ""));
  return rows.some((row, at) => CHOICE.test(row) && listed(at)) || rows.slice(-4).some(row => YES_NO.test(row) || MENU_HINT.test(row));
}
