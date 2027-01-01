type KeyPress = Pick<KeyboardEvent, "key" | "altKey" | "ctrlKey" | "metaKey" | "shiftKey" | "isComposing">;

// Cmd with an editing key, as every Mac text field has it: the line's start,
// its end, and delete back to its start, in the keys shells and agents read.
const MAC_LINE_KEYS: Readonly<Record<string, string>> = { ArrowLeft: "\x01", ArrowRight: "\x05", Backspace: "\x15" };

// Escape and Enter in one: a new line in an agent's input box.
export const NEW_LINE = "\x1b\r";

/** Whether input ends by handing its line to the program, as Enter does. */
export const submitsLine = (text: string): boolean => text.endsWith("\r") && !text.endsWith(NEW_LINE);

/**
 * What a key press sends where the terminal's own answer is not what people
 * expect; undefined leaves the key to the terminal. Shift+Enter reaches a
 * program as a plain Enter, so an agent would send a half-written prompt:
 * agents take Escape and Enter as a new line.
 */
export function terminalKey(event: KeyPress, { mac, agentRunning }: { mac: boolean; agentRunning: () => boolean }): string | undefined {
  if (event.isComposing || event.altKey || event.ctrlKey) return undefined;
  if (event.key === "Enter" && event.shiftKey && !event.metaKey) return agentRunning() ? NEW_LINE : undefined;
  if (mac && event.metaKey && !event.shiftKey && Object.hasOwn(MAC_LINE_KEYS, event.key)) return MAC_LINE_KEYS[event.key];
  return undefined;
}

/**
 * Clipboard text as it may be typed into a program: no control characters but
 * tabs and line breaks. A copied page can hide the sequence that ends a paste,
 * and what follows it would then run as if it had been typed.
 */
export function pasteableText(text: string): string {
  return text.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g, "");
}
