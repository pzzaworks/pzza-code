import { useCallback, useEffect, useRef, useState, type CSSProperties } from "react";
import { createPortal } from "react-dom";
import { Check, Ellipsis, type LucideIcon } from "lucide-react";
import { useExclusiveMenu } from "../ui/menuBus";
import { moveInMenu, useMenuFocus } from "../ui/menuKeyboard";

/** A header button that can move into the tile's overflow menu when the header is too narrow for it. */
export interface TileMenuEntry {
  label: string;
  icon: LucideIcon;
  /** `anchor`: the overflow button, for an action that opens a panel beside its button. */
  onSelect: (anchor: DOMRect) => void;
  disabled?: boolean;
  /** A toggle that is on (Code open, maximized): shown with a check. */
  on?: boolean;
}

const EDGE = 8;
const WIDTH = 232;

// The panel's position: under the button, right-aligned with it, kept inside the window.
function panelStyle(anchor: DOMRect): CSSProperties {
  const left = Math.max(EDGE, Math.min(anchor.right - WIDTH, window.innerWidth - WIDTH - EDGE));
  return { position: "fixed", top: anchor.bottom + 4, left, right: "auto", width: WIDTH };
}

/**
 * The "…" button of a tile header: the header buttons that did not fit, as a
 * menu. It is placed before its first frame (from the button, at click time),
 * so it never shows up in a corner and jumps.
 */
export function TileOverflowMenu({ tileId, entries }: { tileId: string; entries: TileMenuEntry[] }) {
  const [anchor, setAnchor] = useState<DOMRect | null>(null);
  const button = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const close = useCallback(() => setAnchor(null), []);
  useExclusiveMenu(`tile-overflow:${tileId}`, anchor !== null, close);
  useMenuFocus(anchor !== null, panel);

  useEffect(() => {
    if (!anchor) return;
    const onDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (button.current?.contains(target) || panel.current?.contains(target)) return;
      close();
    };
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") close(); };
    document.addEventListener("mousedown", onDown, true);
    document.addEventListener("keydown", onKey);
    window.addEventListener("resize", close);
    return () => {
      document.removeEventListener("mousedown", onDown, true);
      document.removeEventListener("keydown", onKey);
      window.removeEventListener("resize", close);
    };
  }, [anchor, close]);

  return <>
    <button ref={button} type="button" className={`tile-btn ${anchor ? "tile-btn-on" : ""}`} title="More" aria-label="More actions" aria-haspopup="menu" aria-expanded={anchor !== null}
      onMouseDown={(event) => event.stopPropagation()}
      onClick={(event) => {
        event.stopPropagation();
        setAnchor((current) => (current ? null : button.current?.getBoundingClientRect() ?? null));
      }}>
      <Ellipsis size={14} />
    </button>
    {anchor ? createPortal(
      <div ref={panel} className="menu tile-overflow-menu" role="menu" aria-label="More actions" tabIndex={-1} style={panelStyle(anchor)} onKeyDown={moveInMenu} onMouseDown={(event) => event.stopPropagation()}>
        {entries.map(({ label, icon: Icon, onSelect, disabled, on }) => (
          <button key={label} type="button" className="menu-item" role={on === undefined ? "menuitem" : "menuitemcheckbox"} aria-checked={on} disabled={disabled}
            onClick={(event) => {
              event.stopPropagation();
              const at = anchor;
              close();
              onSelect(at);
            }}>
            <Icon size={15} aria-hidden="true" />
            <span className="tile-overflow-label">{label}</span>
            {on ? <Check size={14} className="tile-overflow-check" aria-hidden="true" /> : null}
          </button>
        ))}
      </div>,
      document.body,
    ) : null}
  </>;
}
