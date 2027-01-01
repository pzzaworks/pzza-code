import type { EditorView } from "@codemirror/view";
import { useDiffReview, type ReviewLines } from "./diffReview";
import { lineHunks } from "./lineDiff";

// Where you were in a file's changes. An agent goes on writing while you read,
// and every new version is drawn anew: the line you were at stays where it
// was, and so do the lines a comment is about.

interface Texts { before: string; after: string }
/** The line of the current file at the top of the view, and how far below the top it starts. */
interface Place { line: number; offset: number }

const KEPT_FILES = 40;
const seen = new Map<string, Texts & { place: Place | null }>();

/** Where a line (from 1) is in a newer version of its text; one that was rewritten is where its replacement is. */
export function movedLine(before: string, after: string, line: number): number {
  if (before === after) return line;
  let shift = 0;
  for (const { a, b } of lineHunks(before, after) ?? []) {
    if (line <= a[0]) break;
    if (line <= a[1]) return Math.min(b[0] + line - a[0], Math.max(b[0] + 1, b[1]));
    shift = b[1] - a[1];
  }
  return line + shift;
}

/** The same lines of a diff after either of its sides changed. */
export function movedLines(from: Texts, to: Texts, lines: ReviewLines): ReviewLines {
  const [before, after] = lines.side === "old" ? [from.before, to.before] : [from.after, to.after];
  if (before === after) return lines;
  const first = movedLine(before, after, lines.from);
  return { ...lines, from: first, to: Math.max(first, movedLine(before, after, lines.to)) };
}

/** The file's place, once what it remembers is about the version shown now. */
function follow(tileId: string, path: string, texts: Texts): { place: Place | null } {
  const key = `${tileId}\n${path}`;
  const last = seen.get(key);
  const now = last ?? { ...texts, place: null };
  if (last && (last.before !== texts.before || last.after !== texts.after)) {
    const from = { before: last.before, after: last.after };
    if (last.place) last.place = { ...last.place, line: movedLine(from.after, texts.after, last.place.line) };
    Object.assign(last, texts);
    useDiffReview.getState().relocate(tileId, path, (lines) => movedLines(from, texts, lines));
  }
  // The file looked at last is forgotten last.
  seen.delete(key);
  seen.set(key, now);
  for (const old of seen.keys()) { if (seen.size <= KEPT_FILES) break; seen.delete(old); }
  return now;
}

/** Moves the pending comments of a file along with its lines, also while none of its lines are drawn. */
export const followComments = (tileId: string, path: string, texts: Texts): void => { follow(tileId, path, texts); };

/** Takes a newly drawn diff back to where its file was left, and remembers where it goes from there. */
export function keepPlace(view: EditorView, scroller: HTMLElement, tileId: string, path: string, texts: Texts): void {
  const file = follow(tileId, path, texts);
  const goal = file.place;
  const settle = (tries: number) => {
    if (!goal || !scroller.isConnected || !scroller.clientHeight) return;
    const line = view.state.doc.line(Math.min(Math.max(1, goal.line), view.state.doc.lines));
    const off = view.lineBlockAt(line.from).top + view.documentTop - scroller.getBoundingClientRect().top - goal.offset;
    if (Math.abs(off) >= 1) scroller.scrollTop += off;
    // Lines not drawn yet have a guessed height, so look again once they are.
    if (tries > 0) requestAnimationFrame(() => settle(tries - 1));
  };
  settle(5);
  scroller.addEventListener("scroll", () => {
    if (!scroller.clientHeight) return;
    if (scroller.scrollTop <= 0) { file.place = null; return; }
    const top = scroller.getBoundingClientRect().top;
    const block = view.lineBlockAtHeight(top - view.documentTop);
    file.place = { line: view.state.doc.lineAt(block.from).number, offset: block.top + view.documentTop - top };
  }, { passive: true });
}
