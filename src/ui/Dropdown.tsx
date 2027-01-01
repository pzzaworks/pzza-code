import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { motion } from "framer-motion";
import { Loader2, type LucideIcon } from "lucide-react";
import { IconButton } from "./IconButton";
import { useDelayedLoading } from "./useDelayedLoading";
import { useExclusiveMenu } from "./menuBus";
import { registerAppControlMenu } from "../appControlRuntime";
import { focusTileTerminal } from "../terminal/broadcast";
import { useStore } from "../state/store";

interface Props {
  icon: LucideIcon;
  title: string;
  label?: string;
  // Live info shown beside the icon (a count, a meter). When null the trigger
  // stays a plain icon button. badgeLabel is its tooltip and accessible name.
  badge?: ReactNode;
  // A small count pinned to the icon's top-right corner, like an app icon badge.
  cornerBadge?: ReactNode;
  badgeLabel?: string;
  accent?: boolean;
  width?: number;
  keepMounted?: boolean;
  preload?: boolean;
  loading?: boolean;
  panelClassName?: string;
  align?: "start" | "end";
  compact?: boolean;
  shortcut?: { label: string; keys: string };
  controlId?: string;
  tourId?: string;
  onOpen?: () => void;
  /** Called when the trigger is pointed at or focused, before any click: time to fetch what the panel shows. */
  onWarm?: () => void;
  controlledOpen?: boolean;
  /** The page this tool leads to is on screen. */
  lit?: boolean;
  onOpenChange?: (open: boolean) => void;
  children: ReactNode | ((close: () => void, open: boolean) => ReactNode);
}

// A tool's button that opens an anchored dropdown panel under it. Handles
// open/close, click-outside and animation.
/** Sent when a panel opens while its button is folded into the narrow top bar's Tools card: the card has to open with it. */
export const SHOW_TOOLS_EVENT = "pzza:show-tools";

export function Dropdown({ icon: Icon, title, label, badge, cornerBadge, badgeLabel, accent, width = 300, keepMounted = false, preload = false, loading = false, panelClassName = "", align = "start", compact = false, shortcut, onOpen, onWarm, controlledOpen, lit = false, onOpenChange, controlId, tourId, children }: Props) {
  const [internalOpen, setInternalOpen] = useState(false);
  const open = controlledOpen ?? internalOpen;
  const setOpen = useCallback((value: boolean) => { setInternalOpen(value); onOpenChange?.(value); }, [onOpenChange]);
  const [visited, setVisited] = useState(false);
  const showSpinner = useDelayedLoading(loading);
  const ref = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const [leftOffset, setLeftOffset] = useState(0);
  const close = useCallback(() => setOpen(false), [setOpen]);

  // What had the keyboard gets it back when the panel leaves with it. Read
  // while rendering, before a field of the panel takes the focus.
  const before = useRef<Element | null>(null);
  const wasOpen = useRef(false);
  if (open && !wasOpen.current) before.current = document.activeElement;
  wasOpen.current = open;
  const escaped = useRef(false);
  useEffect(() => {
    if (!open) return;
    escaped.current = false;
    const panel = panelRef.current;
    return () => {
      const focused = document.activeElement;
      if (focused && focused !== document.body && !panel?.contains(focused)) return;
      const back = before.current;
      if (back instanceof HTMLElement && back !== document.body && back.isConnected && !panel?.contains(back)) back.focus({ preventScroll: true });
      else if (escaped.current) { const { activeId } = useStore.getState(); if (activeId) focusTileTerminal(activeId); }
    };
  }, [open]);

  useExclusiveMenu(title, open, close);
  useEffect(() => {
    if (!controlId) return;
    return registerAppControlMenu(controlId, value => { if (value) { setVisited(true); onOpen?.(); } setOpen(value); });
  }, [controlId, onOpen, setOpen]);

  // An open panel never moves on screen. Its left edge is chosen once when it
  // opens and then held, even when the trigger changes width underneath it (a
  // chip showing or hiding its value shifts a right-aligned trigger). It only
  // shifts if the window becomes too narrow to contain it. The offset is written
  // straight to the DOM inside the observer callback, which runs before paint,
  // so there is never a frame at a stale position.
  const pinnedLeft = useRef<number | null>(null);
  const reposition = useRef<(() => void) | null>(null);
  useLayoutEffect(() => {
    if (!open) { pinnedLeft.current = null; return; }
    const position = () => {
      // Not laid out yet (its card is still closed): a place read now would be pinned.
      if (!ref.current?.getClientRects().length || !panelRef.current) return;
      const anchor = ref.current.getBoundingClientRect();
      const { width: panelWidth } = panelRef.current.getBoundingClientRect();
      const desiredLeft = pinnedLeft.current ?? (align === "end" ? anchor.right - panelWidth : anchor.left);
      const left = Math.max(12, Math.min(desiredLeft, window.innerWidth - panelWidth - 12));
      pinnedLeft.current = left;
      const offset = left - anchor.left;
      panelRef.current.style.left = `${offset}px`;
      setLeftOffset(offset);
    };
    reposition.current = position;
    if (!ref.current?.getClientRects().length) window.dispatchEvent(new Event(SHOW_TOOLS_EVENT));
    position();
    const observer = new ResizeObserver(position);
    observer.observe(panelRef.current ?? document.body);
    if (ref.current) observer.observe(ref.current);
    window.addEventListener("resize", position);
    return () => { observer.disconnect(); window.removeEventListener("resize", position); };
  }, [open, width, align]);
  // A re-render (for example the trigger chip changing width) is corrected in
  // the same commit, before any frame can see the panel moved with its trigger.
  useLayoutEffect(() => { if (open) reposition.current?.(); });

  const toggle = () => {
    if (!open) onOpen?.();
    setVisited(true);
    setOpen(!open);
  };

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      const target = e.target as Element;
      // Ignore clicks inside a nested portal menu (a custom Select, etc.).
      if (target.closest?.(".pzza-portal")) return;
      if (ref.current && !ref.current.contains(target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") { escaped.current = true; setOpen(false); } };
    // Tab past the panel's end leaves it, as a click beside it does. Read once the focus has moved.
    const onTab = (e: KeyboardEvent) => {
      const focused = document.activeElement;
      if (e.key !== "Tab" || !focused || focused === document.body || focused.closest(".pzza-portal, [role='dialog']")) return;
      if (!ref.current?.contains(focused)) setOpen(false);
    };
    window.addEventListener("keyup", onTab);
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keyup", onTab);
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [open, setOpen]);

  return (
    <div className="menu-wrap" ref={ref} data-tour={tourId} onPointerEnter={onWarm} onFocus={onWarm}>
      {label ? (
        <button
          type="button"
          className={`btn ${accent ? "btn-accent" : ""} ${open ? "btn-on" : ""} dropdown-label-btn`}
          onClick={toggle}
          title={title}
          aria-expanded={open}
          aria-keyshortcuts={shortcut?.keys}
          aria-busy={loading}
        >
          {showSpinner ? <Loader2 size={15} className="async-spinner" aria-hidden="true" /> : <Icon size={15} strokeWidth={2} />}
          {label}
          {shortcut ? <kbd className="kbd" aria-hidden="true">{shortcut.label}</kbd> : null}
        </button>
      ) : badge != null || cornerBadge != null ? (
        <motion.button
          type="button"
          className={`icon-btn ${badge != null ? "toolbar-chip" : ""} ${open ? "icon-btn-on" : ""} ${accent ? "icon-btn-accent" : ""}`}
          onClick={toggle}
          title={badgeLabel ?? title}
          aria-label={badgeLabel ?? title}
          aria-expanded={open}
          aria-busy={loading}
          whileTap={{ scale: 0.92 }}
          transition={{ type: "spring", stiffness: 500, damping: 24 }}
        >
          <span className="toolbar-icon-anchor">
            {showSpinner ? <Loader2 size={16} className="async-spinner" aria-hidden="true" /> : <Icon size={16} strokeWidth={1.9} aria-hidden="true" />}
            {cornerBadge != null ? <span className="corner-badge" aria-hidden="true">{cornerBadge}</span> : null}
          </span>
          {badge != null ? <span className="toolbar-chip-info" aria-hidden="true">{badge}</span> : null}
        </motion.button>
      ) : (
        <IconButton
          icon={Icon}
          onClick={toggle}
          title={title}
          accent={accent}
          active={open || lit}
          expanded={open}
          loading={loading}
          allowWhileLoading
        />
      )}
      {open || (keepMounted && (visited || preload)) ? (
        <div ref={panelRef} tabIndex={-1} className={`menu menu-panel ${compact ? "menu-compact" : ""} ${panelClassName}`} style={{ width, maxWidth: "calc(100vw - 24px)", left: leftOffset, right: "auto", display: open ? undefined : "none" }}>
          {typeof children === "function" ? children(close, open) : children}
        </div>
      ) : null}
    </div>
  );
}
