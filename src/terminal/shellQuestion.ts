// Ends of a line that waits for the person at the keyboard. Kept narrow: a log
// line that only mentions a password or a question must not match.
const ASKS: readonly RegExp[] = [
  /\b(?:password|passphrase|passcode|verification code)\b.{0,120}:$/i,
  /[([]\s*(?:y(?:es)?\s*\/\s*no?|y)(?:\s*\/[^()]{1,40})?\s*[)\]]\s*[?:]?$/i,
  /\bpress (?:any key|enter|return)\b[^.]{0,60}[\s.:…]*$/i,
  /^\? \S.*(?:[:?›]|\([^()]*\))$/,
];
const MAX_LENGTH = 160;

/** The question a command-line program stopped at: the last line of its pane, or null. */
export function shellQuestion(lines: readonly string[]): string | null {
  const last = lines.filter((line) => line.trim()).at(-1)?.replace(/[\x00-\x1f\x7f-\x9f]/g, "").trim();
  if (!last || !ASKS.some((ask) => ask.test(last))) return null;
  return last.length > MAX_LENGTH ? `…${last.slice(1 - MAX_LENGTH)}` : last;
}
