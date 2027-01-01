import { useCallback, useState } from "react";

// Text someone began to write and has not sent or saved: a window closed by a
// stray click opens again with it, and so does the app after a restart. Each
// one has an entry of its own, since a tile in its own window writes here too.

const PREFIX = "pzza.draft:";
const KEPT = 100;
const KEPT_MS = 30 * 86_400_000;
const drafts = new Map<string, string>();

const attempt = (act: () => void): void => { try { act(); } catch { /* without storage it lasts while the app runs */ } };

/** What is stored, oldest first. Anything unreadable or a month old is dropped. */
function restore(now: number): void {
  const found: { key: string; text: string; at: number }[] = [];
  for (const name of Object.keys(localStorage).filter((entry) => entry.startsWith(PREFIX))) {
    let entry: unknown;
    try { entry = JSON.parse(localStorage.getItem(name) ?? ""); } catch { entry = null; }
    const { text, at } = (entry && typeof entry === "object" ? entry : {}) as Record<string, unknown>;
    if (typeof text === "string" && typeof at === "number" && now - at < KEPT_MS) found.push({ key: name.slice(PREFIX.length), text, at });
    else localStorage.removeItem(name);
  }
  for (const { key, text } of found.sort((a, b) => a.at - b.at)) drafts.set(key, text);
}
attempt(() => restore(Date.now()));

export const draftText = (key: string): string | undefined => drafts.get(key);

export function keepDraftText(key: string, text: string, initial = ""): void {
  if (text === initial) { forgetDraftText(key); return; }
  drafts.delete(key);
  drafts.set(key, text);
  attempt(() => localStorage.setItem(PREFIX + key, JSON.stringify({ text, at: Date.now() })));
  for (const old of drafts.keys()) { if (drafts.size <= KEPT) break; forgetDraftText(old); }
}

/** Sent, saved or given up on purpose. */
export function forgetDraftText(...keys: string[]): void {
  for (const key of keys) {
    drafts.delete(key);
    attempt(() => localStorage.removeItem(PREFIX + key));
  }
}

/** useState for a text field that outlives its window; `initial` is what it holds untouched. */
export function useDraftText(key: string, initial = ""): [string, (text: string) => void] {
  const [text, setText] = useState(() => drafts.get(key) ?? initial);
  const change = useCallback((next: string) => { keepDraftText(key, next, initial); setText(next); }, [key, initial]);
  return [text, change];
}
