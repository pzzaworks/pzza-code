/** Scrolls the grid until the tile shows; a tile that is not on it stays where it is. */
export function scrollToTile(id: string): void {
  const element = document.querySelector(`[data-tile-id="${CSS.escape(id)}"]`);
  const canvas = element?.closest(".canvas");
  if (!(element instanceof HTMLElement) || !canvas || !element.getClientRects().length) return;
  // Vertical only, measured from the layout box: the grid always fits the
  // canvas width, and a tile still gliding to its new place (a transform)
  // made scrollIntoView shift the whole canvas sideways. A tile taller than
  // the canvas aligns its top, so its header stays in view.
  // offsetTop is in the canvas's scroll coordinates (the canvas is the
  // tile's offset parent), so transforms never enter the math.
  const padding = parseFloat(getComputedStyle(canvas).paddingTop) || 0;
  let top = 0;
  for (let node: Element | null = element; node && node !== canvas; node = node instanceof HTMLElement ? node.offsetParent : null) {
    if (node instanceof HTMLElement) top += node.offsetTop;
  }
  const height = element.offsetHeight;
  const view = canvas.clientHeight;
  if (top >= canvas.scrollTop && top + height <= canvas.scrollTop + view) return;
  const target = height > view - padding * 2 ? top - padding : top - (view - height) / 2;
  canvas.scrollTo({ top: Math.max(0, target), behavior: "smooth" });
}
