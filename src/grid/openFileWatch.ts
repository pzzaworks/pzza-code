import { useEffect, useRef } from "react";
import { diff } from "@codemirror/merge";
import { Transaction } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { ExternalChange } from "@uiw/react-codemirror";
import { fetchFileStat } from "../serverApi";
import { visibleInterval } from "../visibility";

const POLL_MS = 2000;
// Another device answers over SSH.
const REMOTE_POLL_MS = 5000;
const WAIT_MS = 15_000;

/** What became of the open file on its device, next to edits that are not saved. */
export type DiskState = "changed" | "deleted";

interface Watch {
  host?: string;
  /** The open file, or undefined when there is none to watch. */
  path?: string;
  /** False while the editor is in a workspace that is not on screen. */
  onScreen(): boolean;
  /** The file may be another version than the one shown. False when that could not be settled now, so it is asked again. */
  onTouched(version: string): boolean | Promise<boolean>;
  onDeleted(): void;
}

/**
 * Looks at the open file's size and time while it is on screen, so that what
 * an agent writes shows up without reopening the file. Only a file that was
 * touched is read again. A device that cannot be reached changes nothing.
 */
export function useOpenFileWatch({ host, path, ...handlers }: Watch): void {
  const current = useRef(handlers);
  current.current = handlers;
  useEffect(() => {
    if (!path) return;
    const controller = new AbortController();
    let seen: string | null = null;
    let busy = false;
    const look = async () => {
      if (busy || !current.current.onScreen()) return;
      busy = true;
      try {
        const stat = await fetchFileStat(path, host, AbortSignal.timeout(WAIT_MS));
        if (controller.signal.aborted) return;
        const key = `${stat.size}:${stat.modified}`;
        // A link keeps its own time when the file it leads to changes.
        if (key === seen && stat.type !== "link") return;
        if (await current.current.onTouched(key)) seen = key;
      } catch (cause) {
        if (controller.signal.aborted || !(cause instanceof Error) || (cause as Error & { status?: number }).status !== 404) return;
        seen = "";
        current.current.onDeleted();
      } finally { busy = false; }
    };
    const stop = visibleInterval(() => { void look(); }, host ? REMOTE_POLL_MS : POLL_MS);
    const onFocus = () => { void look(); };
    window.addEventListener("focus", onFocus);
    void look();
    return () => { controller.abort(); stop(); window.removeEventListener("focus", onFocus); };
  }, [host, path]);
}

/** The edits that turn one text into the other, so a cursor and the scroll stay where the text around them is. */
export function textEdits(before: string, after: string): { from: number; to: number; insert: string }[] {
  return diff(before, after, { scanLimit: 500, timeout: 50 }).map((change) => ({ from: change.fromA, to: change.toA, insert: after.slice(change.fromB, change.toB) }));
}

/** Shows a newer version of the file in place. It is not a step that undo takes back. */
export function showNewText(view: EditorView, text: string): void {
  const before = view.state.doc.toString();
  if (before === text) return;
  const changes = view.state.changes(textEdits(before, text));
  // The line at the top of the view stays there, unless that is the file's first.
  const scroll = view.scrollDOM.scrollTop > 0 ? view.scrollSnapshot().map(changes) : undefined;
  view.dispatch({ changes, effects: scroll ? [scroll] : [], annotations: [ExternalChange.of(true), Transaction.addToHistory.of(false)] });
}
