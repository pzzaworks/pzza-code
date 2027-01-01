import { useId, useLayoutEffect, useRef, type ComponentType, type RefObject } from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";
import { IconButton } from "./IconButton";
import { useDraggableDialog } from "./useDraggableDialog";

interface Props {
  open: boolean;
  onClose: () => void;
  title: string;
  icon?: ComponentType<{ size?: number | string; className?: string }>;
  size?: "sm" | "md" | "lg" | "xl";
  children: React.ReactNode;
  pending?: boolean;
  initialFocusRef?: RefObject<HTMLElement>;
  role?: "dialog" | "alertdialog";
  describedBy?: string;
  className?: string;
  /** For a dialog that reaches into its own content. */
  dialogRef?: RefObject<HTMLDivElement>;
  /** Closed, what is inside stays mounted, out of sight. */
  keepMounted?: boolean;
}

const layers: HTMLElement[] = [];
const topLayer = () => [...layers].reverse().find(element => element.getAttribute("role") === "alertdialog") ?? layers[layers.length - 1];
const focusSelector = 'button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), a[href], summary, [tabindex]:not([tabindex="-1"])';
// What a closed section folds away still has a size; only its summary shows.
const folded = (element: HTMLElement) => {
  const section = element.closest("details:not([open])");
  return section !== null && !(element.parentElement === section && element.matches("summary"));
};
const visible = (element: HTMLElement) => !element.closest('[hidden], [inert]') && !folded(element) && element.getClientRects().length > 0;

// Where the keyboard goes when a dialog closes: back to what had it, or, when
// that is a tile the dialog moved on from (it opened a session), to the new one.
// What is gone by then (the menu the dialog was opened from) leaves it to the
// dialog below or, with none, to the active tile.
const keyboardHome = (previous: HTMLElement): HTMLElement => {
  if (!previous.isConnected) return topLayer() ?? document.querySelector<HTMLElement>(".tile-active .xterm-helper-textarea") ?? previous;
  const tile = previous.closest(".tile");
  return (tile && !tile.classList.contains("tile-active") && document.querySelector<HTMLElement>(".tile-active .xterm-helper-textarea")) || previous;
};

export function useModalFocus(open: boolean, dialog: RefObject<HTMLElement>, onClose: () => void, pending = false, initialFocusRef?: RefObject<HTMLElement>) {
  const latest = useRef({ onClose, pending });
  latest.current = { onClose, pending };
  // What had the keyboard before the dialog. Read while it renders: a field with
  // autoFocus already has it by the time the effect below runs.
  const before = useRef<{ open: boolean; focus: HTMLElement | null }>({ open: false, focus: null });
  if (open && !before.current.open) before.current = { open, focus: document.activeElement instanceof HTMLElement ? document.activeElement : null };
  if (!open) before.current.open = false;
  useLayoutEffect(() => {
    const element = dialog.current;
    if (!open || !element) return;
    const previous = before.current.focus;
    layers.push(element);
    const backdrop = element.parentElement;
    if (backdrop) backdrop.style.zIndex = String((element.getAttribute("role") === "alertdialog" ? 1000 : 400) + layers.length);
    const topmost = () => topLayer() === element;
    // The dialog itself when it names nothing: the first control is its close
    // button, and nobody opens a window to press that.
    const focusFirst = () => {
      const wanted = initialFocusRef?.current;
      (wanted && visible(wanted) ? wanted : element).focus({ preventScroll: true });
    };
    if (!element.contains(document.activeElement) || initialFocusRef?.current) focusFirst();
    // What last had the keyboard in the dialog: a list or menu opened over it
    // gives it back there.
    let home = document.activeElement instanceof HTMLElement && element.contains(document.activeElement) ? document.activeElement : null;
    // Lists and the right-click menu are portaled above their owning dialog; the
    // last one is on top. Keep them usable, but never allow a background select
    // into a confirmation's focus scope.
    const floating = element.getAttribute("role") === "alertdialog" ? ".app-context-backdrop" : ".cselect-backdrop, .app-context-backdrop";
    const selectPortal = () => [...document.querySelectorAll<HTMLElement>(floating)].reverse()
      .find(portal => visible(portal) && !!(element.compareDocumentPosition(portal) & Node.DOCUMENT_POSITION_FOLLOWING)) ?? null;
    const onFocus = (event: FocusEvent) => {
      if (event.target instanceof HTMLElement && element.contains(event.target)) { home = event.target; return; }
      if (!topmost() || !(event.target instanceof Node) || selectPortal()?.contains(event.target)) return;
      focusFirst();
    };
    const onKey = (event: KeyboardEvent) => {
      if (!topmost()) return;
      if (event.key === "Escape") {
        // A search field with text clears it first (its own handler), as the Select list does.
        if (event.target instanceof HTMLInputElement && event.target.type === "search" && event.target.value && element.contains(event.target)) return;
        // An inline edit (data-own-escape) cancels itself on Escape instead of closing the dialog.
        if (event.target instanceof HTMLElement && event.target.dataset.ownEscape !== undefined && element.contains(event.target)) return;
        const select = selectPortal();
        // A list with a search typed in clears it first (Select handles that key).
        const search = select?.querySelector("input");
        if (search instanceof HTMLInputElement && search.value && select?.contains(document.activeElement)) return;
        event.preventDefault();
        event.stopImmediatePropagation();
        if (select) {
          select.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
          if (home?.isConnected && visible(home)) home.focus({ preventScroll: true });
          else focusFirst();
          return;
        }
        if (!latest.current.pending) latest.current.onClose();
      } else if (event.key === "Tab") {
        const scope = selectPortal() ?? element;
        const targets = [...scope.querySelectorAll<HTMLElement>(focusSelector)].filter((target) => target.tabIndex >= 0 && visible(target));
        const first = targets[0];
        const last = targets[targets.length - 1];
        const active = document.activeElement;
        if (!first || !scope.contains(active) || (event.shiftKey ? active === first || active === element : active === last)) {
          event.preventDefault();
          (event.shiftKey ? last ?? element : first ?? element).focus();
        }
      }
    };
    window.addEventListener("keydown", onKey, true);
    document.addEventListener("focusin", onFocus);
    return () => {
      const wasTop = topmost();
      const index = layers.indexOf(element);
      if (index >= 0) layers.splice(index, 1);
      window.removeEventListener("keydown", onKey, true);
      document.removeEventListener("focusin", onFocus);
      const back = previous && keyboardHome(previous);
      if (!wasTop || !back?.isConnected || !visible(back)) return;
      back.focus({ preventScroll: true });
    };
  }, [open, dialog, initialFocusRef]);
}

export function Modal({ open, onClose, title, icon: Icon, size = "md", children, pending = false, initialFocusRef, role = "dialog", describedBy, className = "", dialogRef, keepMounted = false }: Props) {
  const own = useRef<HTMLDivElement>(null);
  const dialog = dialogRef ?? own;
  const titleId = useId();
  useModalFocus(open, dialog, onClose, pending, initialFocusRef);
  useDraggableDialog(open, dialog);
  if (!open && !keepMounted) return null;
  const close = () => { if (!pending && topLayer() === dialog.current) onClose(); };
  return createPortal(
    <div className={`modal-backdrop pzza-portal ${role === "alertdialog" ? "confirmation-backdrop" : ""}`} hidden={!open} onMouseDown={event => { if (event.target === event.currentTarget) close(); }}>
      <div className={`modal modal-${size} ${className}`} ref={dialog} tabIndex={-1} role={role} aria-modal="true" aria-labelledby={titleId} aria-describedby={describedBy} aria-busy={pending || undefined} onMouseDown={event => event.stopPropagation()}>
        <div className="modal-head">
          <span className="modal-title" id={titleId}>{Icon ? <Icon size={15} className="modal-title-icon" /> : null}{title}</span>
          <IconButton icon={X} onClick={close} disabled={pending} title="Close" size={15} />
        </div>
        <div className="modal-body">{children}</div>
      </div>
    </div>, document.body,
  );
}
