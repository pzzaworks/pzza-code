// Keyboard-shortcut helpers. Workspaces switch with Alt/Option + number, tiles
// activate with Cmd + number on macOS and Ctrl + number elsewhere. We key off KeyboardEvent.code ("Digit1"...) not
// .key, because Option+number on macOS yields special characters, not digits.

export const IS_MAC =
  typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);

// Short labels shown on the buttons.
export const ALT_LABEL = IS_MAC ? "⌥" : "Alt";
// The modifier that activates a tile by number: Command on macOS, where Control
// belongs to the shell, and Ctrl elsewhere.
export const TILE_LABEL = IS_MAC ? "⌘" : "Ctrl";
export const NEW_SESSION_SHORTCUT = { label: IS_MAC ? "⌘N" : "Ctrl N", keys: IS_MAC ? "Meta+N" : "Control+N" };
export const NEW_WORKSPACE_SHORTCUT = { label: IS_MAC ? "⇧⌘N" : "Ctrl Shift N", keys: IS_MAC ? "Meta+Shift+N" : "Control+Shift+N" };

export function newItemShortcut(event: KeyboardEvent): "session" | "workspace" | null {
  const modifier = IS_MAC ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
  if (!modifier || event.altKey || event.code !== "KeyN" || event.isComposing) return null;
  return event.shiftKey ? "workspace" : "session";
}

export const COMMAND_PALETTE_SHORTCUT = { label: IS_MAC ? "⌘K" : "Ctrl K", keys: IS_MAC ? "Meta+K" : "Control+K" };

// Cmd+K opens the command palette everywhere on macOS: Cmd never reaches a
// shell. Off macOS Ctrl+K is the shell's kill-line, so a focused terminal keeps it.
export function commandPaletteShortcut(event: KeyboardEvent): boolean {
  const modifier = IS_MAC ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
  if (!modifier || event.altKey || event.shiftKey || event.code !== "KeyK" || event.isComposing) return false;
  return IS_MAC || !(event.target instanceof Element && event.target.closest(".xterm"));
}

// Pretty badge text for a given number, e.g. "⌥1" on macOS or "Alt 1" elsewhere.
export const altBadge = (n: number) => (IS_MAC ? `${ALT_LABEL}${n}` : `${ALT_LABEL} ${n}`);
export const tileBadge = (n: number) => (IS_MAC ? `${TILE_LABEL}${n}` : `${TILE_LABEL} ${n}`);

/** True for the bare tile modifier: Command on macOS, Ctrl elsewhere, nothing else held. */
export function isTileModifier(event: KeyboardEvent): boolean {
  const modifier = IS_MAC ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
  return modifier && !event.altKey && !event.shiftKey;
}

/** Whether a dialog covers the app now. Settings stays mounted, hidden, once some of its pages were open. */
export function dialogOnScreen(): boolean {
  return [...document.querySelectorAll('[aria-modal="true"]')].some((dialog) => !dialog.closest("[hidden]"));
}

// Returns the 0-9 digit from a KeyboardEvent's physical code, or null.
export function digitFromCode(code: string): number | null {
  const m = /^Digit([0-9])$/.exec(code);
  return m ? Number(m[1]) : null;
}

export const SEARCH_TERMINALS_SHORTCUT = { label: IS_MAC ? "⇧⌘F" : "Ctrl Shift F", keys: IS_MAC ? "Meta+Shift+F" : "Control+Shift+F" };

// Whether an event target sits in a code editor that has a folder open (an
// editor still asking for one has no file list under its toolbar).
export function inCodeEditorFolder(target: EventTarget | null): boolean {
  return target instanceof Element && !!target.closest(".tile-code")?.querySelector(":scope > .code-split");
}

// Cmd+Shift+F (Ctrl+Shift+F elsewhere) searches every terminal's scrollback,
// from anywhere but a code editor, where it searches the editor's folder
// instead: plain Cmd/Ctrl+F stays the focused terminal's or editor's find.
export function searchTerminalsShortcut(event: KeyboardEvent): boolean {
  const modifier = IS_MAC ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
  if (inCodeEditorFolder(event.target)) return false;
  return modifier && event.shiftKey && !event.altKey && event.code === "KeyF" && !event.isComposing;
}

export const TILE_PART_SHORTCUT = { label: IS_MAC ? "⌘E" : "Ctrl Shift E", keys: IS_MAC ? "Meta+E" : "Control+Shift+E" };

// Cmd+E goes between a tile's terminal and the rest of the tile. Off macOS
// Ctrl+E is the shell's end of line, so it takes Shift as well.
export function tilePartShortcut(event: KeyboardEvent): boolean {
  const held = IS_MAC ? event.metaKey && !event.ctrlKey && !event.shiftKey : event.ctrlKey && !event.metaKey && event.shiftKey;
  return held && !event.altKey && event.code === "KeyE" && !event.isComposing;
}

export const TASKS_SHORTCUT = { label: IS_MAC ? "⇧⌘T" : "Ctrl Shift T", keys: IS_MAC ? "Meta+Shift+T" : "Control+Shift+T" };

export const BOTS_SHORTCUT = { label: IS_MAC ? "⇧⌘B" : "Ctrl Shift B", keys: IS_MAC ? "Meta+Shift+B" : "Control+Shift+B" };

// Cmd+Shift+T shows or hides Tasks and Cmd+Shift+B Bots, from anywhere on
// macOS. Off macOS Ctrl+Shift reaches terminal programs, so a focused
// terminal keeps the keys.
function windowShortcut(event: KeyboardEvent, code: string): boolean {
  const modifier = IS_MAC ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
  if (!modifier || !event.shiftKey || event.altKey || event.code !== code || event.isComposing) return false;
  return IS_MAC || !(event.target instanceof Element && event.target.closest(".xterm"));
}
export const tasksShortcut = (event: KeyboardEvent): boolean => windowShortcut(event, "KeyT");
export const botsShortcut = (event: KeyboardEvent): boolean => windowShortcut(event, "KeyB");
