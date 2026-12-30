import type { ReactNode } from "react";
import type { LucideIcon } from "lucide-react";

/** A top bar tool that opens a window (Tasks, Bots): the icon buttons' look, with a count at its corner when something waits. */
export function WindowButton({ icon: Icon, label, badge, open, tourId, onWarm, onClick }: {
  icon: LucideIcon; label: string; badge?: ReactNode; open: boolean; tourId?: string; onWarm?: () => void; onClick: () => void;
}) {
  return (
    <div className="menu-wrap" data-tour={tourId} onPointerEnter={onWarm} onFocus={onWarm}>
      <button type="button" className={`icon-btn ${open ? "icon-btn-on" : ""}`} title={label} aria-label={label} aria-haspopup="dialog" aria-expanded={open} onClick={onClick}>
        <span className="toolbar-icon-anchor">
          <Icon size={16} strokeWidth={1.9} aria-hidden="true" />
          {badge != null ? <span className="corner-badge" aria-hidden="true">{badge}</span> : null}
        </span>
      </button>
    </div>
  );
}
