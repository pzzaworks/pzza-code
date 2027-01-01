import { useEffect, type KeyboardEvent, type RefObject } from "react";

/**
 * An open menu takes the keyboard and gives it back, unless what was picked took
 * it. A click leaves no button focused on the Mac: then the active session has it.
 */
export function useMenuFocus(open: boolean, menu: RefObject<HTMLElement>): void {
  useEffect(() => {
    if (!open) return;
    const before = document.activeElement;
    menu.current?.focus({ preventScroll: true });
    return () => {
      if (document.activeElement && document.activeElement !== document.body) return;
      const home = before instanceof HTMLElement && before !== document.body && before.isConnected ? before : document.querySelector<HTMLElement>(".tile-active .xterm-helper-textarea");
      home?.focus({ preventScroll: true });
    };
  }, [open, menu]);
}

/** Arrow keys, Home and End move between a menu's buttons. */
export function moveInMenu(event: KeyboardEvent<HTMLElement>): void {
  if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
  event.preventDefault();
  const items = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>("button:not(:disabled)"));
  const index = items.findIndex((item) => item === document.activeElement);
  const next = event.key === "Home" ? 0 : event.key === "End" ? items.length - 1
    : event.key === "ArrowUp" ? (index <= 0 ? items.length - 1 : index - 1) : (index + 1) % items.length;
  items[next]?.focus();
}

/** Arrow keys, Home and End choose between the tabs or options of a strip, where Tab reaches only the chosen one. */
export function chooseWithArrows(event: KeyboardEvent<HTMLElement>): void {
  const items = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>("[role=tab], [role=radio]"));
  const index = items.findIndex((item) => item.getAttribute("aria-selected") === "true" || item.getAttribute("aria-checked") === "true");
  const next = event.key === "ArrowRight" ? (index + 1) % items.length
    : event.key === "ArrowLeft" ? (index <= 0 ? items.length - 1 : index - 1)
    : event.key === "Home" ? 0 : event.key === "End" ? items.length - 1 : null;
  if (next === null || !items[next]) return;
  event.preventDefault();
  items[next].click();
  items[next].focus();
}
