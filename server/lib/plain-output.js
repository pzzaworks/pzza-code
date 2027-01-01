// Program output as plain text, for places that are not a terminal.

// CSI, OSC and the other string sequences, a charset choice such as tput's
// "ESC ( B", and the two-character ones. An unfinished string ends at its line.
const ESCAPES = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b\n]*(?:\x07|\x1b\\)?|[PX^_][^\x1b]*\x1b\\|[ -/]+[0-~]|[0-Z\\^-~])/g;

/** `text` without terminal escape sequences; other control characters stay. */
export const stripEscapes = (text) => text.replace(ESCAPES, "");

// What a line shows once it was rewritten in place. By position, not by a
// pattern: a search that tries every start of a long line takes seconds.
const lastRewrite = (line) => {
  const end = line.replace(/\r+$/, "");
  return end.slice(end.lastIndexOf("\r") + 1);
};

/** `text` as a terminal would leave it: a line rewritten in place (a progress bar) keeps its last state, and no control characters but newline and tab. */
export const plainOutput = (text) => stripEscapes(text)
  .split("\n").map(lastRewrite).join("\n")
  .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
