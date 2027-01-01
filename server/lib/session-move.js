// Moving a session's work to another device: the Git checkout it works in
// (branch, commits and uncommitted files). Devices never talk to each other:
// every byte is streamed from the source device through this agent into the
// target device, over the same ssh paths the other Git routes use, and never
// stored here. The conversation the session's agent is in travels separately
// (session-carry.js), in the `prepare` step below, as part of a handoff
// (session-handoff.js).
//
// Steps, each one fixed /bin/sh script with positional arguments:
// 1. Source: snapshot the working tree exactly as checkpoints do (tracked
//    files plus untracked files that are not ignored) into a commit parented
//    on HEAD, kept at refs/pzzacode/move/<id>. Nothing the user sees changes.
// 2. Target: read its home folder and check no program runs in the mapped
//    folder there.
// 3. `prepare` (the caller's): anything that only adds files on the target,
//    such as the agent's conversation, so a failure there leaves the target's
//    checkout as it was.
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
import { randomBytes } from "node:crypto";
import { CHECKPOINT_PRELUDE } from "./checkpoints.js";
import { SSH_TOKEN } from "./shell.js";
import { paneProbe } from "./projects.js";
import { CONTROL, SCRIPT_LIMITS, SessionMoveError, pipeScripts, runScript, sections, senderFailed } from "./session-scripts.js";

export { SessionMoveError } from "./session-scripts.js";

export const MOVE_LIMITS = {
  inspectMs: SCRIPT_LIMITS.inspectMs,
  applyMs: 120_000,
  transferMs: SCRIPT_LIMITS.transferMs,
  bundleBytes: 4 * 1024 * 1024 * 1024,
  folder: 4096,
  reason: SCRIPT_LIMITS.reason,
};

const SHA = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const MOVE_ID = /^[0-9a-f]{16}$/;

const V = (expression) => `\${${expression}}`;

// ------------------------------------------------------------------ scripts

// $1 folder, $2 move id. Snapshots the working tree into a commit at
// refs/pzzacode/move/$2 and reports what the target needs.
export const SOURCE_SCRIPT = `${CHECKPOINT_PRELUDE}lock || exit $?
here=$(cd -P -- "$1" 2>/dev/null && pwd -P) || exit 3
case $here in "$real"|"$real"/*) ;; *) exit 3 ;; esac
rel=${V('here#"$real"')}
rel=${V("rel#/")}
src_head=$(git rev-parse -q --verify HEAD 2>/dev/null) || exit 31
src_branch=$(git symbolic-ref -q HEAD 2>/dev/null | sed 's|^refs/heads/||')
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

// Prints the target's home folder and its panes' commands and folders (from
// `probe`, the same listing Project Sync reads) for the busy check before
// anything is written.
export function targetProbeScript(probe) {
  return `printf '\\036home\\n%s\\n' "$HOME"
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
# Only the bundle is private: the checkout gets the modes a clone gives it.
( umask 077; cat > "$bundle" ) || exit 46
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

// $1 target top-level folder. Removes a checkout this move cloned when the
// move then failed, but only while it is still empty: nothing but .git in
// the folder and nothing in its index, so no file of anyone's is ever lost.
export const EMPTY_CLONE_CLEANUP_SCRIPT = `case $1 in "$HOME"/*) ;; *) exit 0 ;; esac
[ -d "$1/.git" ] && [ ! -L "$1" ] || exit 0
[ -z "$(ls -A "$1" | grep -vx '.git')" ] || exit 0
[ -z "$(git -C "$1" ls-files 2>/dev/null | head -n 1)" ] || exit 0
rm -rf -- "$1"
exit 0`;

// ------------------------------------------------------------------ checks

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
 * The checked request: `from` and `to` devices ("" for this one) and the
 * session's `folder` on the source.
 */
export function validateMoveRequest(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new SessionMoveError("Invalid move request.", 400);
  const known = new Set(["from", "to", "folder"]);
  for (const key of Object.keys(body)) if (!known.has(key)) throw new SessionMoveError(`Unknown field ${key}.`, 400);
  const from = host(body.from, "source");
  const to = host(body.to, "target");
  if (from === to) throw new SessionMoveError("Choose another device to move the session to.", 400);
  const folder = absolute(body.folder, "session folder");
  return { from, to, folder };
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

const moveError = (table, code, fallback) => new SessionMoveError(table[code] ?? fallback, code === 30 ? 409 : 502);

/**
 * Carries the work of a session in `folder` on `from` over to `to` and
 * returns where it landed: { folder, top, branch, head, changes, skipped,
 * cloned, backup, replaced }. `prepare({ sourceHome, targetHome, targetTop,
 * targetFolder })`, when given, runs once the target is known and checked
 * and before its checkout is touched; whatever it throws stops the move.
 * The session itself is left running; the caller starts the agent on the
 * target and only then stops the source.
 */
export async function moveSessionWork(body, { exec, spawnImpl, id = randomBytes(8).toString("hex"), probe = paneProbe, prepare } = {}) {
  const request = validateMoveRequest(body);
  if (!MOVE_ID.test(id)) throw new SessionMoveError("Invalid move id.", 500);
  const { from, to, folder } = request;

  // 1. Snapshot on the source.
  const inspected = await runScript(from, SOURCE_SCRIPT, [folder, id], { exec });
  if (inspected.code !== 0) throw moveError(SOURCE_ERRORS, inspected.code, "Could not read this session's work.");
  const src = sections(inspected.stdout);
  const sourceHome = src.get("home") ?? "";
  const top = src.get("top") ?? "";
  const rel = src.get("rel") ?? "";
  const head = src.get("head") ?? "";
  const work = src.get("work") ?? "";
  const branch = src.get("branch") ?? "";
  const origin = src.get("origin") ?? "";
  if (!SHA.test(head) || !SHA.test(work) || !top.startsWith("/") || CONTROL.test(branch) || CONTROL.test(origin)) throw new SessionMoveError("This device returned an unexpected answer.", 502);
  const cleanupSource = () => runScript(from, SOURCE_CLEANUP_SCRIPT, [top, id], { exec }).catch(() => undefined);

  try {
    // 2. Where it goes on the target: the same place relative to the home folder.
    if (!sourceHome || (top !== sourceHome && !top.startsWith(`${sourceHome}/`))) throw new SessionMoveError("Only folders inside the home folder can be moved to another device.");
    if (top === sourceHome) throw new SessionMoveError("The home folder itself is a Git repository; move a project folder instead.");
    const probed = await runScript(to, targetProbeScript(probe(to)), [], { exec });
    const target = sections(probed.stdout);
    const targetHome = target.get("home") ?? "";
    if (!targetHome.startsWith("/") || CONTROL.test(targetHome)) throw new SessionMoveError("Could not read the home folder on the target device.", 502);
    const targetTop = targetHome + top.slice(sourceHome.length);
    const targetFolder = rel ? `${targetTop}/${rel}` : targetTop;
    const busy = busyProgram(target.get("panes") ?? "", targetTop);
    if (busy) throw new SessionMoveError(`A terminal session on the target device is running ${busy} in ${targetTop}. Stop it, then move again.`);

    // 3. The caller's own additions first (the conversation): they only add
    // files on the target, so a failure there leaves its checkout untouched.
    if (prepare) await prepare({ sourceHome, targetHome, targetTop, targetFolder });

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
    };
  } finally {
    await cleanupSource();
  }
}
