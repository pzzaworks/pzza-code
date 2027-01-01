import type { ReactNode } from "react";
import type { LucideIcon } from "lucide-react";

/** A tool that opens a page (Tasks, Bots) or a dialog: an icon button in the top bar, with a count when something waits. */
export function WindowButton({ icon: Icon, name, label = name, badge, shortcut, open, dialog = false, tourId, onWarm, onClick }: {
  icon: LucideIcon; name: string;
  /** The name with what waits there, for the tooltip. */
  label?: string;
  badge?: ReactNode; shortcut?: { label: string; keys: string }; open: boolean; dialog?: boolean; tourId?: string; onWarm?: () => void; onClick: () => void;
}) {
  const title = shortcut ? `${label} (${shortcut.label})` : label;
  return (
    <div className="menu-wrap" data-tour={tourId} onPointerEnter={onWarm} onFocus={onWarm}>
        <button type="button" className={`icon-btn ${open ? "icon-btn-on" : ""}`} title={title} aria-label={title} aria-haspopup={dialog ? "dialog" : undefined} aria-expanded={dialog ? open : undefined} aria-pressed={dialog ? undefined : open} onClick={onClick}>
          <span className="toolbar-icon-anchor">
            <Icon size={16} strokeWidth={1.9} aria-hidden="true" />
            {badge != null ? <span className="corner-badge" aria-hidden="true">{badge}</span> : null}
          </span>
        </button>
    </div>
  );
}
