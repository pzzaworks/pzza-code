// What a bot needs around it on the device it moves to: the folder it works
// in and the conversation it is in (its agent's plugins, skills and MCP
// servers are in extensions-carry.js). Every byte goes through this device.
// Nothing is removed from the device it leaves, and a folder that is on the
// new one already stays as it is there.
import { portablePaths, readBotFiles } from "./bot-files.js";
import { canCarry, carryConversation, locateConversation, CARRY_AGENTS } from "./session-carry.js";
import { CONVERSATION_ID, FOLDER_AGENT_IDS, READABLE_AGENT_IDS } from "./handoff-agents.js";
import { carryBrief } from "./session-handoff.js";
import { moveSessionWork } from "./session-move.js";
import { CONTROL, SCRIPT_LIMITS, SessionMoveError, UUID, pipeScripts, runScript, sections, senderFailed } from "./session-scripts.js";

const FOLDER_BYTES = 4 * 1024 * 1024 * 1024;

/** A folder as every device has it, under its own home folder. */
export const underHome = (folder) => portablePaths(folder).replace(/^(\/Users\/[^/]+|\/home\/[^/]+|\/root)(?=\/|$)/, "~");

// $1 a folder, "~/…" or absolute. Says where it is, and the Git checkout
// with a commit it is in; `env` when environment files lie in it.
const LOOK = `export LC_ALL=C
emit() { printf '\\036%s\\n%s\\n' "$1" "$2"; }
home=$(cd -P -- "$HOME" && pwd -P) || exit 2
emit home "$home"
case $1 in "~") at=$home ;; "~/"*) at="$home/${"${1#??}"}" ;; *) at=$1 ;; esac
if [ -e "$at" ] || [ -L "$at" ]; then emit there 1; fi
cd -P -- "$at" 2>/dev/null || exit 0
emit here "$(pwd -P)"
for file in .env .env.*; do case $file in *.example|*.sample|*.template) ;; *) [ -f "$file" ] && { emit env 1; break; } ;; esac; done
git rev-parse -q --verify HEAD >/dev/null 2>&1 && emit top "$(git rev-parse --show-toplevel 2>/dev/null)"
exit 0`;

// $1 a folder. What is rebuilt on each device and environment files stay.
const PACK = `export LC_ALL=C COPYFILE_DISABLE=1
cd -P -- "$1" 2>/dev/null || exit 60
exec tar -cf - --exclude .git --exclude node_modules --exclude .venv --exclude .DS_Store --exclude .env --exclude '.env.*' .`;
// $1 where the folder goes. Unpacks next to it and says where.
const UNPACK = `export LC_ALL=C
case $1 in "$HOME"/*) ;; *) exit 40 ;; esac
parent=$(dirname -- "$1")
mkdir -p -- "$parent" 2>/dev/null || exit 41
tmp=$(mktemp -d "$parent/.pzza-move.XXXXXX") || exit 41
printf '%s\\n' "$tmp"
tar -xf - -C "$tmp" 2>/dev/null || exit 62
chmod 755 "$tmp"`;
// $1 what was unpacked, $2 where it goes, or "" to clear it away.
const PLACE = `case $1 in "$HOME"/*/.pzza-move.??????|"$HOME"/.pzza-move.??????) ;; *) exit 2 ;; esac
if [ -n "$2" ] && [ ! -e "$2" ] && [ ! -L "$2" ]; then mv -- "$1" "$2"; exit $?; fi
rm -rf -- "$1"
[ -z "$2" ] || exit 43`;

async function look(host, folder, options) {
  const { code, stdout } = await runScript(host, LOOK, [folder], options);
  const found = sections(stdout);
  const home = found.get("home") ?? "";
  if (code !== 0 || !home.startsWith("/") || CONTROL.test(home)) throw new SessionMoveError("This device returned an unexpected answer.", 502);
  return { home, there: found.has("there"), here: found.get("here") ?? null, top: found.get("top") || null, env: found.has("env") };
}

/**
 * Brings the folder a bot works in to its new device, where that has none: a
 * Git checkout with its branch, commits and changes, any other folder as it
 * is. Returns { env }, whether environment files stayed behind, or null when
 * there was nothing to bring.
 */
export async function carryFolder({ from, to }, { exec, spawnImpl, probe, id } = {}) {
  const folder = underHome(to.cwd);
  if (folder !== underHome(from.cwd)) return null;
  // The home folder itself, settings, and what is outside of it are each device's own.
  try { readBotFiles([folder]); } catch { return null; }
  const [source, target] = await Promise.all([look(from.host, from.cwd, { exec }), look(to.host, folder, { exec })]);
  if (target.there || !source.here) return null;
  const inside = (place) => place.startsWith(`${source.home}/`);
  if (!inside(source.here)) return null;
  if (source.top && inside(source.top)) {
    const top = `~${source.top.slice(source.home.length)}`;
    if (source.top !== source.here && (await look(to.host, top, { exec })).there) throw new SessionMoveError(`${top} is there already, but without ${folder}. Bring it up to date there, or choose another folder.`);
    await moveSessionWork({ from: from.host, to: to.host, folder: source.here }, { exec, spawnImpl, ...(probe ? { probe } : {}), ...(id ? { id } : {}) });
    return { env: source.env };
  }
  const place = target.home + source.here.slice(source.home.length);
  const sent = await pipeScripts({ host: from.host, script: PACK, args: [source.here] }, { host: to.host, script: UNPACK, args: [place] }, { limit: FOLDER_BYTES, spawnImpl });
  const unpacked = sent.stdout.toString("utf8").trim();
  const whole = !sent.failure && !senderFailed(sent) && sent.targetCode === 0;
  const placed = unpacked ? await runScript(to.host, PLACE, [unpacked, whole ? place : ""], { exec, timeout: SCRIPT_LIMITS.transferMs }) : { code: 1 };
  if (!whole || placed.code !== 0) throw new SessionMoveError(sent.failure === "too-large" ? `${folder} is too large to copy. Put it on the other device yourself, then try again.` : `${folder} could not be copied.`, 502);
  return { env: source.env };
}

/**
 * Brings what a bot remembers: { conversation } when its agent goes on with
 * the very same one there, { handed }, the path of a file with what was said
 * and done, for an agent that cannot, or null when nothing was there to bring.
 */
export async function carryMemory({ from, to }, { exec, spawnImpl, conversations } = {}) {
  const { conversation, session } = from;
  const [source, target] = await Promise.all([look(from.host, from.cwd, { exec }), look(to.host, to.cwd, { exec })]);
  const agent = from.agent.id;
  if (conversation && agent === to.agent.id && canCarry(agent) && UUID.test(conversation) && target.here) {
    try {
      const located = await locateConversation(from.host, agent, conversation, from.agent.account ?? null, { exec });
      await carryConversation({ from: from.host, to: to.host, agent, conversation, located, targetConfig: to.agent.account ?? `${target.home}/${CARRY_AGENTS[agent].folder}`, targetFolder: target.here, mustExist: !!to.agent.account }, { spawnImpl });
      return { conversation };
    } catch (error) { if (error.status === 503) throw error; /* a written account of it is better than none */ }
  }
  const readable = conversation && READABLE_AGENT_IDS.includes(agent) && CONVERSATION_ID.test(conversation) && (!canCarry(agent) || UUID.test(conversation));
  if (!source.here || !(readable || session || FOLDER_AGENT_IDS.includes(agent))) return null;
  const handed = await carryBrief({
    from: from.host, to: to.host, folder: source.here, session,
    source: { agent, ...(readable ? { conversation, ...(from.agent.account ? { account: from.agent.account } : {}) } : {}) }, target: { agent: to.agent.id },
  }, { exec, spawnImpl, ...(conversations ? { conversations } : {}) });
  return handed ? { handed } : null;
}
