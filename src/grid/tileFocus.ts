import { useEffect, type RefObject } from "react";
import { dialogOnScreen, tilePartShortcut } from "../shortcuts";
import { useStore } from "../state/store";
import { focusTileTerminal } from "../terminal/broadcast";

// A terminal keeps every key it is given, Tab too, so the keyboard needs a way
// out of it: to the editor or page beside it, or else to its tile's buttons.

const CONTROLS = "button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), a[href], [tabindex]:not([tabindex='-1'])";

function focusFirst(box: Element | null, selector: string): boolean {
  const target = [...(box?.querySelectorAll<HTMLElement>(selector) ?? [])].find((element) => element.checkVisibility({ visibilityProperty: true }));
  target?.focus();
  return target !== undefined;
}

/** The keyboard's place beside the terminal: the open file, a page's address, or the panel's first control. */
const focusPanel = (tile: Element): boolean => {
  const panel = tile.querySelector(".tile-code");
  return focusFirst(panel, ".cm-content") || focusFirst(panel, ".tile-page-address input") || focusFirst(panel, CONTROLS);
};

/** Moves the keyboard between the active tile's terminal and the rest of the tile; from anywhere else, to the terminal. */
export function switchTilePart(grid: Element, tileId: string): boolean {
  const tile = grid.querySelector(`[data-tile-id="${CSS.escape(tileId)}"]`);
  if (!tile) return false;
  const inTerminal = !!document.activeElement?.closest(".xterm") && tile.contains(document.activeElement);
  if (inTerminal) return focusPanel(tile) || focusFirst(tile, ".tile-btn");
  // A tile that only holds a file has no terminal.
  return focusTileTerminal(tileId) || focusPanel(tile);
}

/** The same inside a panel with a terminal of its own, Quick Chat: between its terminal and its buttons. Null when the keyboard is not in one. */
function switchPanelPart(): boolean | null {
  const panel = document.activeElement?.closest(".menu-panel");
  if (!panel?.querySelector(".xterm")) return null;
  return document.activeElement?.closest(".xterm") ? focusFirst(panel, CONTROLS) : focusFirst(panel, ".xterm-helper-textarea");
}

export function useTilePartShortcut(grid: RefObject<HTMLElement | null>): void {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (!tilePartShortcut(event) || dialogOnScreen()) return;
      const { activeId } = useStore.getState();
      if (!(switchPanelPart() ?? (!!activeId && !!grid.current && switchTilePart(grid.current, activeId)))) return;
      event.preventDefault();
      event.stopPropagation();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [grid]);
}
