// Moving a session's work to another device: the Git checkout it works in
// (branch, commits and uncommitted files) and, for Claude Code, the
// conversation with its subagent transcripts and file history, so the agent
// can be resumed there by id. Devices never talk to each other: every byte is
// streamed from the source device through this agent into the target device,
// over the same ssh paths the other Git routes use, and never stored here.
//
// Steps, each one fixed /bin/sh script with positional arguments:
// 1. Source: snapshot the working tree exactly as checkpoints do (tracked
//    files plus untracked files that are not ignored) into a commit parented
//    on HEAD, kept at refs/pzzacode/move/<id>. Nothing the user sees changes.
// 2. Target: read its home folder and check no program runs in the mapped
//    folder there.
// 3. Claude Code: the conversation, its subagent transcripts and tool output,
//    file history and todos are streamed as a tar into a private temporary
//    folder on the target, checked (regular files only) and moved into the
//    target's Claude config folder. This only adds files, so a failure here
//    leaves the target's checkout as it was.
// 4. A Git bundle of the branch and that commit is streamed source -> target:
//    first a thin one (commits origin lacks), the whole history only when the
//    target cannot complete the thin one. A missing checkout is cloned from
//    origin first.
// 5. Target: under the checkpoint lock, a checkout with work of its own is
//    saved as a "backup" checkpoint (restorable from the Checkpoints panel),
//    then the files are moved to the source's tree in one git read-tree -m -u
//    (which checks every path before writing any) and HEAD is pointed at the
//    same branch and commit. A local branch the move replaces stays at
//    refs/pzzacode/move-replaced/<id>.
//
// The source checkout is never written apart from its move ref, which is
// removed once the target holds the commits. Starting the agent on the
// target and stopping the source session are up to the app.
import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { CHECKPOINT_PRELUDE } from "./checkpoints.js";
import { remoteGitReviewCommand } from "./git-review.js";
import { IS_CLIENT, DEVBOX } from "./config.js";
import { SSH_TOKEN, deviceEnv } from "./shell.js";
import { SESSION_AGENTS, validAgentAccount } from "./session-agents.js";
import { paneProbe } from "./projects.js";

export const MOVE_LIMITS = {
  inspectMs: 60_000,
  applyMs: 120_000,
  transferMs: 15 * 60_000,
  bundleBytes: 4 * 1024 * 1024 * 1024,
  transcriptBytes: 1024 * 1024 * 1024,
  buffer: 1024 * 1024,
  folder: 4096,
  reason: 2000,
};

export class SessionMoveError extends Error {
  constructor(message, status = 409) {
    super(message);
    this.status = status;
  }
}

const CLAUDE = SESSION_AGENTS.find((agent) => agent.id === "claude");
const UUID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const CONTROL = /[\u0000-\u001f\u007f]/;
const SHA = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const MOVE_ID = /^[0-9a-f]{16}$/;
// Where a Claude Code conversation lives inside its config folder. Claude
// names the folder after the working directory with every other character
// turned into "-", so only those characters can appear.
const TRANSCRIPT = /^projects\/[A-Za-z0-9._-]{1,255}\/[0-9a-fA-F-]{36}\.jsonl$/;

const RS = "\u001e";
const V = (expression) => `\${${expression}}`;

// Claude's folder name for a working directory (see claudeProjectSlug in
// agent-usage/claude.js). Claude also finds a conversation by id from any
// folder, so an approximate name still resumes.
export const claudeProjectSlug = (cwd) => cwd.replace(/[^a-zA-Z0-9]/g, "-");

// ------------------------------------------------------------------ scripts

// $1 folder, $2 move id, $3 conversation id or "", $4 Claude config folder
// or "" (the default ~/.claude). Snapshots the working tree into a commit at
// refs/pzzacode/move/$2 and reports what the target needs.
export const SOURCE_SCRIPT = `${CHECKPOINT_PRELUDE}lock || exit $?
here=$(cd -P -- "$1" 2>/dev/null && pwd -P) || exit 3
case $here in "$real"|"$real"/*) ;; *) exit 3 ;; esac
rel=${V('here#"$real"')}
rel=${V("rel#/")}
src_head=$(git rev-parse -q --verify HEAD 2>/dev/null) || exit 31
src_branch=$(git symbolic-ref --short -q HEAD 2>/dev/null)
src_origin=$(git remote get-url origin 2>/dev/null)
gd=$(git rev-parse --git-dir 2>/dev/null) || exit 3
gd=$(cd -P -- "$gd" 2>/dev/null && pwd -P) || exit 3
if [ -n "$(git ls-files --unmerged 2>/dev/null)" ] || [ -f "$gd/MERGE_HEAD" ] || [ -f "$gd/CHERRY_PICK_HEAD" ] || [ -f "$gd/REVERT_HEAD" ] || [ -d "$gd/rebase-merge" ] || [ -d "$gd/rebase-apply" ]; then exit 32; fi
snapshot || exit $?
wip=$(printf 'PzzaCode session move\\n' | git commit-tree "$tree" -p "$src_head" 2>/dev/null) || exit 14
git update-ref "refs/pzzacode/move/$2" "$wip" "" 2>/dev/null || exit 14
changes=$(tdiff --name-only "$src_head" "$tree" | wc -l)
emit home "$HOME"
emit top "$real"
emit rel "$rel"
emit head "$src_head"
emit branch "$src_branch"
emit origin "$src_origin"
emit work "$wip"
emit changes "$((changes))"
emit skipped "$skipped"
if [ -n "$3" ]; then
  cfg=$4
  [ -n "$cfg" ] || cfg="$HOME/.claude"
  for f in "$cfg"/projects/*/"$3".jsonl; do
    if [ -f "$f" ] && [ ! -L "$f" ]; then emit transcript "${V('f#"$cfg"/')}"; break; fi
  done
fi
exit 0`;

// $1 top-level folder, $2 move id, $3 branch or "", $4 "thin" or "full".
// Writes the bundle to stdout.
export const BUNDLE_SCRIPT = `export LC_ALL=C GIT_TERMINAL_PROMPT=0
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_NAMESPACE
PATH="$PATH:/opt/homebrew/bin:/usr/local/bin"
cd -P -- "$1" 2>/dev/null || exit 3
git rev-parse -q --verify "refs/pzzacode/move/$2" >/dev/null 2>&1 || exit 33
set -- "refs/pzzacode/move/$2" "$3" "$4"
branch=$2
mode=$3
set -- "$1"
[ -z "$branch" ] || set -- "$@" "refs/heads/$branch"
if [ "$mode" = thin ] && [ -n "$(git for-each-ref --count=1 refs/remotes/origin 2>/dev/null)" ]; then
  exec git bundle create - "$@" --not --remotes=origin
fi
exec git bundle create - "$@"`;

// $1 source top-level folder, $2 move id. Removes the move ref.
export const SOURCE_CLEANUP_SCRIPT = `cd -P -- "$1" 2>/dev/null || exit 0
git update-ref -d "refs/pzzacode/move/$2" 2>/dev/null
exit 0`;

// $1 a Claude Code account folder name or "". Prints the target's home
// folder, whether that account folder exists there, and its panes' commands
// and folders (from `probe`, the same listing Project Sync reads) for the
// busy check before anything is written.
export function targetProbeScript(probe) {
  return `printf '\\036home\\n%s\\n' "$HOME"
if [ -n "$1" ] && [ -d "$HOME/$1" ] && [ ! -L "$HOME/$1" ]; then printf '\\036account\\n1\\n'; fi
printf '\\036panes\\n'
{ ${probe}; } 2>/dev/null | head -c 262144
exit 0`;
}

// $1 target top-level folder, $2 origin or "", $3 move id, $4 branch tip,
// $5 work commit. Reads the bundle on stdin. Clones the checkout from origin
// when it is missing (into a private folder first, then moved into place),
// and fetches the bundle's commits into refs/pzzacode/move/$3. Exit 30: the
// bundle needs commits the target lacks (send the full history).
export const RECEIVE_SCRIPT = `export LC_ALL=C GIT_TERMINAL_PROMPT=0
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_NAMESPACE
PATH="$PATH:/opt/homebrew/bin:/usr/local/bin"
umask 077
emit() { printf '\\036%s\\n%s\\n' "$1" "$2"; }
case $1 in "$HOME"/*) ;; *) exit 40 ;; esac
fresh=0
if [ ! -e "$1" ] && [ ! -L "$1" ]; then
  parent=$(dirname "$1")
  mkdir -p -- "$parent" 2>/dev/null || exit 41
  tmp=$(mktemp -d "$parent/.pzza-move-clone.XXXXXX") || exit 41
  if [ -n "$2" ]; then
    if ! git clone -q --no-checkout -- "$2" "$tmp/repo" 2>"$tmp/err"; then head -c 2000 "$tmp/err" >&2; rm -rf -- "$tmp"; exit 42; fi
  else
    git init -q "$tmp/repo" >/dev/null 2>&1 || { rm -rf -- "$tmp"; exit 42; }
  fi
  if [ -e "$1" ] || [ -L "$1" ]; then rm -rf -- "$tmp"; exit 43; fi
  mv -- "$tmp/repo" "$1" || { rm -rf -- "$tmp"; exit 41; }
  rmdir -- "$tmp" 2>/dev/null
  fresh=1
else
  [ -d "$1" ] && [ ! -L "$1" ] || exit 44
  top=$(git -C "$1" rev-parse --show-toplevel 2>/dev/null) || exit 44
  [ "$(cd -P -- "$top" && pwd -P)" = "$(cd -P -- "$1" && pwd -P)" ] || exit 44
  [ "$(git -C "$1" remote get-url origin 2>/dev/null)" = "$2" ] || exit 45
  if [ -n "$2" ]; then git -C "$1" fetch -q origin >/dev/null 2>&1 || true; fi
fi
emit fresh "$fresh"
gitdir=$(git -C "$1" rev-parse --absolute-git-dir 2>/dev/null) || exit 44
bundle="$gitdir/pzza-move-$3.bundle"
trap 'rm -f -- "$bundle"' EXIT
trap 'exit 129' HUP INT TERM PIPE
cat > "$bundle" || exit 46
git -C "$1" bundle verify "$bundle" >/dev/null 2>&1 || exit 30
git -C "$1" fetch -q "$bundle" "+refs/*:refs/pzzacode/move-in/$3/*" >/dev/null 2>&1 || exit 47
git -C "$1" for-each-ref --format='%(refname)' "refs/pzzacode/move-in/$3/" | while read -r ref; do git -C "$1" update-ref -d "$ref"; done
git -C "$1" cat-file -e "$4^{commit}" 2>/dev/null && git -C "$1" cat-file -e "$5^{commit}" 2>/dev/null || exit 30
git -C "$1" update-ref "refs/pzzacode/move/$3" "$5" || exit 47
exit 0`;

// $1 target top-level folder, $2 move id, $3 branch or "", $4 branch tip,
// $5 work commit, $6 1 for a checkout cloned by this move. Holds the
// checkpoint lock. Exit 21: files in the way (listed), 23: git refused.
export const APPLY_SCRIPT = `${CHECKPOINT_PRELUDE}lock || exit $?
[ "$(git rev-parse -q --verify "refs/pzzacode/move/$2" 2>/dev/null)" = "$5" ] || exit 47
gd=$(git rev-parse --git-dir 2>/dev/null) || exit 3
gd=$(cd -P -- "$gd" 2>/dev/null && pwd -P) || exit 3
if [ -n "$(git ls-files --unmerged 2>/dev/null)" ] || [ -f "$gd/MERGE_HEAD" ] || [ -f "$gd/CHERRY_PICK_HEAD" ] || [ -f "$gd/REVERT_HEAD" ] || [ -d "$gd/rebase-merge" ] || [ -d "$gd/rebase-apply" ]; then exit 48; fi
wtree=$(tree_of "$5") || exit 47
snapshot || exit $?
if [ "$6" != 1 ]; then
  # Only a checkout with something of its own to lose gets a backup: changed
  # or untracked files, or a detached HEAD the move would leave behind.
  htree=$(tree_of HEAD) || htree=""
  if [ "$tree" != "$htree" ] || ! git symbolic-ref -q HEAD >/dev/null 2>&1; then
    record backup "Before a session moved here" "" "" || exit $?
    emit backup "$id"
  fi
fi
guard "$tree" "$wtree"
if [ -s "$work/blocked" ]; then printf '\\036blocked\\n'; head -c 65536 "$work/blocked"; printf '\\n'; exit 21; fi
if [ -n "$reason" ]; then emit reason "$reason"; exit 21; fi
if [ -n "$3" ]; then
  old=$(git rev-parse -q --verify "refs/heads/$3" 2>/dev/null)
  if [ -n "$old" ] && [ "$old" != "$4" ] && ! git merge-base --is-ancestor "$old" "$4" 2>/dev/null; then
    git update-ref "refs/pzzacode/move-replaced/$2" "$old" || exit 14
    emit replaced "$old"
  fi
fi
# From here a stop request waits: the files are written in one step.
trap "" TERM
if ! GIT_INDEX_FILE="$work/index" git -c core.fsmonitor=false read-tree -m -u "$tree" "$wtree" > /dev/null 2> "$work/refused"; then
  emit reason "$(head -c ${MOVE_LIMITS.reason} "$work/refused")"; exit 23
fi
if [ -n "$3" ]; then
  git update-ref "refs/heads/$3" "$4" && git symbolic-ref HEAD "refs/heads/$3" || exit 50
else
  git update-ref --no-deref HEAD "$4" || exit 50
fi
# The index follows HEAD; the working files stay as moved, so the moved
# changes show as uncommitted again.
git reset -q >/dev/null 2>&1 || exit 50
git update-ref -d "refs/pzzacode/move/$2" 2>/dev/null
prune
emit done 1
exit 0`;

// $1 Claude config folder, $2 transcript path inside it, $3 conversation id.
// Writes a tar of the conversation, its subagent transcripts and tool output
// (the folder named after it), its file history and its todo lists.
export const TRANSCRIPT_PACK_SCRIPT = `export LC_ALL=C
cd -P -- "$1" 2>/dev/null || exit 60
[ -f "$2" ] && [ ! -L "$2" ] || exit 64
set -- "$2" "$3"
id=$2
dir=${V("1%.jsonl")}
[ -d "$dir" ] && [ ! -L "$dir" ] && set -- "$@" "$dir"
[ -d "file-history/$id" ] && [ ! -L "file-history/$id" ] && set -- "$@" "file-history/$id"
for todo in todos/"$id"-*.json; do [ -f "$todo" ] && [ ! -L "$todo" ] && set -- "$@" "$todo"; done
first=$1
shift 2
exec tar -cf - "$first" "$@"`;

// $1 Claude config folder on the target, $2 the transcript's path on the
// source, $3 conversation id, $4 the target's folder name for the session's
// working directory. Reads the tar on stdin into a private temporary folder,
// refuses anything but regular files and folders, then moves the known
// pieces into place.
export const TRANSCRIPT_UNPACK_SCRIPT = `export LC_ALL=C
umask 077
case $1 in "$HOME"/*) ;; *) exit 40 ;; esac
mkdir -p -- "$1" 2>/dev/null || exit 61
tmp=$(mktemp -d "$1/.pzza-move.XXXXXX") || exit 61
trap 'rm -rf -- "$tmp"' EXIT
trap 'exit 129' HUP INT TERM PIPE
tar -xf - -C "$tmp" 2>/dev/null || exit 62
[ -z "$(find "$tmp" ! -type f ! -type d -print 2>/dev/null | head -n 1)" ] || exit 63
[ -f "$tmp/$2" ] || exit 64
dest="$1/projects/$4"
mkdir -p -- "$dest" || exit 61
mv -f -- "$tmp/$2" "$dest/$3.jsonl" || exit 61
sub="$tmp/${V("2%.jsonl")}"
if [ -d "$sub" ]; then rm -rf -- "$dest/$3"; mv -- "$sub" "$dest/$3" || exit 61; fi
if [ -d "$tmp/file-history/$3" ]; then mkdir -p -- "$1/file-history" && rm -rf -- "$1/file-history/$3" && mv -- "$tmp/file-history/$3" "$1/file-history/$3" || exit 61; fi
for todo in "$tmp"/todos/"$3"-*.json; do [ -f "$todo" ] || continue; mkdir -p -- "$1/todos" && mv -f -- "$todo" "$1/todos/" || exit 61; done
exit 0`;

// $1 target top-level folder. Removes a checkout this move cloned when the
// move then failed, but only while it is still empty: nothing but .git in
// the folder and nothing in its index, so no file of anyone's is ever lost.
export const EMPTY_CLONE_CLEANUP_SCRIPT = `case $1 in "$HOME"/*) ;; *) exit 0 ;; esac
[ -d "$1/.git" ] && [ ! -L "$1" ] || exit 0
[ -z "$(ls -A "$1" | grep -vx '.git')" ] || exit 0
[ -z "$(git -C "$1" ls-files 2>/dev/null | head -n 1)" ] || exit 0
rm -rf -- "$1"
exit 0`;

// ------------------------------------------------------------------ runners

const isLocal = (host) => !host && !IS_CLIENT;

function command(host, script, args) {
  return isLocal(host)
    ? ["/bin/sh", ["-c", script, "pzza-move", ...args]]
    : remoteGitReviewCommand(host, script, args);
}

// One script, output collected. Resolves { code, stdout, stderr }; rejects
// only when the device cannot be reached or the script runs too long.
function runScript(host, script, args, { timeout = MOVE_LIMITS.inspectMs, exec = execFile } = {}) {
  const [cmd, cmdArgs] = command(host, script, args);
  return new Promise((resolve, reject) => {
    exec(cmd, cmdArgs, { env: deviceEnv(host || (IS_CLIENT ? DEVBOX : "")), timeout, maxBuffer: MOVE_LIMITS.buffer, encoding: "buffer" }, (error, stdout, stderr) => {
      const code = error ? error.code : 0;
      if (error && (typeof code !== "number" || (code === 255 && !isLocal(host)) || error.killed)) {
        reject(new SessionMoveError(error.killed ? "The device did not answer in time." : "Could not reach the device.", 503));
        return;
      }
      resolve({ code, stdout: Buffer.from(stdout ?? ""), stderr: Buffer.from(stderr ?? "") });
    });
  });
}

// Streams one script's stdout into another's stdin, on two devices, never
// holding more than a pipe buffer here. Resolves both exit codes and the
// receiver's output; an overrun or timeout stops both sides.
function pipeScripts(from, to, { limit, timeout = MOVE_LIMITS.transferMs, spawnImpl = spawn } = {}) {
  return new Promise((resolve) => {
    const [fromCmd, fromArgs] = command(from.host, from.script, from.args);
    const [toCmd, toArgs] = command(to.host, to.script, to.args);
    const source = spawnImpl(fromCmd, fromArgs, { env: deviceEnv(from.host || (IS_CLIENT ? DEVBOX : "")), stdio: ["ignore", "pipe", "pipe"] });
    const target = spawnImpl(toCmd, toArgs, { env: deviceEnv(to.host || (IS_CLIENT ? DEVBOX : "")), stdio: ["pipe", "pipe", "pipe"] });
    const out = [];
    let errText = "";
    let bytes = 0;
    let failure = null;
    let sourceCode = null;
    let targetCode = null;
    // Set when the receiver ended first and the sender was stopped for it:
    // the sender's exit then says nothing, the receiver's code is the reason.
    let sourceStopped = false;
    let done = 0;
    const stop = (reason) => {
      if (!failure) failure = reason;
      source.kill();
      target.kill();
    };
    const timer = setTimeout(() => stop("timeout"), timeout);
    const settle = () => {
      if (++done < 2) return;
      clearTimeout(timer);
      resolve({ sourceCode, targetCode, sourceStopped, failure, stdout: Buffer.concat(out), stderr: errText.trim() });
    };
    source.stdout.on("data", (chunk) => {
      bytes += chunk.length;
      if (bytes > limit) { stop("too-large"); return; }
      if (!target.stdin.write(chunk)) {
        source.stdout.pause();
        target.stdin.once("drain", () => source.stdout.resume());
      }
    });
    source.stdout.on("end", () => target.stdin.end());
    source.stderr.on("data", () => { /* git's progress and warnings are not shown */ });
    target.stdin.on("error", () => { /* the receiver's exit code reports a refused write */ });
    target.stdout.on("data", (chunk) => { if (out.reduce((size, part) => size + part.length, 0) < MOVE_LIMITS.buffer) out.push(chunk); });
    target.stderr.on("data", (chunk) => { errText = (errText + chunk).slice(-MOVE_LIMITS.reason); });
    source.on("error", () => { stop("spawn"); });
    target.on("error", () => { stop("spawn"); });
    source.on("close", (code) => { sourceCode = code; if (code !== 0) target.stdin.end(); settle(); });
    target.on("close", (code) => { targetCode = code; if (sourceCode === null) { sourceStopped = true; source.kill(); } settle(); });
  });
}

// Whether the sending script itself failed: not when it was only stopped
// because the receiver had already refused (its own exit code reports why).
const senderFailed = (piped) => piped.sourceCode !== 0 && !(piped.sourceStopped && piped.targetCode !== 0);

function sections(buffer) {
  const out = new Map();
  for (const record of buffer.toString("utf8").split(RS).slice(1)) {
    const newline = record.indexOf("\n");
    const name = newline < 0 ? record : record.slice(0, newline);
    const body = newline < 0 ? "" : record.slice(newline + 1);
    out.set(name, body.endsWith("\n") ? body.slice(0, -1) : body);
  }
  return out;
}

const SHELLS = new Set(["bash", "zsh", "fish", "sh", "dash", "ksh", "mksh", "tcsh", "csh", "nu", "xonsh", "elvish", "login"]);

/**
 * The program a terminal pane on the target runs in `folder` or below it,
 * from "command<TAB>path" lines; null when only shells are there. Moving
 * files under a running dev server or agent would pull them out from under it.
 */
export function busyProgram(panes, folder) {
  for (const line of panes.split("\n")) {
    const tab = line.indexOf("\t");
    if (tab < 0) continue;
    const name = line.slice(0, tab).replace(/^-/, "");
    const path = line.slice(tab + 1);
    if (path !== folder && !path.startsWith(`${folder}/`)) continue;
    if (!SHELLS.has(name)) return name.replace(/[^A-Za-z0-9._+-]/g, "") || "a program";
  }
  return null;
}

// ------------------------------------------------------------------ request

function host(value, label) {
  if (value === undefined || value === "") return "";
  if (typeof value !== "string" || !SSH_TOKEN.test(value)) throw new SessionMoveError(`Invalid ${label} device.`, 400);
  return value;
}

function absolute(value, label) {
  if (typeof value !== "string" || !value.startsWith("/") || value.length > MOVE_LIMITS.folder || CONTROL.test(value) || value.split("/").some((part) => part === "..")) {
    throw new SessionMoveError(`Choose an absolute ${label}.`, 400);
  }
  return value.length > 1 ? value.replace(/\/+$/, "") : value;
}

/**
 * The checked request: `from` and `to` devices ("" for this one), the
 * session's `folder` on the source, and for Claude Code the `conversation`
 * id and the `account` config folder it runs with (absent: ~/.claude).
 */
export function validateMoveRequest(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new SessionMoveError("Invalid move request.", 400);
  const known = new Set(["from", "to", "folder", "conversation", "account"]);
  for (const key of Object.keys(body)) if (!known.has(key)) throw new SessionMoveError(`Unknown field ${key}.`, 400);
  const from = host(body.from, "source");
  const to = host(body.to, "target");
  if (from === to) throw new SessionMoveError("Choose another device to move the session to.", 400);
  const folder = absolute(body.folder, "session folder");
  let conversation = null;
  if (body.conversation !== undefined && body.conversation !== null) {
    if (typeof body.conversation !== "string" || !UUID.test(body.conversation)) throw new SessionMoveError("Invalid Claude Code conversation id.", 400);
    conversation = body.conversation.toLowerCase();
  }
  let account = null;
  if (body.account !== undefined && body.account !== null) {
    if (!conversation) throw new SessionMoveError("An account folder only goes with a conversation.", 400);
    if (!validAgentAccount(CLAUDE, body.account)) throw new SessionMoveError("Invalid Claude Code account folder.", 400);
    account = body.account;
  }
  return { from, to, folder, conversation, account };
}

const SOURCE_ERRORS = {
  3: "This session's folder is not inside a Git repository, so its work cannot be carried over.",
  12: "This folder has too many untracked files to carry over. Add build output and dependencies to .gitignore.",
  13: "Git could not take a snapshot of this folder.",
  14: "Git could not record the work to move.",
  15: "Another checkpoint operation is running in this repository. Try again in a moment.",
  31: "This repository has no commits yet. Commit once before moving the session.",
  32: "This repository is in the middle of a merge, rebase or cherry-pick. Finish it before moving the session.",
};

const RECEIVE_ERRORS = {
  40: "The session's folder is outside the home folder on the target device.",
  41: "Could not create the folder on the target device.",
  42: "Could not clone the repository on the target device. Check that it can reach origin.",
  43: "The folder appeared on the target device during the move. Try again.",
  44: "A folder with that name on the target device is not this repository's checkout.",
  45: "The checkout on the target device has a different origin.",
  46: "Could not store the transferred work on the target device.",
  47: "The target device could not read the transferred work.",
};

const APPLY_ERRORS = {
  3: "The checkout on the target device is not a Git repository.",
  13: "Git could not take a snapshot on the target device.",
  14: "Git could not save a backup on the target device, so nothing was changed.",
  15: "A checkpoint operation is running on the target device. Try again in a moment.",
  47: "The transferred work is missing on the target device.",
  48: "The checkout on the target device is in the middle of a merge, rebase or cherry-pick.",
  50: "The files were moved, but Git could not switch the branch on the target device.",
};

const TRANSCRIPT_ERRORS = {
  40: "The Claude Code folder on the target device is outside its home folder.",
  60: "The Claude Code folder could not be read on this device.",
  61: "Could not write the conversation on the target device.",
  62: "The conversation could not be unpacked on the target device.",
  63: "The conversation contained links or special files and was not copied.",
  64: "The conversation file was not found.",
};

const moveError = (table, code, fallback) => new SessionMoveError(table[code] ?? fallback, code === 30 ? 409 : 502);

/**
 * Carries the work of a session in `folder` on `from` over to `to` and
 * returns where it landed: { folder, top, branch, head, changes, skipped,
 * cloned, backup, replaced, conversation: { account, moved } | null }.
 * The session itself is left running; the caller starts the agent on the
 * target and only then stops the source.
 */
export async function moveSessionWork(body, { exec, spawnImpl, id = randomBytes(8).toString("hex"), probe = paneProbe } = {}) {
  const request = validateMoveRequest(body);
  if (!MOVE_ID.test(id)) throw new SessionMoveError("Invalid move id.", 500);
  const { from, to, folder, conversation, account } = request;

  // 1. Snapshot on the source.
  const inspected = await runScript(from, SOURCE_SCRIPT, [folder, id, conversation ?? "", account ?? ""], { exec });
  if (inspected.code !== 0) throw moveError(SOURCE_ERRORS, inspected.code, "Could not read this session's work.");
  const src = sections(inspected.stdout);
  const sourceHome = src.get("home") ?? "";
  const top = src.get("top") ?? "";
  const rel = src.get("rel") ?? "";
  const head = src.get("head") ?? "";
  const work = src.get("work") ?? "";
  const branch = src.get("branch") ?? "";
  const origin = src.get("origin") ?? "";
  const transcript = src.get("transcript") ?? "";
  if (!SHA.test(head) || !SHA.test(work) || !top.startsWith("/") || CONTROL.test(branch) || CONTROL.test(origin)) throw new SessionMoveError("This device returned an unexpected answer.", 502);
  const cleanupSource = () => runScript(from, SOURCE_CLEANUP_SCRIPT, [top, id], { exec }).catch(() => undefined);

  try {
    // 2. Where it goes on the target: the same place relative to the home folder.
    if (!sourceHome || (top !== sourceHome && !top.startsWith(`${sourceHome}/`))) throw new SessionMoveError("Only folders inside the home folder can be moved to another device.");
    if (top === sourceHome) throw new SessionMoveError("The home folder itself is a Git repository; move a project folder instead.");
    if (conversation && !TRANSCRIPT.test(transcript)) throw new SessionMoveError("The Claude Code conversation was not found on this device, so it cannot be resumed elsewhere.");
    const accountName = account ? account.slice(account.lastIndexOf("/") + 1) : "";
    const probed = await runScript(to, targetProbeScript(probe(to)), [accountName], { exec });
    const target = sections(probed.stdout);
    const targetHome = target.get("home") ?? "";
    if (!targetHome.startsWith("/") || CONTROL.test(targetHome)) throw new SessionMoveError("Could not read the home folder on the target device.", 502);
    const targetTop = targetHome + top.slice(sourceHome.length);
    const targetFolder = rel ? `${targetTop}/${rel}` : targetTop;
    const busy = busyProgram(target.get("panes") ?? "", targetTop);
    if (busy) throw new SessionMoveError(`A terminal session on the target device is running ${busy} in ${targetTop}. Stop it, then move again.`);
    // The same account folder when the target has it; otherwise the default
    // one, never a folder created here (it would hold no login).
    const targetAccount = account && target.get("account") === "1" ? `${targetHome}/${accountName}` : null;

    // 3. The conversation first: it only adds files to the target's Claude
    // folder, so a failure here leaves the target's checkout untouched.
    let movedConversation = null;
    if (conversation) {
      const piped = await pipeScripts(
        { host: from, script: TRANSCRIPT_PACK_SCRIPT, args: [account ?? `${sourceHome}/.claude`, transcript, conversation] },
        { host: to, script: TRANSCRIPT_UNPACK_SCRIPT, args: [targetAccount ?? `${targetHome}/.claude`, transcript, conversation, claudeProjectSlug(targetFolder)] },
        { limit: MOVE_LIMITS.transcriptBytes, spawnImpl },
      );
      if (piped.failure === "too-large") throw new SessionMoveError("The conversation is too large to transfer.", 413);
      if (piped.failure) throw new SessionMoveError(piped.failure === "timeout" ? "Transferring the conversation timed out." : "Could not transfer the conversation.", 503);
      if (senderFailed(piped)) throw moveError(TRANSCRIPT_ERRORS, piped.sourceCode === 60 || piped.sourceCode === 64 ? piped.sourceCode : -1, "Could not read the conversation on this device.");
      if (piped.targetCode !== 0) throw moveError(TRANSCRIPT_ERRORS, piped.targetCode, "Could not write the conversation on the target device.");
      movedConversation = { id: conversation, account: targetAccount, accountMissing: !!account && !targetAccount };
    }

    // 4. Commits: thin first, the whole history when the target needs it.
    const transfer = (mode) => pipeScripts(
      { host: from, script: BUNDLE_SCRIPT, args: [top, id, branch, mode] },
      { host: to, script: RECEIVE_SCRIPT, args: [targetTop, origin, id, head, work] },
      { limit: MOVE_LIMITS.bundleBytes, spawnImpl },
    );
    let cloned = false;
    let backup = null;
    let replaced = null;
    try {
      let sent = await transfer("thin");
      // The thin attempt may have cloned the checkout before it found commits
      // missing; the full one then sees an existing (empty) checkout.
      cloned = sections(sent.stdout).get("fresh") === "1";
      if (sent.targetCode === 30 && sent.sourceCode === 0 && !sent.failure) {
        sent = await transfer("full");
        cloned = cloned || sections(sent.stdout).get("fresh") === "1";
      }
      if (sent.failure === "too-large") throw new SessionMoveError("The repository history is too large to transfer.", 413);
      if (sent.failure === "timeout") throw new SessionMoveError("Transferring the work timed out.", 504);
      if (sent.failure || sent.sourceCode === 255 || sent.targetCode === 255) throw new SessionMoveError("Could not reach a device during the transfer.", 503);
      if (senderFailed(sent)) throw new SessionMoveError("Git could not package the work on this device.", 502);
      if (sent.targetCode !== 0) throw moveError(RECEIVE_ERRORS, sent.targetCode, "The target device could not take the work.");

      // 5. Files and branch on the target.
      const applied = await runScript(to, APPLY_SCRIPT, [targetTop, id, branch, head, work, cloned ? "1" : "0"], { exec, timeout: MOVE_LIMITS.applyMs });
      const result = sections(applied.stdout);
      if (applied.code === 21) {
        const blocked = (result.get("blocked") ?? "").split("\0").filter(Boolean).slice(0, 5);
        throw new SessionMoveError(blocked.length
          ? `Files on the target device are in the way: ${blocked.join(", ")}. Move or delete them, then try again.`
          : `The target device's checkout cannot take the work: ${result.get("reason") ?? "files are in the way"}.`);
      }
      if (applied.code === 23) throw new SessionMoveError(`Git refused to update the files on the target device: ${(result.get("reason") ?? "").trim() || "unknown reason"}.`);
      if (applied.code !== 0) throw moveError(APPLY_ERRORS, applied.code, "Could not apply the work on the target device.");
      backup = Number(result.get("backup") ?? 0) || null;
      replaced = result.get("replaced") ?? null;
    } catch (error) {
      // A checkout cloned for this move and left empty by its failure goes again.
      if (cloned) await runScript(to, EMPTY_CLONE_CLEANUP_SCRIPT, [targetTop], { exec }).catch(() => undefined);
      throw error;
    }

    return {
      folder: targetFolder,
      top: targetTop,
      branch: branch || null,
      head,
      changes: Number(src.get("changes") ?? 0) || 0,
      skipped: Number(src.get("skipped") ?? 0) || 0,
      cloned,
      backup,
      replaced,
      conversation: movedConversation,
    };
  } finally {
    await cleanupSource();
  }
}
