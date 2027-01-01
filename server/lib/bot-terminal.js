// What a bot does to its own tmux session: type a message, read the screen,
// interrupt. Fixed POSIX scripts, through /bin/sh here and over one ssh call
// on another device; the message only ever travels on stdin. A bot at work is
// looked at every few seconds, so those calls share the device's connection: a
// new one each time looks like an attack to a firewall that counts them.
import { execFile } from "node:child_process";
import crypto from "node:crypto";
import { SSH_MUX_OPTIONS } from "./device-remote.js";
import { remoteShell } from "./remote-shell.js";
import { SSH_TOKEN, deviceEnv, shQuote } from "./shell.js";
import { tmuxCommand } from "./tmux-client.js";

const SCREEN_LINES = 240;

export class BotTerminalError extends Error {}

function runScript(host, script, input, run) {
  if (host && !SSH_TOKEN.test(host)) return Promise.reject(new BotTerminalError("Invalid session device."));
  const [file, args] = host
    ? ["ssh", ["-T", ...SSH_MUX_OPTIONS, "-o", "ForwardAgent=no", "--", host, remoteShell(script)]]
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

/** Sends keys by their tmux names. */
export async function pressKeys(host, session, keys, run = execFile) {
  if (!keys.every(key => /^(?:Up|Down|Enter|[yn])$/.test(key))) throw new BotTerminalError("Invalid key.");
  if (keys.length) await runScript(host, keys.map(key => `${tmuxCommand(host)} send-keys -t ${targetOf(session)} ${key}`).join(" && sleep 0.1 && "), "", run);
}
