import { fuzzyMatch } from "../fuzzyMatch";

// How the command palette orders its rows. People type words ("close",
// "theme", "open help"), so every word must begin a word of the row; letters
// scattered over a label count only when nothing matches by words.

export interface Rankable {
  group: string;
  label: string;
  detail?: string;
  /** Extra words that find the row but are not shown. */
  keywords?: string;
  /** A longer text behind the row, found only by words it holds, as they are. */
  body?: string;
}

export interface Ranked<T extends Rankable> { item: T; score: number; positions: number[] }

interface Word { text: string; start: number }

const fold = (text: string) => text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
const words = (text: string): Word[] => [...text.matchAll(/\p{Lu}?[\p{Ll}\p{Lo}\p{M}]+|\p{Lu}+(?!\p{Ll})|\p{N}+|\p{L}/gu)].map((match) => ({ text: fold(match[0]), start: match.index }));
// "WebShop" is found by "web", "shop" and "webshop" alike.
const wholeWords = (text: string): Word[] => [...text.matchAll(/[\p{L}\p{N}\p{M}]+/gu)].map((match) => ({ text: fold(match[0]), start: match.index }));

/** Said out of habit; they never hide a row the other words found. */
const FILLER = new Set(["open", "show", "go", "to", "the", "a", "an", "my", "in", "on"]);

/** What is asked for, without those before it: "bots" is the whole of "Show bots". */
const core = (text: string) => {
  const all = wholeWords(text).map((word) => word.text);
  const from = all.findIndex((word) => !FILLER.has(word));
  return from < 0 ? "" : all.slice(from).join(" ");
};

const LABEL_WORD = 10, LABEL_START = 8, EXTRA_WORD = 6, INITIALS = 5, EXTRA_START = 4, LABEL_INSIDE = 3;
// Something to do always comes before a page to read about it.
const HELP_BIAS = -15;
const BODY_SCORE = -20;

const range = (start: number, length: number) => Array.from({ length }, (_, index) => start + index);

function rankOne<T extends Rankable>(item: T, query: string, typed: readonly string[]): Ranked<T> | null {
  const labelWords = [...words(item.label), ...wholeWords(item.label)];
  const extraWords = wholeWords(`${item.detail ?? ""} ${item.keywords ?? ""}`);
  const bias = item.group === "help" ? HELP_BIAS : 0;
  const positions = new Set<number>();
  let total = 0;
  let found = 0;
  let missed = false;
  for (const word of typed) {
    const equal = labelWords.find((entry) => entry.text === word);
    const starts = equal ?? labelWords.find((entry) => entry.text.startsWith(word));
    const inside = starts || word.length < 3 ? undefined : labelWords.find((entry) => entry.text.includes(word));
    const extra = extraWords.some((entry) => entry.text === word) ? EXTRA_WORD : word.length > 1 && extraWords.some((entry) => entry.text.startsWith(word)) ? EXTRA_START : 0;
    const label = equal ? LABEL_WORD : starts ? LABEL_START : inside ? LABEL_INSIDE : 0;
    const score = Math.max(label, extra);
    if (!score) { if (!FILLER.has(word)) missed = true; continue; }
    total += score;
    found++;
    const at = starts ?? inside;
    if (at && label >= extra) for (const index of range(at.start + (starts ? 0 : at.text.indexOf(word)), word.length)) positions.add(index);
  }
  if (!missed && found) {
    const phrase = fold(query.trim()), label = fold(item.label);
    const closeness = label === phrase ? 7 : core(phrase) && core(label) === core(phrase) ? 6 : label.startsWith(phrase) ? 3 : label.includes(phrase) ? 2 : 0;
    return { item, score: total / found + closeness + bias, positions: [...positions].sort((a, b) => a - b) };
  }
  // "ns" for "New session".
  const initials = wholeWords(item.label);
  if (typed.length === 1 && typed[0].length > 1 && initials.map((word) => word.text[0]).join("").startsWith(typed[0])) {
    return { item, score: INITIALS + bias, positions: initials.slice(0, typed[0].length).map((word) => word.start) };
  }
  if (item.body && fold(item.body).includes(fold(query.trim()))) return { item, score: BODY_SCORE, positions: [] };
  return null;
}

/** The rows a query finds, each with its score and the characters of its label to mark. */
export function rankPalette<T extends Rankable>(items: readonly T[], query: string): Ranked<T>[] {
  if (!query.trim()) return items.map((item) => ({ item, score: 0, positions: [] }));
  const typed = wholeWords(query).map((word) => word.text);
  const ranked = typed.length ? items.flatMap((item) => rankOne(item, query, typed) ?? []) : [];
  if (ranked.length) return ranked;
  return items.flatMap((item) => {
    const match = fuzzyMatch(query, item.label);
    return match ? [{ item, score: match.score, positions: match.positions }] : [];
  });
}
