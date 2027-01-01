// The files a bot takes along when it works on another device. They live on
// this device; the other one gets a copy at the same place under its own home
// folder:
//
// - before a job, whatever is newer here goes there;
// - after a job, what changed there since comes back. A marker file touched
//   after each copy tells those apart, by change time, so a file the bot only
//   moved or unpacked counts too. The newest version of a file wins, and one
//   replaced here is kept for a week under bot-files/ in the state folder.
//
// Nothing is ever deleted on either side. rsync does the copying, with the
// options that both it and the openrsync of macOS know.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { STATE_DIR } from "./config.js";
import { remoteShell } from "./remote-shell.js";
import { deviceEnv } from "./shell.js";

export const FILES_LIMITS = { paths: 20, reads: 10, length: 1024 };
const KEPT_DAYS = 7;
const DAY_MS = 86400000;
const LIST_BYTES = 16 * 1024 * 1024;
/** Rebuilt on each device, or kept in step by Git itself. */
const LEFT_OUT = ["node_modules", ".git", ".DS_Store"];
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;

export class BotFilesError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

/** The chosen files and folders as "~/…", without one that another already holds. Settings and keys (~/.something) stay where they are. */
export function readBotFiles(value, home = os.homedir()) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > FILES_LIMITS.paths) throw new BotFilesError(`A bot can take at most ${FILES_LIMITS.paths} files and folders along.`);
  const paths = value.map(item => {
    if (typeof item !== "string" || item.length > FILES_LIMITS.length || CONTROL.test(item)) throw new BotFilesError("Choose a file or folder to take along.");
    const rest = item.startsWith(`${home}/`) ? item.slice(home.length + 1) : item.startsWith("~/") ? item.slice(2) : "";
    const inside = path.posix.normalize(rest).replace(/\/+$/, "");
    if (!rest || inside === "." || inside.split("/").includes("..")) throw new BotFilesError("Choose a folder inside your home folder, not all of it.");
    if (inside.startsWith(".")) throw new BotFilesError(`~/${inside} holds settings of this device, so it stays here.`);
    return `~/${inside}`;
  });
  return [...new Set(paths)].filter(item => !paths.some(other => item.startsWith(`${other}/`)));
}

/** The files and folders that go with a bot's system prompt. */
export function readBotReads(value, home = os.homedir()) {
  if (Array.isArray(value) && value.length > FILES_LIMITS.reads) throw new BotFilesError(`A system prompt can have at most ${FILES_LIMITS.reads} files and folders.`);
  return readBotFiles(value, home);
}

/** All that has to be on a bot's device: what it takes along and what its system prompt comes with. */
export const carriedFiles = ({ files = [], reads = [] }) => {
  const all = [...new Set([...files, ...reads])];
  return all.filter(item => !all.some(other => item.startsWith(`${other}/`)));
};

/** A text with this device's home folder written as "~", so its paths hold on another device too. */
export function portablePaths(text, home = os.homedir()) {
  const place = home.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return text.replace(new RegExp(`(?<![\\w./~-])${place}(?=/|$|[\\s"'\`,;:)])`, "gm"), "~");
}

/** The files and folders of this device a text names, to offer them. */
export function filesNamedIn(text, home = os.homedir()) {
  const found = new Set();
  for (const [match] of portablePaths(text, home).matchAll(/(?<![\w./~-])~\/[^\s"'`<>|;,()[\]{}*]+/g)) {
    try {
      const [file] = readBotFiles([match.replace(/[.:!?/]+$/, "")], home);
      if (file && fs.existsSync(path.join(home, file.slice(2)))) found.add(file);
    } catch { /* not one that can go along */ }
  }
  return [...found].slice(0, FILES_LIMITS.paths);
}

// ------------------------------------------------------------------ copying

const SSH = ["-o", "BatchMode=yes", "-o", "ConnectTimeout=8", "-o", "StrictHostKeyChecking=yes", "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=4"];
const MARKS = ".cache/pzzacode/bot-files";

// $1 the bot, then paths under the home folder. Lists, each ending in NUL,
// the files changed since the last copy; nothing when there was none.
export const CHANGED_SCRIPT = `cd || exit 1
mark="${MARKS}/$1"
shift
[ -f "$mark" ] || exit 0
for item in "$@"; do
  [ -e "./$item" ] || continue
  find "./$item" \\( ${LEFT_OUT.map(name => `-name ${name}`).join(" -o ")} \\) -prune -o -type f -newercm "$mark" -print0 || exit 1
done`;
// $1 the bot.
export const MARK_SCRIPT = `cd && mkdir -p ${MARKS} && touch "${MARKS}/$1"`;

function run(command, args, { host, input, signal, start = spawn }) {
  return new Promise((resolve, reject) => {
    const child = start(command, args, { env: deviceEnv(host), stdio: ["pipe", "pipe", "pipe"], signal });
    const out = [];
    let size = 0, said = "";
    child.stdout.on("data", chunk => { size += chunk.length; if (size <= LIST_BYTES) out.push(chunk); });
    child.stderr.on("data", chunk => { said = (said + chunk).slice(-2000); });
    child.stdin.on("error", () => { /* the exit code says why */ });
    child.on("error", error => reject(error.name === "AbortError" ? error : new BotFilesError(error.code === "ENOENT" ? `${command} is not installed on this device.` : "The copy could not be started.", 503)));
    child.on("close", code => (size > LIST_BYTES ? reject(new BotFilesError("Too many files changed there to bring back.", 503)) : resolve({ code, stdout: Buffer.concat(out), said })));
    child.stdin.end(input ?? "");
  });
}

const onDevice = (host, script, args, options) => run("ssh", [...SSH, "--", host, remoteShell(script, args)], { host, ...options });

async function rsync(args, files, options) {
  const { code, said } = await run("rsync", [...args, "--from0", "--files-from=-", "-e", `ssh ${SSH.join(" ")}`, ...options.ends], { ...options, input: files.map(file => `${file}\0`).join("") });
  // 24: a file went away while it was copied.
  if (code === 0 || code === 24) return;
  const reason = said.split("\n").map(line => line.trim()).filter(line => line && !/^rsync error|^rsync\(\d+\): (warning|error): .*unexpected end/i.test(line)).at(-1);
  throw new BotFilesError(/rsync: (command )?not found|rsync: No such file/i.test(said) ? "Install rsync on the other device, so its files can be copied there."
    : `Its files could not be copied.${reason ? ` ${reason.slice(0, 200)}` : ""}`, 503);
}

const inHome = (files) => files.map(file => file.slice(2));

/** Brings back what changed on `host` since the last copy; returns how many files. */
export async function bringBack(host, id, files, { signal, home = os.homedir(), kept = path.join(STATE_DIR, "bot-files"), now = Date.now(), start } = {}) {
  const wanted = inHome(files);
  const { code, stdout } = await onDevice(host, CHANGED_SCRIPT, [id, ...wanted], { signal, start });
  if (code !== 0) throw new BotFilesError(code === 255 ? "Its device does not answer, so its files could not be copied." : "What it changed there could not be read.", 503);
  const changed = stdout.toString("utf8").split("\0").filter(Boolean).map(file => file.replace(/^\.\//, ""))
    .filter(file => !file.split("/").includes("..") && wanted.some(item => file === item || file.startsWith(`${item}/`)));
  if (!changed.length) return 0;
  const own = path.join(kept, id);
  for (const day of fs.existsSync(own) ? fs.readdirSync(own) : []) if (now - Date.parse(day) > KEPT_DAYS * DAY_MS) fs.rmSync(path.join(own, day), { recursive: true, force: true });
  const today = path.join(own, new Date(now).toISOString().slice(0, 10));
  await rsync(["-ltpu", "--backup", `--backup-dir=${today}`], changed, { host, signal, start, ends: [`${host}:./`, `${home}/`] });
  return changed.length;
}

/** Brings `host` up to date, after bringing back what changed there. */
export async function takeAlong(host, id, files, options = {}) {
  const { signal, home = os.homedir(), start } = options;
  const gone = files.find(file => !fs.existsSync(path.join(home, file.slice(2))));
  if (gone) throw new BotFilesError(`${gone} is no longer on this device. Take it off the list of files it takes along.`, 409);
  await bringBack(host, id, files, options);
  await rsync(["-rltpu", ...LEFT_OUT.map(name => `--exclude=${name}`)], inHome(files), { host, signal, start, ends: [`${home}/`, `${host}:./`] });
  const { code } = await onDevice(host, MARK_SCRIPT, [id], { signal, start });
  if (code !== 0) throw new BotFilesError("Its files were copied, but its device could not note when.", 503);
}

/** The size of each file or folder in KB, null for one that takes too long to add up or is gone. */
function kindOf(file) {
  const found = fs.statSync(file, { throwIfNoEntry: false });
  return found ? (found.isDirectory() ? { folder: true } : {}) : { gone: true };
}
export function sizesOf(files, { home = os.homedir(), start = spawn, limitMs = 6000 } = {}) {
  return Promise.all(files.map(async file => {
    const { stdout } = await run("du", ["-sk", path.join(home, file.slice(2))], { host: "", start, signal: AbortSignal.timeout(limitMs) }).catch(() => ({ stdout: "" }));
    const kb = Number.parseInt(stdout.toString(), 10);
    return { path: file, kb: Number.isFinite(kb) ? kb : null, ...kindOf(path.join(home, file.slice(2))) };
  }));
}
