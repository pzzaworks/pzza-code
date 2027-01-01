import type { Terminal as XTerm } from "@xterm/xterm";
import type { SearchLine } from "./terminalSearch";

// What the searches over a terminal read. tmux keeps the history (the attached
// terminal holds only the rows on screen), so its device prints the whole of
// it and a line found there is scrolled to in tmux.

// How far back the device reads, as pane-mode.js and pane_mode.rs ask for it.
export const SEARCH_HISTORY_ROWS = 10_000;

/**
 * The lines in what a device printed for a pane's history: its sizes, every
 * row as wrapped on screen, then the same text with wrapped rows joined. Rows
 * count from the oldest one tmux still has, so they stay true as output comes
 * in (until the history is full and its oldest rows go).
 */
export function historyLines(printed: string): SearchLine[] {
  const [sizes, ...rest] = printed.replace(/\r?\n$/, "").split("\n");
  const [history, height] = sizes.split("\t").map(Number);
  if (!Number.isSafeInteger(history) || !Number.isSafeInteger(height) || height < 1) throw new Error("Could not read the terminal history.");
  const kept = Math.min(history, SEARCH_HISTORY_ROWS);
  const rows = rest.slice(0, kept + height);
  const joined = rest.slice(kept + height);
  const oldest = history - kept;
  const lines: SearchLine[] = [];
  let at = 0;
  for (const whole of joined) {
    const text = whole.trimEnd();
    // A wrapped line can end in a row of blanks, which its text no longer shows.
    while (text && at < rows.length && !rows[at].trim()) at++;
    if (at >= rows.length) break;
    const row = oldest + at;
    const starts = [0];
    let offset = 0;
    while (at + 1 < rows.length) {
      // A wide character that did not fit leaves a blank at the end of its row.
      const part = [rows[at], rows[at].trimEnd()].find((piece) => piece && text.startsWith(piece, offset) && text.length > offset + piece.length);
      if (!part) break;
      offset += part.length;
      starts.push(offset);
      at++;
    }
    at++;
    lines.push({ text, row, starts });
  }
  return lines;
}

/** The lines on the terminal's own screen: what there is to search when the history cannot be read. */
export function screenLines(term: XTerm): SearchLine[] {
  const buffer = term.buffer.active;
  const lines: SearchLine[] = [];
  for (let row = 0; row < buffer.length; row++) {
    const line = buffer.getLine(row);
    if (!line) continue;
    // A row continued by the next keeps its trailing cells, so the joined text
    // still maps to columns. Rows can hold old cells past the terminal's width.
    const text = line.translateToString(!buffer.getLine(row + 1)?.isWrapped, 0, term.cols);
    const last = lines[lines.length - 1];
    if (line.isWrapped && last) {
      last.starts.push(last.text.length);
      last.text += text;
    } else lines.push({ text, row, starts: [0], onScreen: true });
  }
  return lines;
}

/** The column a character of a row stands in: wide characters take two. */
function columnOf(term: XTerm, row: number, character: number): number {
  const line = term.buffer.active.getLine(row);
  let seen = 0;
  for (let column = 0; line && column < term.cols; column++) {
    const cell = line.getCell(column);
    if (cell?.getWidth() === 0) continue;
    if (seen >= character) return column;
    seen += cell?.getChars().length || 1;
  }
  return term.cols;
}

/** Whether a row of the screen shows a match's row of text. */
export function rowShows(term: XTerm, row: number, match: { rowText: string }): boolean {
  return term.buffer.active.getLine(term.buffer.active.baseY + row)?.translateToString(false, 0, term.cols).includes(match.rowText.trim()) ?? false;
}

/**
 * Selects a match on the terminal's screen: on the row it is expected in, or
 * with `nearby` on the closest row showing the same text. False when the
 * screen does not show it (yet).
 */
export function selectOnScreen(term: XTerm, expected: number, match: { rowText: string; col: number; length: number }, nearby: boolean): boolean {
  const buffer = term.buffer.active;
  const wanted = match.rowText.trim();
  if (!wanted) return false;
  const lead = match.rowText.indexOf(wanted);
  const rows = Array.from({ length: term.rows }, (_, row) => row);
  const candidates = nearby ? rows.sort((a, b) => Math.abs(a - expected) - Math.abs(b - expected)) : [expected];
  for (const candidate of candidates) {
    const row = buffer.baseY + candidate;
    const at = buffer.getLine(row)?.translateToString(false, 0, term.cols).indexOf(wanted) ?? -1;
    if (at < 0) continue;
    const start = at - lead + match.col;
    const from = columnOf(term, row, start);
    // What is left of a match that goes on in the next row keeps its own length.
    const inRow = Math.min(match.length, match.rowText.length - match.col);
    term.select(from, row, columnOf(term, row, start + inRow) - from + (match.length - inRow));
    return true;
  }
  return false;
}
