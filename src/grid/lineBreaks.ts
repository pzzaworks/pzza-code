import { lineHunks } from "./lineDiff";

const BREAK = /\r\n?|\n/g;

/** Text with the line breaks the editor works with. */
export const normalizeLines = (text: string) => text.replace(/\r\n?/g, "\n");

/**
 * The edited text with the line breaks the file had: the editor knows only
 * "\n", and saving that over a file with Windows breaks would change every
 * line of it. Lines that stayed keep their own break, new ones get the file's
 * most common one.
 */
export function withLineBreaks(edited: string, original: string): string {
  const text = normalizeLines(edited);
  const breaks: string[] = original.match(BREAK) ?? [];
  if (!breaks.some((entry) => entry !== "\n")) return text;
  const counts = new Map<string, number>();
  for (const entry of breaks) counts.set(entry, (counts.get(entry) ?? 0) + 1);
  const [[common]] = [...counts].sort((a, b) => b[1] - a[1]);
  const hunks = counts.size > 1 ? lineHunks(normalizeLines(original), text) : null;
  if (!hunks) return text.replaceAll("\n", common);
  const lines = text.split("\n");
  const origin: number[] = [];
  let a = 0;
  for (const hunk of [...hunks, { a: [Infinity, Infinity], b: [lines.length, lines.length] }]) {
    while (origin.length < hunk.b[0]) origin.push(a++);
    // A changed line keeps the break of the line it replaces.
    for (let at = hunk.a[0]; origin.length < hunk.b[1]; at++) origin.push(at < hunk.a[1] ? at : -1);
    a = hunk.a[1];
  }
  return lines.map((line, index) => index === lines.length - 1 ? line : line + (breaks[origin[index]] ?? common)).join("");
}
