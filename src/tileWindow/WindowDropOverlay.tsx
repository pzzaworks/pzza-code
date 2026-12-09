import { useLayoutEffect, useState } from "react";
import { createPortal } from "react-dom";
import { PictureInPicture } from "lucide-react";
import { useStore } from "../state/store";
import { useWindowDropTarget, type WindowDropTarget } from "../tileWindows";

// In the main window, while a detached session window is dragged over it:
// where it would land, drawn above everything (the grid, its tiles and the
// animated background) so it reads at a glance. The grid gets a tint and a
// label, a workspace tab its own drop highlight and a label under it.

interface Placed { target: WindowDropTarget; box: DOMRect }

function measure(target: WindowDropTarget): DOMRect | null {
  const element = target.tab
    ? document.querySelector<HTMLElement>(`[data-ws-tab="${CSS.escape(target.workspaceId)}"]`)
    : document.querySelector<HTMLElement>(".canvas");
  return element?.getBoundingClientRect() ?? null;
}

export function WindowDropOverlay() {
  const target = useWindowDropTarget((state) => state.target);
  const workspaces = useStore((state) => state.workspaces);
  const [placed, setPlaced] = useState<Placed | null>(null);

  useLayoutEffect(() => {
    const box = target ? measure(target) : null;
    setPlaced(target && box ? { target, box } : null);
  }, [target]);

  if (!placed) return null;
  const { target: { workspaceId, tab, moves }, box } = placed;
  const name = workspaces.find((workspace) => workspace.id === workspaceId)?.name ?? "this workspace";
  const label = moves ? `Move to ${name}` : `Reattach to ${name}`;
  const pill = <span className="window-drop-label"><PictureInPicture size={14} aria-hidden="true" />{label}</span>;

  return createPortal(
    <div className="window-drop pzza-portal" aria-hidden="true">
      {tab
        // The tab itself shows the drop highlight (.ws-tab-drop); the label goes under it.
        ? <div className="window-drop-tab-label" style={{ left: box.left + box.width / 2, top: box.bottom + 8 }}>{pill}</div>
        : <div className="window-drop-plate" style={{ left: box.left + 6, top: box.top + 6, width: box.width - 12, height: box.height - 12 }}>{pill}</div>}
    </div>,
    document.body,
  );
}
