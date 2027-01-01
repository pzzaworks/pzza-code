// A press on the empty area behind a dialog or an open list closes it, and the
// keyboard goes back to what had it. The browser would then move the focus to
// that empty area, which leaves typing nowhere, so that press keeps the focus.
const BACKDROPS = [".modal-backdrop", ".layout-pop-backdrop", ".cselect-backdrop", ".app-context-backdrop"].join(", ");

export function keepFocusOnBackdropPress(): void {
  document.addEventListener("mousedown", (event) => {
    if (event.target instanceof Element && event.target.matches(BACKDROPS)) event.preventDefault();
  }, true);
}
