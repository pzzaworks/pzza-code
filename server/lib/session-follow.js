// A renamed tmux session keeps the names it had before in a user option, so a
// tile that still knows it by an old name (in another app window, on another
// Mac, or one that was closed during the rename) follows it on its next
// attach instead of creating an empty session under the old name. Pure: the
// app's attach commands (src/connection.ts) build on it too.

export const PREVIOUS_NAMES_OPTION = "@pzza-previous-names";
// Session names never contain control characters, so this separates them.
export const PREVIOUS_NAMES_SEPARATOR = "\x1e";
// Before a name that another session has been given since. Attaches never
// follow such a name; only tiles that missed both renames are told by it.
const TAKEN = "\x1f";
// The most recent names kept per session.
export const PREVIOUS_NAMES_KEPT = 16;
// Printed by an attach that followed a rename. Only a hint to look the new
// name up on the device: terminal output can print it too, so it is never
// trusted on its own.
export const RENAMED_OSC = 7337;

const quote = (value) => `'${String(value).replace(/'/g, `'\\''`)}'`;

/**
 * Shell that sets $pzza_follow to the id of the session that was renamed away
 * from `name`, when no session has that name now; empty otherwise. When it
 * finds one it prints the RENAMED_OSC hint. `tmux` is the tmux invocation.
 */
export function followRenamedScript(tmux, name) {
  if (typeof name !== "string" || !name || /[\x00-\x1f\x7f]/.test(name)) throw new Error("invalid session");
  const lookup = `{ n = split($2, names, "\\036"); for (i = 1; i <= n; i++) if (names[i] == ENVIRON["PZZA_PREVIOUS"]) { print $1; exit } }`;
  return `pzza_follow=; if ! ${tmux} has-session -t ${quote("=" + name)} 2>/dev/null; then ` +
    `pzza_follow=$(${tmux} -u list-sessions -F '#{session_id}\t#{${PREVIOUS_NAMES_OPTION}}' 2>/dev/null | ` +
    `PZZA_PREVIOUS=${quote(name)} awk -F '\t' ${quote(lookup)}); fi; ` +
    `[ -z "$pzza_follow" ] || printf '\\033]${RENAMED_OSC};renamed\\007'; `;
}

/**
 * Shell run right after `tmux rename-session` (session id in $session_id):
 * records `oldName` as one of the session's previous names. In every other
 * session's list `oldName` goes and `newName` is marked as taken, so each name
 * leads to at most one session: the one last renamed away from it.
 */
export function rememberPreviousNameScript(tmux, oldName, newName) {
  const keep = `$0 == "" || $0 == ENVIRON["PZZA_OLD"] || $0 == "\\037" ENVIRON["PZZA_NEW"] { next } $0 == ENVIRON["PZZA_NEW"] { if (ENVIRON["PZZA_OWN"] != "") next; $0 = "\\037" $0 } { print }`;
  return `${tmux} -u list-sessions -F '#{session_id}\t#{${PREVIOUS_NAMES_OPTION}}' 2>/dev/null | while IFS="$(printf '\\t')" read -r id names; do
  own=; [ "$id" != "$session_id" ] || own=1
  [ -n "$names" ] || [ -n "$own" ] || continue
  kept=$(printf '%s\\n' "$names" | tr '\\036' '\\n' | PZZA_OLD=${quote(oldName)} PZZA_NEW=${quote(newName)} PZZA_OWN=$own awk ${quote(keep)} | tail -n ${PREVIOUS_NAMES_KEPT - 1})
  [ -z "$own" ] || kept=$(printf '%s\\n%s' "$kept" ${quote(oldName)} | sed '/^$/d')
  joined=$(printf '%s' "$kept" | tr '\\n' '\\036')
  if [ -n "$joined" ]; then ${tmux} set-option -t "$id" ${PREVIOUS_NAMES_OPTION} "$joined"; else ${tmux} set-option -u -t "$id" ${PREVIOUS_NAMES_OPTION} 2>/dev/null; fi
done`;
}

/** Parses `list-sessions -F '#{session_name}\t#{@pzza-previous-names}'`. */
export function parsePreviousNames(output) {
  const sessions = [];
  for (const line of String(output || "").split("\n")) {
    if (!line) continue;
    // A previous name never holds a tab; a session made outside the app might.
    const tab = line.lastIndexOf("\t");
    if (tab <= 0) continue;
    const names = line.slice(tab + 1).split(PREVIOUS_NAMES_SEPARATOR).filter(Boolean);
    const taken = names.filter((name) => name.startsWith(TAKEN)).map((name) => name.slice(TAKEN.length));
    sessions.push({ name: line.slice(0, tab), previous: names.filter((name) => !name.startsWith(TAKEN)), ...(taken.length ? { taken } : {}) });
  }
  return sessions;
}

/**
 * The tiles that know a session by an old name, as [old name, name now], in an
 * order in which every name is free before the next tile takes it. `names` are
 * the names the tiles know. A name a session still has stays, unless it came
 * from another tile's session (B became C, then A became B): the tile called B
 * then belongs to C.
 */
export function followedNames(sessions, names) {
  const known = new Set(names);
  const current = (name, asked = new Set()) => {
    const holder = sessions.find((session) => session.name === name) ?? sessions.find((session) => session.previous.includes(name));
    if (!holder) return null;
    const left = sessions.find((session) => session !== holder && session.taken?.includes(name));
    if (!left) return holder.name;
    const seen = new Set(asked).add(name);
    const at = holder.previous.indexOf(name);
    const older = [...(at < 0 ? holder.previous : holder.previous.slice(0, at)), ...(holder.taken ?? [])];
    return older.some((from) => known.has(from) && !seen.has(from) && current(from, seen) === holder.name) ? left.name : holder.name;
  };
  const moves = new Map([...known].flatMap((name) => {
    const now = current(name);
    return now && now !== name ? [[name, now]] : [];
  }));
  const ordered = [];
  for (let free = true; free;) {
    free = false;
    for (const [from, to] of moves) {
      if (moves.has(to)) continue;
      ordered.push([from, to]);
      moves.delete(from);
      free = true;
    }
  }
  return ordered;
}
