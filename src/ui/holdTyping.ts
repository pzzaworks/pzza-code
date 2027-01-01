// What people type right after a shortcut belongs to what they opened. While
// its code still loads the terminal has the keyboard, so those keys are kept
// back and typed into the new field once it has the focus.

/** A part that never arrives must not keep the keyboard. */
const LONGEST_MS = 3000;

/** Keeps plain keys from the focused terminal; the returned function ends that, once what was opened is rendered. */
export function holdTyping(): () => void {
  let typed = "";
  let done = false;
  const keep = (event: KeyboardEvent) => {
    if (event.metaKey || event.ctrlKey || event.altKey || event.isComposing) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (event.key === "Backspace") typed = typed.slice(0, -1);
    else if (event.key.length === 1) typed += event.key;
  };
  const stop = () => {
    done = true;
    clearTimeout(limit);
    window.removeEventListener("keydown", keep, true);
  };
  const limit = setTimeout(stop, LONGEST_MS);
  window.addEventListener("keydown", keep, true);
  return () => {
    // Two frames: the surface renders in the first and has taken the focus by the second.
    requestAnimationFrame(() => requestAnimationFrame(() => {
      if (done) return;
      stop();
      const field = document.activeElement;
      const takesText = (field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement) && !field.closest(".xterm");
      if (typed && takesText) document.execCommand("insertText", false, typed);
    }));
  };
}
