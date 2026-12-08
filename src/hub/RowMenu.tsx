import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type RefObject } from "react";
import type { LucideIcon } from "lucide-react";

// A small actions menu for a table row (process signals, container actions).
// It renders inside the hub, positioned against `within`, so it stays in the
// dialog's focus scope and never sits behind a glass layer. Opacity-only
// entrance (see .menu in global.css). Escape closes the menu, not the hub.

export interface RowMenuItem {
  id: string;
  label: string;
  icon?: LucideIcon;
  danger?: boolean;
  disabled?: boolean;
  /** A short second line, e.g. the signal name. */
  hint?: string;
}

export interface RowMenuAnchor { key: string; rect: DOMRect; trigger: HTMLElement }

const GAP = 4;
const EDGE = 8;

export function RowMenu({ anchor, within, items, label, onPick, onClose }: {
  anchor: RowMenuAnchor;
  within: RefObject<HTMLElement>;
  items: readonly RowMenuItem[];
  label: string;
  onPick: (id: string) => void;
  onClose: () => void;
}) {
  const menu = useRef<HTMLDivElement>(null);
  const [place, setPlace] = useState<{ top: number; left: number } | null>(null);

  useLayoutEffect(() => {
    const box = within.current?.getBoundingClientRect();
    const own = menu.current;
    if (!box || !own) return;
    const width = own.offsetWidth;
    const height = own.offsetHeight;
    const below = anchor.rect.bottom + GAP + height <= box.bottom - EDGE;
    const top = below ? anchor.rect.bottom + GAP - box.top : Math.max(EDGE, anchor.rect.top - GAP - height - box.top);
    const left = Math.min(Math.max(EDGE, anchor.rect.right - width - box.left), box.width - width - EDGE);
    setPlace({ top, left });
    own.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus({ preventScroll: true });
  }, [anchor, within]);

  useEffect(() => {
    // The trigger toggles the menu itself on click.
    const outside = (event: MouseEvent) => { if (!(event.target instanceof Node) || !(menu.current?.contains(event.target) || anchor.trigger.contains(event.target))) onClose(); };
    const scrolled = (event: Event) => { if (!(event.target instanceof Node) || !menu.current?.contains(event.target)) onClose(); };
    document.addEventListener("mousedown", outside, true);
    document.addEventListener("scroll", scrolled, true);
    return () => { document.removeEventListener("mousedown", outside, true); document.removeEventListener("scroll", scrolled, true); };
  }, [onClose, anchor]);

  const onKey = (event: KeyboardEvent<HTMLDivElement>) => {
    const buttons = [...(menu.current?.querySelectorAll<HTMLButtonElement>("button:not(:disabled)") ?? [])];
    const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
    if (event.key === "Escape" || event.key === "Tab") { event.preventDefault(); onClose(); anchor.trigger.focus({ preventScroll: true }); return; }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const next = event.key === "ArrowDown" ? (index + 1) % buttons.length : (index - 1 + buttons.length) % buttons.length;
      buttons[next]?.focus();
    }
    if (event.key === "Home" || event.key === "End") { event.preventDefault(); buttons[event.key === "Home" ? 0 : buttons.length - 1]?.focus(); }
  };

  return <div ref={menu} className="dh-rowmenu" role="menu" aria-label={label} onKeyDown={onKey}
    style={place ? { top: place.top, left: place.left } : { visibility: "hidden", top: 0, left: 0 }}>
    {items.map(item => <button key={item.id} type="button" role="menuitem" data-own-escape="" disabled={item.disabled}
      className={`dh-rowmenu-item ${item.danger ? "is-danger" : ""}`} onClick={() => { anchor.trigger.focus({ preventScroll: true }); onPick(item.id); }}>
      {item.icon ? <item.icon size={14} strokeWidth={1.9} aria-hidden="true" /> : null}
      <span>{item.label}</span>
      {item.hint ? <span className="dh-rowmenu-hint">{item.hint}</span> : null}
    </button>)}
  </div>;
}
