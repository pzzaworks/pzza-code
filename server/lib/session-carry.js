// Carrying one agent conversation, in the agent's own format, from an account
// folder on one device into an account folder on another device or on the
// same one, so the agent reopens it there by its id: the same conversation
// under another account, on another device, or both.
//
// - Claude Code (CLAUDE_CONFIG_DIR, default ~/.claude): the transcript at
//   projects/<folder slug>/<id>.jsonl, the folder of the same name (subagent
//   transcripts and tool output), file-history/<id> and todos/<id>-*.json.
//   The transcript lands under the target folder's slug; `claude --resume`
//   finds a conversation by id from any folder too.
// - Codex (CODEX_HOME, default ~/.codex): the rollout at
//   sessions/YYYY/MM/DD/rollout-<time>-<id>.jsonl, kept at the same place,
//   and its thread name lines from session_index.jsonl. `codex resume <id>`
//   reads rollouts from that tree.
//
// Every byte is streamed from the source device through this agent into the
// target device as a tar, unpacked into a private temporary folder there,
// checked (regular files and folders only) and only then moved into place.
// This only adds files: nothing in the source account changes.
import { validAgentAccount } from "./session-agents.js";
import { ACCOUNT_FOLDERS } from "./handoff-agents.js";
import { CONTROL, SessionMoveError, UUID, pipeScripts, runScript, sections, senderFailed } from "./session-scripts.js";

export const CARRY_LIMITS = { transcriptBytes: 1024 * 1024 * 1024 };

const V = (expression) => `\${${expression}}`;

// Claude's folder name for a working directory (see claudeProjectSlug in
// agent-usage/claude.js). Claude also finds a conversation by id from any
// folder, so an approximate name still resumes.
export const claudeProjectSlug = (cwd) => cwd.replace(/[^a-zA-Z0-9]/g, "-");

// Agents whose conversations can be carried, with their account folder name
// (the catalog's `account.folder` rule: `<folder>` or `<folder>-<suffix>`)
// and where a conversation file sits inside it.
export const CARRY_AGENTS = {
  claude: {
    folder: ACCOUNT_FOLDERS.claude,
    // Claude names the folder after the working directory with every other
    // character turned into "-", so only those characters can appear.
    transcript: (id) => new RegExp(`^projects/[A-Za-z0-9._-]{1,255}/${id}\\.jsonl$`),
  },
  codex: {
    folder: ACCOUNT_FOLDERS.codex,
    transcript: (id) => new RegExp(`^sessions/[0-9]{4}/[0-9]{2}/[0-9]{2}/rollout-[A-Za-z0-9._:-]{1,80}-${id}\\.jsonl$`),
  },
};

/** Whether an agent's conversations can be carried between accounts and devices. */
export const canCarry = (agent) => Object.prototype.hasOwnProperty.call(CARRY_AGENTS, agent);

/** Whether `value` is an account folder of a carried agent: absolute, plain characters, named `.claude[-x]` or `.codex[-x]`. */
export function validCarryAccount(agent, value) {
  return canCarry(agent) && validAgentAccount({ account: { folder: CARRY_AGENTS[agent].folder } }, value);
}

// ------------------------------------------------------------------ scripts

// $1 agent, $2 account folder or "" (the default one), $3 conversation id.
// Prints the home folder, the account folder and the conversation file's path
// inside it. Exit 64: not found.
export const LOCATE_SCRIPT = `export LC_ALL=C
emit() { printf '\\036%s\\n%s\\n' "$1" "$2"; }
emit home "$HOME"
cfg=$2
case $1 in
  claude) [ -n "$cfg" ] || cfg="$HOME/.claude" ;;
  codex) [ -n "$cfg" ] || cfg="$HOME/.codex" ;;
  *) exit 2 ;;
esac
emit config "$cfg"
[ -d "$cfg" ] && [ ! -L "$cfg" ] || exit 64
found=""
if [ "$1" = claude ]; then
  for f in "$cfg"/projects/*/"$3".jsonl; do
    if [ -f "$f" ] && [ ! -L "$f" ]; then found=$f; break; fi
  done
else
  found=$(find "$cfg/sessions" -type f -name "rollout-*-$3.jsonl" 2>/dev/null | head -n 1)
  if [ -n "$found" ] && { [ ! -f "$found" ] || [ -L "$found" ]; }; then found=""; fi
fi
[ -n "$found" ] || exit 64
emit transcript "${V('found#"$cfg"/')}"
exit 0`;

// $1 Claude config folder, $2 transcript path inside it, $3 conversation id.
// Writes a tar of the conversation, its subagent transcripts and tool output
// (the folder named after it), its file history and its todo lists.
export const CLAUDE_PACK_SCRIPT = `export LC_ALL=C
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
// working directory, $5 1 when the config folder must already exist (an
// account the user picked; the default one is created). Reads the tar on
// stdin into a private temporary folder, refuses anything but regular files
// and folders, then moves the known pieces into place.
export const CLAUDE_UNPACK_SCRIPT = `export LC_ALL=C
umask 077
case $1 in "$HOME"/*) ;; *) exit 40 ;; esac
if [ "$5" = 1 ]; then [ -d "$1" ] && [ ! -L "$1" ] || exit 65; fi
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

// $1 Codex home, $2 rollout path inside it, $3 conversation id. Writes a tar
// of the rollout and the thread name lines session_index.jsonl holds for it
// (as pzza-index.jsonl).
export const CODEX_PACK_SCRIPT = `export LC_ALL=C
cd -P -- "$1" 2>/dev/null || exit 60
[ -f "$2" ] && [ ! -L "$2" ] || exit 64
tmp=$(mktemp -d "${V("TMPDIR:-/tmp")}/pzza-carry.XXXXXX") || exit 60
trap 'rm -rf -- "$tmp"' EXIT
if [ -f session_index.jsonl ] && [ ! -L session_index.jsonl ]; then
  grep -F "\\"$3\\"" session_index.jsonl 2>/dev/null | grep '^{' | tail -n 20 > "$tmp/pzza-index.jsonl"
fi
: >> "$tmp/pzza-index.jsonl"
tar -cf - "$2" -C "$tmp" pzza-index.jsonl`;

// $1 Codex home on the target, $2 the rollout's path inside it, $3
// conversation id, $4 1 when the folder must already exist. Same checks as
// the Claude unpack; the rollout keeps its place, the thread name lines are
// appended to the target's session_index.jsonl.
export const CODEX_UNPACK_SCRIPT = `export LC_ALL=C
umask 077
case $1 in "$HOME"/*) ;; *) exit 40 ;; esac
if [ "$4" = 1 ]; then [ -d "$1" ] && [ ! -L "$1" ] || exit 65; fi
mkdir -p -- "$1" 2>/dev/null || exit 61
tmp=$(mktemp -d "$1/.pzza-move.XXXXXX") || exit 61
trap 'rm -rf -- "$tmp"' EXIT
trap 'exit 129' HUP INT TERM PIPE
tar -xf - -C "$tmp" 2>/dev/null || exit 62
[ -z "$(find "$tmp" ! -type f ! -type d -print 2>/dev/null | head -n 1)" ] || exit 63
[ -f "$tmp/$2" ] || exit 64
mkdir -p -- "$1/$(dirname -- "$2")" || exit 61
mv -f -- "$tmp/$2" "$1/$2" || exit 61
if [ -s "$tmp/pzza-index.jsonl" ]; then grep '^{' "$tmp/pzza-index.jsonl" >> "$1/session_index.jsonl" || exit 61; fi
exit 0`;

const CARRY_ERRORS = {
  40: "The account folder on the target device is outside its home folder.",
  60: "The account folder could not be read on the source device.",
  61: "Could not write the conversation on the target device.",
  62: "The conversation could not be unpacked on the target device.",
  63: "The conversation contained links or special files and was not copied.",
  64: "The conversation file was not found.",
  65: "That account folder is not on the target device.",
};

const carryError = (code, fallback) => new SessionMoveError(CARRY_ERRORS[code] ?? fallback, 502);

// ------------------------------------------------------------------ steps

/**
 * Where a conversation is on a device: { home, config, transcript } with
 * `transcript` the file's path inside the account folder `config`.
 * `account` is the account folder (null: the agent's default one).
 */
export async function locateConversation(host, agent, conversation, account, { exec } = {}) {
  if (!canCarry(agent) || typeof conversation !== "string" || !UUID.test(conversation)) throw new SessionMoveError("Invalid conversation.", 400);
  if (account !== null && !validCarryAccount(agent, account)) throw new SessionMoveError("Invalid account folder.", 400);
  const located = await runScript(host, LOCATE_SCRIPT, [agent, account ?? "", conversation], { exec });
  const found = sections(located.stdout);
  const home = found.get("home") ?? "";
  const config = found.get("config") ?? "";
  const transcript = found.get("transcript") ?? "";
  if (located.code === 64) throw new SessionMoveError("The conversation was not found on this device, so it cannot continue elsewhere.");
  if (located.code !== 0 || !home.startsWith("/") || !config.startsWith("/") || CONTROL.test(home) || CONTROL.test(config)) {
    throw new SessionMoveError("This device returned an unexpected answer.", 502);
  }
  if (!CARRY_AGENTS[agent].transcript(conversation).test(transcript)) throw new SessionMoveError("The conversation file has an unexpected name.", 502);
  return { home, config, transcript };
}

/**
 * Copies a located conversation into `targetConfig` on `to` (an account
 * folder that must exist there when `mustExist`; otherwise it is the agent's
 * default one and is created). `targetFolder` is where the session works on
 * the target, which names Claude's project folder.
 */
export async function carryConversation({ from, to, agent, conversation, located, targetConfig, targetFolder, mustExist }, { spawnImpl } = {}) {
  const pack = agent === "claude" ? CLAUDE_PACK_SCRIPT : CODEX_PACK_SCRIPT;
  const unpack = agent === "claude"
    ? { script: CLAUDE_UNPACK_SCRIPT, args: [targetConfig, located.transcript, conversation, claudeProjectSlug(targetFolder), mustExist ? "1" : "0"] }
    : { script: CODEX_UNPACK_SCRIPT, args: [targetConfig, located.transcript, conversation, mustExist ? "1" : "0"] };
  const piped = await pipeScripts(
    { host: from, script: pack, args: [located.config, located.transcript, conversation] },
    { host: to, ...unpack },
    { limit: CARRY_LIMITS.transcriptBytes, spawnImpl },
  );
  if (piped.failure === "too-large") throw new SessionMoveError("The conversation is too large to transfer.", 413);
  if (piped.failure) throw new SessionMoveError(piped.failure === "timeout" ? "Transferring the conversation timed out." : "Could not transfer the conversation.", 503);
  if (senderFailed(piped)) throw carryError(piped.sourceCode === 60 || piped.sourceCode === 64 ? piped.sourceCode : -1, "Could not read the conversation on the source device.");
  if (piped.targetCode !== 0) throw carryError(piped.targetCode, "Could not write the conversation on the target device.");
}
