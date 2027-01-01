type CompositionKey = Pick<KeyboardEvent, "key" | "keyCode" | "isComposing">;

const INPUT_METHOD_KEYS = new Set(["Enter", "Escape", "Tab", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End", "PageUp", "PageDown"]);

/**
 * Whether a key belongs to the input method (Japanese, Chinese, Korean and other
 * composed typing), which uses Enter, Escape and the arrows to choose what was
 * typed. The Mac's web view ends the composition before it reports the Enter
 * that accepted it, so `isComposing` is already false there: only the old key
 * code 229 still tells.
 */
export function inputMethodKey(event: CompositionKey): boolean {
  return INPUT_METHOD_KEYS.has(event.key) && (event.isComposing || event.keyCode === 229);
}

/**
 * Keeps those keys from the app's own shortcuts and fields, so accepting a word
 * never sends a message or saves a name half written. Terminals and the code
 * editor follow the composition themselves. Runs before any other listener.
 */
export function keepCompositionKeys(): void {
  window.addEventListener("keydown", (event) => {
    if (!inputMethodKey(event)) return;
    if (event.target instanceof Element && event.target.closest(".xterm, .cm-editor")) return;
    event.stopImmediatePropagation();
  }, true);
}
