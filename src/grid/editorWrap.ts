import { create } from "zustand";

// Whether long lines break at the editor's edge. Text is written in long
// lines and code is not, so each has its own switch, kept between runs.

const KEY = "pzza.editor.wrap";
const PROSE = /\.(md|mdx|markdown|txt|text|rst|adoc|tex)$/i;
export type WrapKind = "prose" | "code";
type Wrap = Record<WrapKind, boolean>;

export const wrapKind = (path: string): WrapKind => (PROSE.test(path) ? "prose" : "code");

/** Reads what was saved; anything unreadable is the default. */
export function savedWrap(raw: string | null): Wrap {
  const wrap: Wrap = { prose: true, code: false };
  try {
    const value: unknown = raw ? JSON.parse(raw) : null;
    if (value && typeof value === "object") for (const kind of ["prose", "code"] as const) {
      const on = (value as Record<string, unknown>)[kind];
      if (typeof on === "boolean") wrap[kind] = on;
    }
  } catch { /* the default */ }
  return wrap;
}

const stored = (): string | null => { try { return localStorage.getItem(KEY); } catch { return null; } };
const useWrap = create<Wrap>(() => savedWrap(stored()));

export const useEditorWrap = (path: string | undefined): boolean => useWrap((wrap) => wrap[wrapKind(path ?? "")]);
export const editorWraps = (path: string): boolean => useWrap.getState()[wrapKind(path)];

export function toggleEditorWrap(path: string): void {
  const kind = wrapKind(path);
  useWrap.setState((wrap) => ({ [kind]: !wrap[kind] }));
  try { localStorage.setItem(KEY, JSON.stringify(useWrap.getState())); } catch { /* it lasts while the window is open */ }
}
