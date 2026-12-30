// What a bot does to its own tmux session: type a message, read the screen,
// interrupt. Fixed POSIX scripts, through /bin/sh here and over one ssh call
// on another device; the message only ever travels on stdin.
import { execFile } from "node:child_process";
import crypto from "node:crypto";
import { SSH_TOKEN, deviceEnv, shQuote } from "./shell.js";
import { tmuxCommand } from "./tmux-client.js";

const SCREEN_LINES = 120;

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
  return text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "").replace(/\s+$/, "").split("\n").map(line => line.trimEnd());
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
const MENU_HINT = /\benter to (?:select|confirm)\b/i;

const MARKED = /^[\s│┃|]*[❯›▶➤●>]\s*(\S.*?)[\s│┃|]*$/;
const NUMBERED = /^(\d{1,2})[.)]\s+(\S.*)$/;
const TICKS = /\[[ xX✓✔]\]|[☐☑☒◻◼]/;
const bare = (row) => row.replace(/^[\s│┃|]*[❯›▶➤●>]?\s*/, "").replace(/[\s│┃|]+$/, "");

/**
 * What an agent that stopped asks, as a list to pick from: its options, the one
 * highlighted now and the rows above them. Null when it is laid out in a way
 * that cannot be answered with a single pick. For a session known to wait.
 */
export function readChoices(lines) {
  const rows = lines.filter(line => line.trim()).slice(-40);
  const last = rows.at(-1) ?? "";
  if (YES_NO.test(last)) return { kind: "letter", options: ["Yes", "No"], selected: -1, question: rows.slice(-8) };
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
    return { kind: "list", options, selected, question: rows.slice(Math.max(0, first - 14), first) };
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
