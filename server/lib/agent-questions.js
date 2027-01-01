// What a coding agent asks on its screen: whether it stopped to ask, the options
// it lists, and the one question that may be answered for the user, whether to
// trust the folder it starts in.

// An agent that stopped to ask: a highlighted option with another one next to
// it, or a y/n question at the bottom. The highlight alone is not enough: agents
// mark the user's own message ("> yes, do that") the same way.
const CHOICE = /^[\s│┃|]*[❯›▶➤●>]\s*(?:\d+[.)]\s*)?(?:yes|no|allow|always|approve|accept|trust|proceed|deny|reject|cancel)\b/i;
const OPTION = /^[\s│┃|]*(?:\d+[.)]\s*)?(?:yes|no|allow|always|deny|reject|cancel|don.t|never|skip|exit|quit)\b/i;
const YES_NO = /[([](?:y(?:es)?\s*\/\s*n(?:o)?)(?:\s*\/[^)\]]*)?[)\]]/i;
const MENU_HINT = /\benter (?:to )?(?:select|confirm|continue)\b|\br to (?:retry|continue)\b/i;

const MARKED = /^[\s│┃|]*[❯›▶➤●>]\s*(\S.*?)[\s│┃|]*$/;
const NUMBERED = /^(\d{1,2})[.)]\s+(\S.*)$/;
const TICKS = /\[[ xX✓✔]\]|[☐☑☒◻◼]/;
const bare = (row) => row.replace(/^[\s│┃|]*[❯›▶➤●○>]?\s*/, "").replace(/[\s│┃|]+$/, "");

// Agents set a question apart from what they said before it: with a rule across
// the pane or the top of a box, or else it follows a message they marked.
const EDGE = /^\s*(?:[─━]{8,}|[╭┌][─━]+.*[╮┐])\s*$/;
const SAID = /^[⏺●•]\s/;

/** Where the question that ends at the last of `lines` begins. */
function questionStart(lines, most) {
  let end = lines.length;
  while (end > 0 && (!lines[end - 1].trim() || EDGE.test(lines[end - 1]))) end--;
  const above = lines.slice(0, end);
  const edge = above.findLastIndex(line => EDGE.test(line));
  if (edge >= 0) return edge + 1;
  const said = above.findLastIndex(line => SAID.test(line));
  if (said >= 0) {
    // What continues a message is indented by two; a question by less.
    const next = above.findIndex((line, at) => at > said && line.trim() && !/^\s{2}/.test(line));
    const gap = above.findIndex((line, at) => at > said && !line.trim());
    return next >= 0 ? next : gap >= 0 ? gap + 1 : said;
  }
  return above.map((line, at) => (line.trim() ? at : -1)).filter(at => at >= 0).at(-most) ?? 0;
}

/** The question's rows without the box around them; its paragraphs stay apart. */
const questionRows = (lines) => lines.filter(line => !EDGE.test(line) && !/^\s*[╰└][─━]+/.test(line))
  .map(line => line.replace(/^\s*[│┃|]/, "").replace(/[\s│┃|]+$/, ""))
  .filter((line, at, all) => line || (at > 0 && all[at - 1]))
  .join("\n").replace(/^\n+|\s+$/g, "").split("\n");

/**
 * What an agent that stopped asks, as a list to pick from: its options, the one
 * highlighted now, the rows that ask, and the line they start at. Null when it is laid out in a way
 * that cannot be answered with a single pick. For a session known to wait.
 */
export function readChoices(lines, option = OPTION) {
  const places = lines.map((line, at) => (line.trim() ? at : -1)).filter(at => at >= 0).slice(-40);
  const rows = places.map(at => lines[at]);
  const asking = (end, most) => { const start = questionStart(lines.slice(0, end), most); return { question: questionRows(lines.slice(start, end)), start }; };
  if (YES_NO.test(rows.at(-1) ?? "")) return { kind: "letter", options: ["Yes", "No"], selected: -1, ...asking(places.at(-1) + 1, 8) };
  // The list nearest the bottom is the one that takes the keys.
  for (let at = rows.length - 1; at >= 0; at--) {
    const marked = MARKED.exec(rows[at]);
    if (!marked) continue;
    const numbered = NUMBERED.test(marked[1]);
    if (!numbered && !option.test(marked[1])) continue;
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
      while (first > 0 && option.test(bare(rows[first - 1]))) first--;
      for (let row = first; row < rows.length && option.test(bare(rows[row])); row++) {
        if (row === at) selected = options.length;
        options.push(bare(rows[row]));
      }
    }
    if (selected < 0 || options.length < 2 || options.length > 9 || options.some(option => TICKS.test(option))) return null;
    return { kind: "list", options, selected, ...asking(places[first], 14) };
  }
  return null;
}

// The agent's own input, back under a question that was answered: some agents
// leave what they drew before in the history right above it.
const INPUT = /^[\s│┃|]*[❯›>](?!\s*\d+[.)])(?:\s|$)/;

export function screenAsks(lines) {
  const rows = lines.filter(line => line.trim()).slice(-24);
  const listed = (at) => [at - 1, at + 1, at + 2].some(index => OPTION.test(rows[index] ?? ""));
  const answered = (at) => rows.some((row, index) => index > at && INPUT.test(row) && !CHOICE.test(row));
  return rows.some((row, at) => CHOICE.test(row) && listed(at) && !answered(at)) || rows.slice(-4).some((row, at, last) => YES_NO.test(row) || (MENU_HINT.test(row) && !answered(rows.length - last.length + at)));
}

// The question many agents start with in a folder they do not know: whether to
// trust it. Each words it in its own way; what they share is a sentence about
// trusting a folder, one plain yes and one no.
const TRUST_OPTION = /^(?:\[\w\]\s*)?(?:yes|no|trust|don.t|do not|continue|proceed|exit|quit|cancel|back)\b/i;
const TRUSTS_FOLDER = /\btrust(?:ing)?\b[^?.!]{0,80}\b(?:folder|director(?:y|ies)|workspace|project|files|repository)\b/i;
const TRUST_YES = /^(?:\[\w\]\s*)?(?:yes|trust|continue|proceed)\b/i;
const TRUST_NO = /^(?:\[\w\]\s*)?(?:no|don.t|do not|exit|quit|cancel|back)\b/i;
/** A yes to more than this folder. */
const TRUSTS_MORE = /\b(?:parent|remember|always|all|every|future|any|not|without)\b/i;
/** Rows that may follow the options: the frame, a key hint, a status line. More means the agent is past the question. */
const ROWS_AFTER = 3;
/** The rows a long path may take in a narrow pane. */
const PATH_ROWS = 4;

/**
 * The folder trust question on a screen: the option highlighted, the one that
 * trusts just that folder, and `mark` to tell it from another question. Null
 * for everything else, approvals above all.
 */
export function readTrustQuestion(lines) {
  const asked = readChoices(lines, TRUST_OPTION);
  if (asked?.kind !== "list" || !asked.options.some(text => TRUST_NO.test(text))) return null;
  const { question, options, selected } = asked;
  const trust = options.findIndex(text => TRUST_YES.test(text) && !TRUSTS_MORE.test(text));
  if (trust < 0) return null;
  const last = lines.findLastIndex(line => line.includes(options.at(-1)));
  if (lines.slice(last + 1).filter(line => line.trim()).length > ROWS_AFTER) return null;
  if (!TRUSTS_FOLDER.test(question.join(" ")) && !options.some(text => TRUSTS_FOLDER.test(text))) return null;
  return { question, options, selected, trust, mark: JSON.stringify([question, options]) };
}

/** The same, only when it is about `cwd`. */
export function readFolderTrust(lines, cwd) {
  const asked = readTrustQuestion(lines);
  if (!asked) return null;
  const rows = asked.question.map(line => line.trim());
  const said = [...rows, ...asked.options];
  rows.forEach((row, at) => {
    if (/^[/~]/.test(row)) for (let end = at + 2; end <= Math.min(rows.length, at + PATH_ROWS) && rows[end - 1]; end++) said.push(rows.slice(at, end).join(""));
  });
  const name = cwd.replace(/\/+$/, "").split("/").at(-1);
  const place = name === "~" || !name ? /(?:^|\s)(?:~|\/root|\/(?:home|Users)\/[^/\s]+)\/?(?=\s|$)/
    : new RegExp(`[/(]${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/?(?=$|[\\s)"'\`,:?])`);
  return said.some(text => place.test(text)) ? asked : null;
}
