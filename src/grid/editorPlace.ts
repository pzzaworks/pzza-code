import { ChangeSet, Transaction, type EditorSelection, type StateEffect, type Text } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { textEdits } from "./openFileWatch";

// Where you were in each file of a tile's editor, for the next time it is
// opened. The file may have been written to meanwhile. After a restart only
// the line numbers are known.

interface Place { doc: Text; selection: EditorSelection; scroll: StateEffect<unknown> | null }

const KEPT_FILES = 60;
const places = new Map<string, Place>();

const KEY = "pzza.editor.places";
/** The first line on screen, and the cursor's line and column. */
type Lines = [top: number, line: number, column: number];
const known = (): [string, Lines][] => {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(KEY) ?? "[]");
    return Array.isArray(value) ? value.filter((entry): entry is [string, Lines] => Array.isArray(entry) && typeof entry[0] === "string"
      && Array.isArray(entry[1]) && entry[1].length === 3 && entry[1].every((part: unknown) => typeof part === "number" && Number.isInteger(part) && part >= 0)) : [];
  } catch { return []; }
};
function linesOf(view: EditorView): Lines {
  const { doc, selection } = view.state;
  const cursor = doc.lineAt(selection.main.head);
  return [doc.lineAt(view.lineBlockAtHeight(view.scrollDOM.scrollTop).from).number, cursor.number, selection.main.head - cursor.from];
}
function write(key: string, lines: Lines): void {
  // Read again each time: a tile in its own window writes here too.
  const rest = known().filter(([other]) => other !== key).slice(1 - KEPT_FILES);
  try { localStorage.setItem(KEY, JSON.stringify([...rest, [key, lines]])); } catch { /* it lasts while the app runs */ }
}

/** Takes a newly opened file back to where it was left, and remembers where it goes from there. */
export function keepEditorPlace(view: EditorView, tileId: string, host: string | undefined, path: string): void {
  const key = [tileId, host ?? "", path].join("\n");
  const last = places.get(key);
  if (last) {
    const { doc } = view.state;
    const changes = last.doc.eq(doc) ? null : ChangeSet.of(textEdits(last.doc.toString(), doc.toString()), last.doc.length);
    const scroll = changes ? last.scroll?.map(changes) : last.scroll;
    view.dispatch({ selection: changes ? last.selection.map(changes) : last.selection, effects: scroll ? [scroll] : [], annotations: Transaction.addToHistory.of(false) });
  } else {
    const lines = known().find(([other]) => other === key)?.[1];
    if (lines) {
      const { doc } = view.state;
      const [top, line, column] = lines;
      const cursor = doc.line(Math.max(1, Math.min(line, doc.lines)));
      const first = doc.line(Math.max(1, Math.min(top, doc.lines)));
      view.dispatch({ selection: { anchor: Math.min(cursor.from + column, cursor.to) }, effects: top > 1 ? [EditorView.scrollIntoView(first.from, { y: "start" })] : [], annotations: Transaction.addToHistory.of(false) });
    }
  }
  let later: ReturnType<typeof setTimeout> | undefined;
  const save = () => {
    // Off screen it has no place to read.
    if (!view.scrollDOM.clientHeight) return;
    places.delete(key);
    places.set(key, { doc: view.state.doc, selection: view.state.selection, scroll: view.scrollDOM.scrollTop > 0 ? view.scrollSnapshot() : null });
    for (const old of places.keys()) { if (places.size <= KEPT_FILES) break; places.delete(old); }
    const lines = linesOf(view);
    clearTimeout(later);
    later = setTimeout(() => write(key, lines), 300);
  };
  view.scrollDOM.addEventListener("scroll", save, { passive: true });
  view.contentDOM.addEventListener("blur", save);
}
