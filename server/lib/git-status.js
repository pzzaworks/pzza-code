// Batched, read-only Git status for the folders tiles are working in: the
// checked-out branch, how much has changed in the work tree, and ahead/behind
// counts against the upstream. Local folders run git directly (no shell);
// another device gets one ssh call running a fixed script over quoted paths.
import { execFile, spawn } from "node:child_process";
import { DEVBOX, IS_CLIENT } from "./config.js";
import { SSH_MUX_OPTIONS } from "./device-remote.js";
import { remoteShell } from "./remote-shell.js";
import { SSH_TOKEN, deviceEnv, shQuote } from "./shell.js";

export const GIT_STATUS_LIMITS = { paths: 64, pathLength: 4096, localMs: 5000, remoteMs: 15000, buffer: 1024 * 1024, entries: 500, diffFiles: 200, diffMs: 3000 };
const STATUS_ARGS = ["--no-optional-locks", "status", "--porcelain=v2", "--branch", "--untracked-files=normal"];
// The lines added and removed since the last commit, staged or not.
const DIFF_ARGS = ["--no-optional-locks", "diff", "--shortstat", "--no-ext-diff", "--no-textconv", "--no-color", "HEAD", "--"];
const RECORD = "\u001e";

export function validateGitStatusRequest(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("Send a JSON object with host and paths.");
  const host = body.host ?? "";
  if (typeof host !== "string" || (host && !SSH_TOKEN.test(host))) throw new Error("Invalid device host.");
  const { paths } = body;
  if (!Array.isArray(paths) || !paths.length || paths.length > GIT_STATUS_LIMITS.paths) throw new Error(`Send between 1 and ${GIT_STATUS_LIMITS.paths} folder paths.`);
  for (const path of paths) {
    if (typeof path !== "string" || !path.startsWith("/") || path.length > GIT_STATUS_LIMITS.pathLength || /[\u0000-\u001f\u007f]/.test(path)) {
      throw new Error("Folder paths must be absolute, at most 4096 characters, without control characters.");
    }
  }
  return { host, paths: [...new Set(paths)] };
}

/** "3 files changed, 53 insertions(+), 6 deletions(-)" as its line counts; null when git printed nothing. */
export function parseShortstat(text) {
  if (!/\d+ files? changed/.test(text)) return null;
  const count = (word) => Number(new RegExp(`(\\d+) ${word}s?\\(`).exec(text)?.[1] ?? 0);
  return { added: count("insertion"), removed: count("deletion") };
}

// Reads `git status --porcelain=v2 --branch` headers and, after them, either
// its entry lines or the counts the remote script made of them. `edits` is null
// for a clean work tree: `changed` tracked files and `fresh` untracked entries
// (a new folder is one), `more` when the count stopped at the limit, and the
// lines added and removed in tracked files, null when they were not read. The
// whole answer is null when the folder is not a repo.
export function parseStatusHeaders(lines) {
  let oid = null, head = null, ahead = null, behind = null, changed = 0, fresh = 0, more = false, diff = null;
  for (const line of lines) {
    if (line.startsWith("# branch.oid ")) oid = line.slice(13).trim();
    else if (line.startsWith("# branch.head ")) head = line.slice(14).trim();
    else if (line.startsWith("# branch.ab ")) {
      const match = /^\+(\d+) -(\d+)$/.exec(line.slice(12).trim());
      if (match) { ahead = Number(match[1]); behind = Number(match[2]); }
    } else if (line.startsWith("edits ")) {
      const [, files, untracked, limited] = line.split(" ");
      changed = Number(files); fresh = Number(untracked); more = limited === "1";
    } else if (line.startsWith("lines ")) diff = parseShortstat(line);
    else if (line.startsWith("? ")) fresh += 1;
    else if (line && !line.startsWith("#")) changed += 1;
  }
  if (head === null) return null;
  const detached = head === "(detached)";
  const branch = detached ? (oid && oid !== "(initial)" ? oid.slice(0, 7) : "HEAD") : head;
  const dirty = changed + fresh > 0;
  return { branch, detached, dirty, ahead, behind, edits: dirty ? { changed, fresh, more, added: diff?.added ?? null, removed: diff?.removed ?? null } : null };
}

const LOCAL_ENV = () => ({ ...deviceEnv(""), GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" });

// One local folder: its status, then the lines of a diff of a reasonable size.
export async function localGitStatus(path, { spawnImpl = spawn, execImpl = execFile, timeoutMs = GIT_STATUS_LIMITS.localMs } = {}) {
  const status = await readLocalStatus(path, spawnImpl, timeoutMs);
  const edits = status?.edits;
  if (!edits?.changed || edits.changed > GIT_STATUS_LIMITS.diffFiles) return status;
  const text = await new Promise((resolve) => {
    execImpl("git", ["-C", path, ...DIFF_ARGS], { env: LOCAL_ENV(), timeout: GIT_STATUS_LIMITS.diffMs }, (error, stdout) => resolve(error ? "" : String(stdout)));
  });
  return { ...status, edits: { ...edits, ...parseShortstat(text) } };
}

// Streams the status and stops at the entry limit, so a huge work tree never
// buffers its whole file list.
function readLocalStatus(path, spawnImpl, timeoutMs) {
  return new Promise((resolve) => {
    let child;
    try { child = spawnImpl("git", ["-C", path, ...STATUS_ARGS], { env: LOCAL_ENV(), stdio: ["ignore", "pipe", "ignore"] }); }
    catch { resolve(null); return; }
    const lines = [];
    let rest = "", changed = 0, fresh = 0, more = false, settled = false, size = 0;
    const counted = () => [...lines, ...(changed + fresh ? [`edits ${changed} ${fresh} ${more ? 1 : 0}`] : [])];
    const read = (line) => {
      if (line.startsWith("#")) lines.push(line);
      else if (line.startsWith("? ")) fresh += 1;
      else if (line) changed += 1;
    };
    const finish = (value) => { if (settled) return; settled = true; clearTimeout(timer); resolve(value); };
    const timer = setTimeout(() => { child.kill("SIGKILL"); finish(null); }, timeoutMs);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      size += chunk.length;
      rest += chunk;
      const parts = rest.split("\n");
      rest = parts.pop() ?? "";
      for (const line of parts) {
        read(line);
        if (changed + fresh >= GIT_STATUS_LIMITS.entries) { more = true; break; }
      }
      if (more || size > GIT_STATUS_LIMITS.buffer) { more = true; child.kill("SIGTERM"); finish(parseStatusHeaders(counted())); }
    });
    child.on("error", () => finish(null));
    child.on("close", (code) => {
      if (code !== 0) { finish(null); return; }
      read(rest);
      finish(parseStatusHeaders(counted()));
    });
  });
}

// A fixed POSIX script: every path is single-quoted, each record starts with
// a record separator and the path, followed by the status headers, the counts of
// its entries and, for a diff of a reasonable size, its lines.
export function remoteGitStatusScript(paths) {
  const count = `/^#/ { print; next } /^\\? / { fresh++ } { all++ } all >= ${GIT_STATUS_LIMITS.entries} { more = 1; exit } END { if (all) print "edits", all - fresh, fresh + 0, more + 0 }`;
  return `export LC_ALL=C GIT_TERMINAL_PROMPT=0; for d in ${paths.map(shQuote).join(" ")}; do printf '\\036%s\\n' "$d"; ` +
    `s=$(git -C "$d" ${STATUS_ARGS.join(" ")} 2>/dev/null </dev/null | awk '${count}'); printf '%s\\n' "$s"; ` +
    `n=$(printf '%s\\n' "$s" | sed -n 's/^edits \\([0-9]*\\) .*/\\1/p'); ` +
    `if [ "\${n:-0}" -gt 0 ] && [ "$n" -le ${GIT_STATUS_LIMITS.diffFiles} ]; then printf 'lines %s\\n' "$(git -C "$d" ${DIFF_ARGS.join(" ")} 2>/dev/null </dev/null)"; fi; done`;
}

export function parseRemoteGitStatus(output, paths) {
  const results = Object.fromEntries(paths.map((path) => [path, null]));
  for (const record of output.split(RECORD).slice(1)) {
    const [path, ...lines] = record.split("\n");
    if (Object.hasOwn(results, path)) results[path] = parseStatusHeaders(lines);
  }
  return results;
}

export function remoteGitStatusCommand(host, paths) {
  const target = host || DEVBOX;
  return ["ssh", ["-o", "BatchMode=yes", "-o", "ConnectTimeout=8", "-o", "StrictHostKeyChecking=yes", ...SSH_MUX_OPTIONS, target, remoteShell(remoteGitStatusScript(paths))]];
}

export async function gitStatus({ host, paths }, { execImpl = execFile, spawnImpl = spawn } = {}) {
  if (!host && !IS_CLIENT) {
    // A handful at a time keeps a 64-folder poll from forking 64 gits at once.
    const results = {};
    for (let index = 0; index < paths.length; index += 8) {
      const batch = paths.slice(index, index + 8);
      const values = await Promise.all(batch.map((path) => localGitStatus(path, { spawnImpl, execImpl })));
      batch.forEach((path, offset) => { results[path] = values[offset]; });
    }
    return results;
  }
  const [cmd, args] = remoteGitStatusCommand(host, paths);
  const output = await new Promise((resolve, reject) => {
    execImpl(cmd, args, { env: deviceEnv(host || DEVBOX), timeout: GIT_STATUS_LIMITS.remoteMs, maxBuffer: GIT_STATUS_LIMITS.buffer }, (error, stdout) => {
      if (error) reject(new Error("Could not read Git status on this device."));
      else resolve(String(stdout));
    });
  });
  return parseRemoteGitStatus(output, paths);
}

export async function gitStatusRouter(req, res, url, json) {
  if (url.pathname !== "/git/status") return false;
  if (req.method !== "POST") { json(res, 405, { error: "Use POST for Git status" }); return true; }
  const { readBody } = await import("./http.js");
  let request;
  try { request = validateGitStatusRequest(await readBody(req)); }
  catch (error) { json(res, 400, { error: error.message }); return true; }
  try { json(res, 200, { results: await gitStatus(request) }); }
  catch (error) { json(res, 503, { error: error.message }); }
  return true;
}
