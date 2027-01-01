import type { CSSProperties } from "react";

const EDGE = 12;

/** Where a panel of a tile's status bar opens: above its button, left-aligned with it and kept inside the window. */
export function stripPanelStyle(anchor: DOMRect, width: number): CSSProperties {
  const left = Math.max(EDGE, Math.min(anchor.left, window.innerWidth - width - EDGE));
  return { position: "fixed", top: "auto", right: "auto", left, bottom: window.innerHeight - anchor.top + 6, width, maxWidth: `calc(100vw - ${2 * EDGE}px)`, maxHeight: Math.max(160, anchor.top - 2 * EDGE) };
}
