// What a terminal shows, written the way a chat reads: sentences the pane broke
// for its width are whole again, and only what must be read letter by letter (a
// command, a diff, a table) keeps a fixed-width font.
const STARTS = /^\s*(?:[-*•◦]|\d+[.)]|#+)\s/;
const DASHES = /^\s*[╌┄╍┈]{4,}\s*$/;
const FIXED_MAX = 900, LONG = 1500;

export const html = (text) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
/** Whether a cut there would split a character in two; Telegram refuses a message with half of one. */
const splits = (text, at) => /[\ud800-\udbff]/.test(text[at - 1] ?? "") && /[\udc00-\udfff]/.test(text[at] ?? "");
export function cut(text, max) {
  if (text.length <= max) return text;
  const end = splits(text, max - 1) ? max - 2 : max - 1;
  return `${text.slice(0, end).trimEnd()}…`;
}
/** The same from the other end: what stands last stays. */
export function cutStart(text, max) {
  if (text.length <= max) return text;
  const start = text.length - max + 1;
  return `…${text.slice(splits(text, start) ? start + 1 : start)}`;
}

/** An agent's reply (agentReply's blocks), at most `max` characters. A long one folds. */
export function replyHtml(blocks, max) {
  const parts = [];
  let left = max;
  for (const { fixed, text } of blocks) {
    if (left < 20) break;
    const said = cut(text, left);
    left -= said.length;
    parts.push(fixed ? `<pre>${html(said)}</pre>` : html(said));
  }
  // Telegram folds a quote, and a quote holds no block of its own.
  return blocks.every(block => !block.fixed) && max - left > LONG ? foldHtml(parts.join("\n\n")) : parts.join("\n\n");
}

/** A quote that shows its first lines until it is tapped; `inner` is HTML. */
export const foldHtml = (inner) => `<blockquote expandable>${inner}</blockquote>`;

/** A question as it stands on the screen (readChoices): the question itself in bold, its command or diff in a block. */
export function questionHtml(text, max) {
  const rows = text.split("\n");
  const indent = (row) => row.length - row.trimStart().length;
  const base = Math.min(...rows.filter(row => row.trim() && !DASHES.test(row)).map(indent));
  const width = Math.max(40, ...rows.map(row => row.length));
  const blocks = [];
  let dashed = false, fresh = true, before = "";
  for (const row of rows) {
    if (DASHES.test(row)) { dashed = !dashed; fresh = true; continue; }
    if (!row.trim()) { fresh = true; continue; }
    const last = blocks.at(-1);
    // Set apart by its margin or a prompt sign, from the first row of its paragraph on.
    const fixed = dashed || (fresh ? indent(row) >= base + 2 || /^\s*\$ /.test(row) : last.fixed);
    if (!last || last.fixed !== fixed || (fresh && !fixed)) blocks.push({ fixed, rows: [row] });
    else if (fixed) last.rows.push(...(fresh ? [""] : []), row);
    else if (!STARTS.test(row) && before.trimEnd().length + 1 + row.trim().split(/\s/, 1)[0].length > width) last.rows.push(`${last.rows.pop()} ${row.trim()}`);
    else last.rows.push(row);
    fresh = false;
    before = row;
  }
  let left = max;
  const parts = [];
  // From the end: what is asked stands last, right above its options.
  for (const { fixed, rows: own } of blocks.reverse()) {
    if (left < 20) break;
    const margin = Math.min(...own.filter(row => row.trim()).map(indent));
    const said = cut(own.map(row => (fixed ? row.slice(margin) : row.trim()).trimEnd()).join("\n"), fixed ? Math.min(FIXED_MAX, left) : left);
    left -= said.length;
    parts.unshift(fixed ? `<pre>${html(said)}</pre>` : said.split("\n").map(line => (line.endsWith("?") ? `<b>${html(line)}</b>` : html(line))).join("\n"));
  }
  return parts.join("\n\n");
}
