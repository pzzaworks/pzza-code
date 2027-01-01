// What a coding agent last said in its terminal, read from the pane's text,
// so a notice about a finished turn can say it instead of a stock sentence.
// Agents draw their input box and hints at the bottom; everything from the
// first line of that area down is left out. Claude Code marks each of its
// messages with "⏺" (tool calls too, as `⏺ Bash(…)`); for other agents it is
// the plain text above the input area, without the notes they put under it.

const MAX_LENGTH = 220;
// A rule or box edge an input area is drawn with.
const RULE = /^\s*[─━═╭╮╰╯┌┐└┘│┃\s]+$/;
// A row of a table or box the agent drew inside its message.
const TABLE = /^\s*[┌├└│╭╰┃╔╠╚║]/;
// Claude Code: a message line, a tool call, a tool result.
const MESSAGE = /^⏺\s+(.*)$/;
const TOOL_CALL = /^⏺\s+[\w.-]+\(/;
// Notes Claude Code prints on its own while idle (compaction, recaps): not a turn's message.
const HOUSEKEEPING = /^(Compacted\b|Conversation compacted\b|※ recap\b)/i;
// It asks how the session goes under a finished turn, marked like a message: what it said stands above.
const SURVEY = /^⏺\s+How is \w+ doing this session\?/i;
const isMessage = (line) => MESSAGE.test(line) && !TOOL_CALL.test(line) && !SURVEY.test(line);
/** A marked line that says in words what a tool does: its result hangs right under it. */
function hasResult(text, at) {
  let next = at + 1;
  while (next < text.length && text[next].trim() && !text[next].trimStart().startsWith("⎿") && !MESSAGE.test(text[next])) next++;
  return !!text[next]?.trimStart().startsWith("⎿");
}
const isSaid = (line, at, text) => isMessage(line) && !hasResult(text, at);
const isCall = (line, at, text) => TOOL_CALL.test(line) || (isMessage(line) && hasResult(text, at));

function clean(line) {
  return line.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "").replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "").replace(/\s+$/, "");
}

/** The pane's lines above the agent's input area (and its hints below it). */
function aboveInput(lines) {
  const text = lines.map(clean);
  let end = text.length;
  while (end > 0 && !text[end - 1].trim()) end--;
  // The input area is the last rule-framed block within the bottom rows.
  const floor = Math.max(0, end - 14);
  for (let at = end - 1; at >= floor; at--) {
    if (RULE.test(text[at]) && text[at].trim()) {
      // Walk up to the rule that opens it.
      let top = at - 1;
      while (top >= floor && !(RULE.test(text[top]) && text[top].trim())) top--;
      return text.slice(0, top >= floor ? top : at);
    }
  }
  return text.slice(0, end);
}

function shorten(text, max) {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}…` : flat;
}

/**
 * The lines of the last message, as the pane shows them without the mark or the
 * margin it stands in; null when there is none. A line of it is indented by at
 * most `deepest`: status text on the far right is not part of it.
 */
function lastMessage(lines, agent, deepest) {
  const text = aboveInput(lines);
  // Claude Code: the last "⏺" message that is not a tool call, with the
  // lines that continue it (indented, not a tool result).
  for (let at = text.length - 1; at >= 0; at--) {
    if (!isSaid(text[at], at, text)) continue;
    const parts = [text[at].match(MESSAGE)[1]];
    for (let next = at + 1; next < text.length; next++) {
      const line = text[next];
      if (!line.trim()) { parts.push(""); continue; }
      // Continuation is indented a little; far-right status text and tool results are not.
      const indent = line.length - line.trimStart().length;
      if (indent < 1 || indent > deepest || line.trimStart().startsWith("⎿")) break;
      parts.push(line.slice(Math.min(indent, 2)));
    }
    return HOUSEKEEPING.test(parts[0]) ? null : parts;
  }
  if (agent === "claude") return null;
  // Any other agent: the last paragraph of text above its input area.
  const last = paragraphs(text).at(-1);
  return last ? last.map((line, at) => (at ? line : line.replace(MARK, "")).trim()).filter(line => !line.startsWith("⎿")) : [];
}

// What agents write under a finished turn: how long it took, its tokens and
// price, the keys to press. Parts stand apart by a dot.
const TURN_NOTE = /^\W*(?:worked|thought|cooked|brewed|baked|crunched|churned|cogitated)\s+for\b.*\d|[·•|].*(?:\d\s?m?s\b|\btok(?:ens?)?\b|\$\d)|\b(?:ctrl|esc|enter|tab|shift)\b\s*(?:[+-]|to\b)/i;
// A step of its work: a marked line that says what it ran or read, or the tree of its output.
const STEP = /^\s*[^\w\s"'(*#>|-]\s*(?:ran|running|read|reading|edit(?:ed)?|explored|search(?:ed)?|called|wrote|write|updated?|list(?:ed)?|created?|deleted?|executed?|fetch(?:ed)?|opened|bash|shell|grep|glob)\b|^\s*\$ /i;
const TREE = /^\s*(?:[│┃]\s*)?[⎿├└]\s*[^\s─━]/;
const MARK = /^(\s*)[•●⏺✦✧◆◇▪■→]\s+/;
const EDGE = /^\s*[│┃▌▐▎]\s?/;

/** The text of a pane above the input area in paragraphs, without the notes under the last one. */
function paragraphs(text) {
  const found = [[]];
  for (const line of text) {
    if (!line.trim() || (RULE.test(line) && !TABLE.test(line)) || /^[\s│┃]+$/.test(line)) { if (found.at(-1).length) found.push([]); } else found.at(-1).push(line);
  }
  if (!found.at(-1).length) found.pop();
  while (found.length > 1 && found.at(-1).every(line => line.length < 160 && TURN_NOTE.test(line))) found.pop();
  return found;
}

const squeezed = (text) => text.replace(/[\s│┃▌▐▎]+/g, "");

/** The line under the message the user sent, which the pane broke for its width; 0 when it is not there any more. */
function afterMessage(text, sent) {
  const wanted = squeezed(sent).slice(-60);
  if (wanted.length < 2) return 0;
  let all = "";
  const ends = text.map(line => (all += squeezed(line)).length);
  const at = all.lastIndexOf(wanted);
  return at < 0 ? 0 : ends.findIndex(end => end >= at + wanted.length) + 1;
}

/** All an agent that does not mark its messages said since `sent`, after the last step of its work. */
function saidSince(lines, sent) {
  const text = aboveInput(lines);
  const found = paragraphs(text.slice(sent ? afterMessage(text, sent) : 0));
  const step = found.findLastIndex((lines, at) => lines.some(line => TREE.test(line)) || (at < found.length - 1 && STEP.test(lines[0])));
  const said = found.slice(step + 1);
  if (!said.length) return null;
  const boxed = said.flat().every(line => EDGE.test(line)) && !said.flat().some(line => /[┌└├╭╰]/.test(line));
  const rows = said.flatMap((lines, at) => [...(at ? [""] : []), ...lines]).map(line => (boxed ? line.replace(EDGE, "") : line));
  rows[0] = rows[0].replace(MARK, (mark) => " ".repeat(mark.length));
  const margin = Math.min(...rows.filter(line => line.trim()).map(line => line.length - line.trimStart().length));
  return rows.map(line => line.slice(margin));
}

/** The line the last marked message starts at, or -1. */
export const lastMessageStart = (lines) => lines.findLastIndex(isSaid);

/**
 * The last thing the agent said, shortened to one line, or null when there
 * is no message of its own (only tool output, housekeeping or nothing).
 * `agent` is the catalog id: Claude Code's own messages are marked, so for
 * it nothing else (hints, status lines) is ever taken.
 */
export function agentLastWords(lines, agent, max = MAX_LENGTH) {
  const message = lastMessage(lines, agent, 6);
  return message ? shorten(message.filter(line => !TABLE.test(line)).join(" "), max) || null : null;
}

// A line that starts something of its own: a list item or a heading.
const STARTS = /^\s*(?:[-*•◦]|\d+[.)]|#+)\s/;

/**
 * All of the last message, to be read outside the terminal: lines the pane
 * broke for its width are one again, lists and code keep theirs, and a table
 * is a block of its own because it needs a fixed-width font. `sent` is what
 * the user asked: agents that do not mark their messages answer below it.
 */
export function agentReply(lines, agent, sent = "") {
  const message = agent === "claude" || lines.some(isMessage) ? lastMessage(lines, agent, 24) : saidSince(lines, sent);
  if (!message) return [];
  const width = Math.max(40, ...message.map(line => line.length));
  const blocks = [];
  let before = "";
  for (const line of message) {
    const fixed = TABLE.test(line);
    const block = blocks.at(-1);
    // Broken by the pane: the next word had no room left on the line before.
    const wrapped = !fixed && before.trim() && line.trim() && !STARTS.test(line) && before.length + 1 + line.trim().split(/\s/, 1)[0].length > width;
    if (!block || block.fixed !== fixed) blocks.push({ fixed, text: line });
    else block.text += wrapped ? ` ${line.trim()}` : `\n${line}`;
    before = line;
  }
  return blocks.map(block => ({ ...block, text: block.text.replace(/\n{3,}/g, "\n\n").replace(/^\n+|\s+$/g, "") })).filter(block => block.text);
}

// The user's own message in Claude Code's pane, and a tool call with what it is given.
const ASKED = /^[❯>]\s+\S/;
const CALL = /^⏺\s+([\w.-]+)\((.*?)\)?$/;
const CALL_WORDS = { Bash: "Running", Read: "Reading", Write: "Writing", Edit: "Editing", MultiEdit: "Editing", Update: "Editing", NotebookEdit: "Editing", Grep: "Searching", Glob: "Searching", Search: "Searching", WebSearch: "Searching the web for", WebFetch: "Reading", Fetch: "Reading", Task: "Handing on", Agent: "Handing on" };

/** The step a marked line stands for, in words: "Running npm test". */
function stepWords(line, max) {
  const call = line.match(CALL);
  if (!call) return shorten(line.replace(MARK, ""), max);
  const given = call[2].replace(/^\w+:\s*/, "").replace(/^"(.*)"$/, "$1").replace(/^(["'])/, "");
  return shorten(CALL_WORDS[call[1]] ? `${CALL_WORDS[call[1]]} ${given}` : `Using ${call[1].replace(/^mcp__/, "").replace(/[_-]+/g, " ")}`, max);
}

/**
 * How far a turn has come while its agent still works on it: what it has said
 * since `sent`, and the step it has been on since then, or null.
 */
export function turnSoFar(lines, agent, sent, max = 120) {
  const text = aboveInput(lines);
  const from = Math.max(afterMessage(text, sent), agent === "claude" ? text.findLastIndex(line => ASKED.test(line)) + 1 : 0);
  const since = text.slice(from);
  const step = agent === "claude" ? since.findLastIndex(isCall) : since.findLastIndex(line => STEP.test(line));
  return {
    reply: since.some(line => line.trim()) ? agentReply(lines.slice(from), agent) : [],
    step: step > since.findLastIndex(isSaid) || (step >= 0 && agent !== "claude") ? stepWords(since[step].trim(), max) : null,
  };
}

// Markdown inside a line, as a terminal would show it.
const plain = (line) => line.replace(/^(\s*)#{1,6}\s+/, "$1").replace(/!?\[([^\]]*)\]\((\S+?)\)/g, (_, text, url) => (!text || text === url ? url : `${text} (${url})`))
  .replace(/(`+)(.+?)\1|\*\*(\S(?:.*?\S)?)\*\*/g, (_, _ticks, code, bold) => (code !== undefined ? code : bold));
const FENCE = /^\s*(`{3,}|~{3,})/;
const TABLE_ROW = /^\s*\|.*\|\s*$/;
const TABLE_RULE = /^[\s|:-]+$/;

/** A Markdown table with its columns in line. */
function tableText(rows) {
  const cells = rows.filter(row => !TABLE_RULE.test(row)).map(row => row.trim().slice(1, -1).split("|").map(cell => plain(cell.trim())));
  const widths = cells.reduce((most, row) => row.map((cell, at) => Math.max(cell.length, most[at] ?? 0)), []);
  return cells.map(row => row.map((cell, at) => cell.padEnd(widths[at] ?? 0)).join("  ").trimEnd()).join("\n");
}

/** The same blocks from a message as the agent wrote it, in Markdown. */
export function writtenReply(text) {
  const blocks = [];
  let fence = null;
  for (const line of text.split("\n")) {
    const mark = line.match(FENCE)?.[1];
    if (fence ? mark?.startsWith(fence) : mark) {
      if (!fence) blocks.push({ kind: "code", rows: [] });
      else blocks.push({ kind: "text", rows: [] });
      fence = fence ? null : mark;
      continue;
    }
    const kind = fence ? "code" : TABLE_ROW.test(line) ? "table" : "text";
    if (blocks.at(-1)?.kind !== kind) blocks.push({ kind, rows: [] });
    blocks.at(-1).rows.push(kind === "text" ? plain(line) : line);
  }
  return blocks.map(({ kind, rows }) => ({ fixed: kind !== "text", text: (kind === "table" ? tableText(rows) : rows.join("\n")).replace(/\n{3,}/g, "\n\n").replace(/^\n+|\s+$/g, "") })).filter(block => block.text);
}

/** A reply's blocks in one short line, without its tables and code. */
export const replyWords = (blocks, max = MAX_LENGTH) => shorten(blocks.filter(block => !block.fixed).map(block => block.text).join(" "), max) || null;

/** Whether the agent's last words ask the user something. */
export function asksUser(words) {
  return /\?\s*(\(.*\))?$/.test(words.trim());
}

// Turkish asks yes or no with this particle, close to the sentence's end.
const TURKISH_YES_NO = /^m[ıiuü](?:y[ıiuü][mz]|s[ıiuü]n(?:[ıiuü]z)?)?$/u;
const TURKISH_OPEN = new Set(["yoksa", "hangi", "hangisi", "hangisini", "ne", "nasıl", "nerede", "nereye", "kim", "kaç", "neden", "niye"]);
const ENGLISH_YES_NO = /(?:^|[,:]\s*)(?:(?:so|and|also|then)\s+)?(?:should|shall|do|does|did|can|could|may|will|would|is|are|was|were|has|have|want|ready|ok|okay|sounds?|proceed|continue|go ahead)\b/u;
const ENGLISH_OPEN = new Set(["which", "what", "where", "who", "why", "how", "or"]);

/**
 * Whether the agent's last words are a question that "Yes" or "No" answers,
 * in English or Turkish. One that offers alternatives ("the minor version or
 * only the patch?") is not, and neither is any it is unsure about.
 */
export function asksYesNo(words) {
  if (!asksUser(words)) return false;
  const asked = words.trim().replace(/\s*\([^()]*\)$/u, "").toLocaleLowerCase("en").replace(/i\u0307/gu, "i");
  const sentence = (asked.split(/(?<=[.!?…])\s+/u).pop() ?? "").replace(/\bor not\b/gu, "");
  const tokens = sentence.split(/[^\p{L}]+/u).filter(Boolean);
  if (tokens.slice(-3).some((token) => TURKISH_YES_NO.test(token))) return !tokens.some((token) => TURKISH_OPEN.has(token));
  return ENGLISH_YES_NO.test(sentence) && !tokens.some((token) => ENGLISH_OPEN.has(token));
}

/**
 * Whether the agent's last message is a note it printed on its own while
 * idle (compacting, a recap) rather than the end of a turn.
 */
export function endsWithHousekeeping(lines) {
  const text = aboveInput(lines);
  for (let at = text.length - 1; at >= 0; at--) {
    if (isMessage(text[at])) return HOUSEKEEPING.test(text[at].match(MESSAGE)[1]);
    if (text[at].startsWith("※ recap")) return true;
  }
  return false;
}
