import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

interface TipState {
  text: string;
  x: number;
  y: number;
  flip: boolean; // show above the target instead of below
}

// One global custom tooltip for the whole app. It captures any element carrying
// a `title` (or `data-tip`), moves the text into `data-tip`, strips the native
// `title` so the browser's own tooltip never fires, and renders our own styled
// bubble. This way every button/control gets a consistent tooltip without
// touching each call site.
export function Tooltip() {
  const [tip, setTip] = useState<TipState | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>();
  const elRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    const resolve = (start: Element | null): HTMLElement | null => {
      let el = start?.closest?.("[data-tip],[title]") as HTMLElement | null;
      // Skip elements that opted out (e.g. the terminal surface).
      while (el && el.getAttribute("data-tip") === "") el = el.parentElement?.closest?.("[data-tip],[title]") as HTMLElement | null;
      // Text cut off with an ellipsis gets its full text as a tip, unless a
      // closer (or the same) element already carries its own tip.
      let node = start instanceof HTMLElement ? start : null;
      for (let depth = 0; node && node !== el && depth < TRUNCATION_DEPTH; depth++, node = node.parentElement) {
        if (node.getAttribute("data-tip") === "") break;
        if (truncatedText(node)) return node;
      }
      return el ?? null;
    };

    const show = (el: HTMLElement) => {
      const native = el.getAttribute("title");
      if (native) {
        // A name given here before goes along when the title changed (Edit, Preview).
        if (el.getAttribute("aria-label") === el.getAttribute("data-tip")) el.removeAttribute("aria-label");
        el.setAttribute("data-tip", native);
        el.removeAttribute("title"); // suppress the browser's native tooltip
        // An icon-only control was named by its title; keep that name.
        if (!el.hasAttribute("aria-label") && !el.hasAttribute("aria-labelledby") && !el.textContent?.trim()) el.setAttribute("aria-label", native);
      }
      // Truncated text is read on every hover: its content and width can change.
      const text = el.getAttribute("data-tip") || truncatedText(el);
      if (!text) return;
      clearTimeout(timer.current);
      elRef.current = el;
      timer.current = setTimeout(() => {
        if (elRef.current !== el || !el.isConnected) return;
        const r = el.getBoundingClientRect();
        const flip = r.bottom > window.innerHeight - 52;
        setTip({
          text,
          x: Math.min(Math.max(r.left + r.width / 2, 56), window.innerWidth - 56),
          y: flip ? r.top - 8 : r.bottom + 8,
          flip,
        });
      }, 340);
    };

    const hide = () => {
      clearTimeout(timer.current);
      elRef.current = null;
      setTip(null);
    };

    const onOver = (e: MouseEvent) => {
      const el = resolve(e.target as Element);
      if (el) show(el);
    };
    const onOut = (e: MouseEvent) => {
      const from = resolve(e.target as Element);
      const to = resolve(e.relatedTarget as Element);
      if (from && from !== to) hide();
    };

    document.addEventListener("mouseover", onOver);
    document.addEventListener("mouseout", onOut);
    document.addEventListener("mousedown", hide, true);
    window.addEventListener("blur", hide);
    return () => {
      document.removeEventListener("mouseover", onOver);
      document.removeEventListener("mouseout", onOut);
      document.removeEventListener("mousedown", hide, true);
      window.removeEventListener("blur", hide);
      clearTimeout(timer.current);
    };
  }, []);

  return tip ? <Bubble tip={tip} /> : null;
}

// How far up from the hovered node to look for a truncated text box.
const TRUNCATION_DEPTH = 6;
// A tip is a glance: a whole agent answer would cover the window.
const TRUNCATED_MAX = 280;

// The full text of an element whose content is visibly cut off, by a one-line
// ellipsis or a multi-line clamp; null when everything already fits.
function truncatedText(el: HTMLElement): string | null {
  const style = getComputedStyle(el);
  const clamped = style.webkitLineClamp !== "" && style.webkitLineClamp !== "none";
  const cut = (style.textOverflow === "ellipsis" && el.scrollWidth > el.clientWidth) || (clamped && el.scrollHeight > el.clientHeight);
  if (!cut) return null;
  const raw = el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement ? el.value : el.innerText;
  const text = raw.replace(/\s+/g, " ").trim();
  return text.length > TRUNCATED_MAX ? `${text.slice(0, TRUNCATED_MAX).trimEnd()}…` : text || null;
}

const EDGE = 8;

// The bubble is centered on its target, then nudged back inside the viewport
// once its real width is known, so a long tip near an edge never overflows.
function Bubble({ tip }: { tip: TipState }) {
  const ref = useRef<HTMLDivElement>(null);
  const [x, setX] = useState(tip.x);

  useLayoutEffect(() => {
    const w = ref.current?.offsetWidth ?? 0;
    const half = w / 2;
    setX(Math.min(Math.max(tip.x, EDGE + half), window.innerWidth - EDGE - half));
  }, [tip]);

  return createPortal(
    <div
      ref={ref}
      className={`pzza-tooltip ${tip.flip ? "flip" : ""}`}
      style={{ left: x, top: tip.y }}
      role="tooltip"
    >
      {tip.text}
    </div>,
    document.body,
  );
}
