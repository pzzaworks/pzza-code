// Search across every open terminal's scrollback. Each mounted terminal
// registers a target that reads its session's history as logical lines
// (wrapped rows joined) and can reveal one match: scroll to it, select it and
// mark every match on screen with the find decorations. Searching runs one terminal at a
// time, yields to the UI between chunks and stops as soon as its signal aborts.

// Opens the search panel (App listens), from the command palette or elsewhere.
export const OPEN_TERMINAL_SEARCH_EVENT = "pzza:search-terminals";
export function openTerminalSearch(): void {
  window.dispatchEvent(new Event(OPEN_TERMINAL_SEARCH_EVENT));
}

export interface SearchLine {
  text: string;
  /** The first row of the line, counted from the oldest one in the history. */
  row: number;
  /** Where in the text each of its rows starts. */
  starts: number[];
  /** Read from the terminal's own screen, whose rows `row` then counts. */
  onScreen?: true;
}
/** Where a match is: its row, the text of that row, and the characters in it. */
export interface MatchPlace { row: number; rowText: string; col: number; length: number; onScreen?: true }
export interface SearchTarget {
  lines(): Promise<SearchLine[]>;
  reveal(match: TerminalMatch, query: string, regex: boolean): void;
}

const targets = new Map<string, SearchTarget>();

export function registerSearchTarget(tileId: string, target: SearchTarget): () => void {
  targets.set(tileId, target);
  return () => { if (targets.get(tileId) === target) targets.delete(tileId); };
}

export function revealInTerminal(tileId: string, match: TerminalMatch, query: string, regex: boolean): boolean {
  const target = targets.get(tileId);
  if (!target) return false;
  target.reveal(match, query, regex);
  return true;
}

export interface TerminalMatch extends MatchPlace {
  tileId: string;
  /** 1-based logical line number in the terminal's history. */
  line: number;
  text: string;
  start: number;
  end: number;
  before: string;
  after: string;
}

export interface TileMatches { tileId: string; matches: TerminalMatch[]; capped: boolean }

export const MAX_TOTAL_MATCHES = 200;
export const MAX_TILE_MATCHES = 50;
// Bounds a single pattern run: very long lines (minified output) are searched
// up to this length, so a costly expression cannot stall on one line.
const MAX_LINE_LENGTH = 20000;
const CONTEXT_LENGTH = 240;
const CHUNK_LINES = 2000;

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Case-insensitive; plain text is matched literally. Throws on an invalid
// regular expression, with the reason for the panel to show.
export function compileQuery(query: string, regex: boolean): RegExp | null {
  if (!query) return null;
  try {
    return new RegExp(regex ? query : escapeRegExp(query), "gi");
  } catch (error) {
    throw new Error(error instanceof SyntaxError ? `Invalid regular expression: ${error.message.replace(/^Invalid regular expression: /, "")}` : "Invalid regular expression.");
  }
}

const yieldToUi = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

function clip(text: string): string {
  const trimmed = text.trimEnd();
  return trimmed.length > CONTEXT_LENGTH ? `${trimmed.slice(0, CONTEXT_LENGTH)}…` : trimmed;
}

function placeIn({ text, row, starts, onScreen }: SearchLine, start: number, length: number): MatchPlace {
  let wrapped = starts.length - 1;
  while (wrapped > 0 && starts[wrapped] > start) wrapped--;
  return { row: row + wrapped, rowText: text.slice(starts[wrapped], starts[wrapped + 1]), col: start - starts[wrapped], length, ...(onScreen ? { onScreen } : {}) };
}

/** Where a match is in newer lines, after the terminal changed its width: the same line of text, the nearest one when several say the same. */
export function placeAgain(match: TerminalMatch, lines: readonly SearchLine[]): MatchPlace | null {
  let best = -1;
  for (let index = 0; index < lines.length; index++) {
    if (lines[index].text === match.text && (best < 0 || Math.abs(index + 1 - match.line) < Math.abs(best + 1 - match.line))) best = index;
  }
  return best < 0 ? null : placeIn(lines[best], match.start, match.length);
}

// Matches in one terminal's lines, the newest (lowest) first, at most `limit`.
export async function matchLines(tileId: string, lines: SearchLine[], pattern: RegExp, limit: number, signal?: AbortSignal): Promise<{ matches: TerminalMatch[]; capped: boolean }> {
  const matches: TerminalMatch[] = [];
  const re = new RegExp(pattern.source, pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`);
  for (let index = lines.length - 1; index >= 0; index--) {
    const searched = lines.length - 1 - index;
    if (searched && searched % CHUNK_LINES === 0) {
      await yieldToUi();
      if (signal?.aborted) return { matches, capped: false };
    }
    const { text } = lines[index];
    const haystack = text.length > MAX_LINE_LENGTH ? text.slice(0, MAX_LINE_LENGTH) : text;
    re.lastIndex = 0;
    const inLine: TerminalMatch[] = [];
    for (let found = re.exec(haystack); found; found = re.exec(haystack)) {
      if (!found[0].length) { re.lastIndex++; continue; }
      const start = found.index;
      inLine.push({
        tileId, line: index + 1, ...placeIn(lines[index], start, found[0].length),
        text, start, end: start + found[0].length,
        before: index > 0 ? clip(lines[index - 1].text) : "", after: index + 1 < lines.length ? clip(lines[index + 1].text) : "",
      });
    }
    for (const match of inLine.reverse()) {
      if (matches.length >= limit) return { matches, capped: true };
      matches.push(match);
    }
  }
  return { matches, capped: false };
}

// Searches the given tiles in order and reports the growing result after each
// one. Resolves with the final groups, or early when `signal` aborts.
export async function searchTerminals(tileIds: readonly string[], pattern: RegExp, signal: AbortSignal, onProgress: (groups: TileMatches[], done: boolean) => void): Promise<TileMatches[]> {
  const groups: TileMatches[] = [];
  let total = 0;
  for (const tileId of tileIds) {
    if (signal.aborted) return groups;
    const target = targets.get(tileId);
    if (!target) continue;
    let lines: SearchLine[];
    try {
      lines = await target.lines();
    } catch {
      continue;
    }
    if (signal.aborted) return groups;
    const room = Math.min(MAX_TILE_MATCHES, MAX_TOTAL_MATCHES - total);
    const { matches, capped } = await matchLines(tileId, lines, pattern, room, signal);
    if (signal.aborted) return groups;
    if (matches.length) {
      groups.push({ tileId, matches, capped });
      total += matches.length;
      onProgress([...groups], false);
    }
    if (total >= MAX_TOTAL_MATCHES) break;
    await yieldToUi();
  }
  if (!signal.aborted) onProgress([...groups], true);
  return groups;
}
