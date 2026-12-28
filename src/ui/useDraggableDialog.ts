import { useEffect, type RefObject } from "react";

// Lets people move a dialog by its title bar, and put it back where it opened
// with a double-click on it. The offset lives in the CSS
// `translate` property, which composes with the dialog's own `transform`
// open animation, and is dropped when the dialog closes, so every dialog
// opens centered again. Controls in the title bar (Close) keep their clicks.
const INTERACTIVE = "button, input, select, textarea, a[href], [role='button'], [contenteditable='true']";
// Room kept between a dragged dialog and the window edges.
const MARGIN = 8;
// Pointer capture and a prevented pointerdown make native dblclick unreliable
// across engines, so two presses close in time and space count as one.
const DOUBLE_PRESS_MS = 400;
const DOUBLE_PRESS_PX = 6;
// The way back after a double-click, on the dialogs' own easing.
const RETURN: KeyframeAnimationOptions = { duration: 280, easing: "cubic-bezier(0.2, 0.8, 0.2, 1)" };

interface Offset { x: number; y: number }

// The offset on one axis that keeps [start, end] inside the window; a dialog
// larger than the window on that axis stays where it was centered.
function clampAxis(value: number, start: number, end: number, size: number): number {
  const low = MARGIN - start;
  const high = size - MARGIN - end;
  return low <= high ? Math.min(Math.max(value, low), high) : 0;
}

export function useDraggableDialog(open: boolean, dialog: RefObject<HTMLElement>, handleSelector = ".modal-head") {
  useEffect(() => {
    const element = dialog.current;
    const handle = element?.querySelector<HTMLElement>(handleSelector);
    if (!open || !element || !handle) return;
    let offset: Offset = { x: 0, y: 0 };
    let drag: { pointerId: number; startX: number; startY: number; from: Offset } | null = null;
    let lastPress: { time: number; x: number; y: number } | null = null;
    const nearLastPress = (event: PointerEvent) => !!lastPress &&
      Math.abs(event.clientX - lastPress.x) <= DOUBLE_PRESS_PX && Math.abs(event.clientY - lastPress.y) <= DOUBLE_PRESS_PX;

    let returning: Animation | null = null;

    // Slides the dialog back to where it opened.
    const goBack = () => {
      if (!offset.x && !offset.y) return;
      const from = element.style.translate;
      offset = { x: 0, y: 0 };
      element.style.translate = "";
      if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
      const animation = element.animate([{ translate: from }, { translate: "0px 0px" }], RETURN);
      animation.onfinish = () => { if (returning === animation) returning = null; };
      returning = animation;
    };
    // A dialog caught on its way back stays under the pointer.
    const catchReturning = () => {
      if (!returning) return;
      const seen = element.getBoundingClientRect();
      returning.cancel();
      returning = null;
      const home = element.getBoundingClientRect();
      offset = { x: seen.left - home.left, y: seen.top - home.top };
      element.style.translate = `${offset.x}px ${offset.y}px`;
    };

    const place = (next: Offset) => {
      // Where the dialog would sit with no offset, so the bounds stay right
      // however far it has been moved already.
      const rect = element.getBoundingClientRect();
      const left = rect.left - offset.x;
      const top = rect.top - offset.y;
      offset = {
        x: clampAxis(next.x, left, left + rect.width, window.innerWidth),
        y: clampAxis(next.y, top, top + rect.height, window.innerHeight),
      };
      element.style.translate = offset.x || offset.y ? `${offset.x}px ${offset.y}px` : "";
    };

    const onPointerDown = (event: PointerEvent) => {
      if (event.button !== 0 || !event.isPrimary) return;
      if (event.target instanceof Element && event.target.closest(INTERACTIVE)) return;
      // No text selection, and no mousedown reaching the backdrop's close-on-click.
      event.preventDefault();
      const now = performance.now();
      if (lastPress && now - lastPress.time <= DOUBLE_PRESS_MS && nearLastPress(event)) {
        lastPress = null;
        goBack();
        return;
      }
      lastPress = { time: now, x: event.clientX, y: event.clientY };
      catchReturning();
      handle.setPointerCapture(event.pointerId);
      drag = { pointerId: event.pointerId, startX: event.clientX, startY: event.clientY, from: offset };
      element.classList.add("is-dragging");
    };
    const onPointerMove = (event: PointerEvent) => {
      if (!drag || event.pointerId !== drag.pointerId) return;
      // A press that moved the dialog is not half of a double-click.
      if (!nearLastPress(event)) lastPress = null;
      place({ x: drag.from.x + event.clientX - drag.startX, y: drag.from.y + event.clientY - drag.startY });
    };
    const onPointerEnd = (event: PointerEvent) => {
      if (!drag || event.pointerId !== drag.pointerId) return;
      drag = null;
      element.classList.remove("is-dragging");
      if (handle.hasPointerCapture(event.pointerId)) handle.releasePointerCapture(event.pointerId);
    };
    // A smaller window or a dialog that grew (a longer settings page) must
    // not leave part of it off screen.
    const keepInside = () => { if (offset.x || offset.y) place(offset); };
    const resizes = new ResizeObserver(keepInside);
    resizes.observe(element);

    handle.addEventListener("pointerdown", onPointerDown);
    handle.addEventListener("pointermove", onPointerMove);
    handle.addEventListener("pointerup", onPointerEnd);
    handle.addEventListener("pointercancel", onPointerEnd);
    window.addEventListener("resize", keepInside);
    return () => {
      handle.removeEventListener("pointerdown", onPointerDown);
      handle.removeEventListener("pointermove", onPointerMove);
      handle.removeEventListener("pointerup", onPointerEnd);
      handle.removeEventListener("pointercancel", onPointerEnd);
      window.removeEventListener("resize", keepInside);
      resizes.disconnect();
      returning?.cancel();
      element.classList.remove("is-dragging");
      element.style.translate = "";
    };
  }, [open, dialog, handleSelector]);
}
