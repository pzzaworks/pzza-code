import { useRef, useState } from "react";
import { Check } from "lucide-react";
import { useStore } from "../state/store";
import { confirmAction } from "../ui/ConfirmDialog";
import { IconPicker } from "../ui/IconPicker";
import { WORKSPACE_COLORS, normalizeWorkspaces, type Workspace } from "../workspaces";
import { workspaceIcon } from "../workspaceIcons";

// What a workspace is called and looks like, edited in place; shared by the
// tab's own settings and Settings > Workspaces.

/** The workspace's icon; opens its icon and color (WorkspaceLook). */
export function WorkspaceAvatar({ workspace, open, onToggle }: { workspace: Workspace; open: boolean; onToggle: () => void }) {
  const Icon = workspaceIcon(workspace.icon);
  return <button type="button" className={`ws-chip-avatar ${open ? "on" : ""}`} style={{ color: workspace.color ?? "var(--accent)" }} onClick={onToggle}
    title="Icon & color" aria-label={`Icon and color of ${workspace.name}`} aria-expanded={open}>
    <Icon size={16} />
  </button>;
}

export function WorkspaceLook({ workspace }: { workspace: Workspace }) {
  const setIcon = useStore((s) => s.setWorkspaceIcon);
  const setColor = useStore((s) => s.setWorkspaceColor);
  return <div className="ws-picker">
    <IconPicker value={workspace.icon} onSelect={(key) => setIcon(workspace.id, key)} />
    <div className="color-grid">
      {WORKSPACE_COLORS.map((color) => <button type="button" key={color} className="color-choice" style={{ background: color }} aria-label={`Color ${color}`} aria-pressed={workspace.color === color} onClick={() => setColor(workspace.id, color)}>
        {workspace.color === color ? <Check size={13} /> : null}
      </button>)}
    </div>
  </div>;
}

/** The workspace's name; click to rename. */
export function WorkspaceName({ workspace }: { workspace: Workspace }) {
  const rename = useStore((s) => s.renameWorkspace);
  const [draft, setDraft] = useState<string | null>(null);
  // A rename ended with a key gives the keyboard back to the name.
  const byKey = useRef(false);
  if (draft === null) return <button type="button" className="ws-name" title="Rename" autoFocus={byKey.current} onClick={() => { byKey.current = false; setDraft(workspace.name); }}>{workspace.name}</button>;
  const commit = () => {
    rename(workspace.id, draft);
    setDraft(null);
  };
  return <input className="ws-name-input" aria-label="Workspace name" autoFocus data-own-escape="" value={draft} onChange={(event) => setDraft(event.target.value)}
    onFocus={(event) => event.currentTarget.select()} onBlur={commit}
    onKeyDown={(event) => {
      byKey.current = event.key === "Enter" || event.key === "Escape";
      if (event.key === "Enter") commit();
      // Escape ends the rename, not the panel or window around it.
      else if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); setDraft(null); }
    }} />;
}

/** Asks, then deletes a workspace. False when it was kept. */
export async function deleteWorkspace(id: string): Promise<boolean> {
  const { workspaces, defaultWorkspaceId } = useStore.getState();
  const workspace = workspaces.find((entry) => entry.id === id);
  const remaining = workspaces.filter((entry) => entry.id !== id);
  if (!workspace || !remaining.length) return false;
  const next = normalizeWorkspaces(remaining, defaultWorkspaceId);
  const heir = next.workspaces.find((entry) => entry.id === next.defaultWorkspaceId);
  if (!await confirmAction({
    title: "Delete workspace?", message: `Delete ${workspace.name}? Its sessions move to ${heir?.name} and keep running.`,
    note: "If it has sessions, a snapshot of it is kept in Settings > Workspaces.", confirmLabel: "Delete workspace", danger: true,
  })) return false;
  useStore.getState().removeWorkspace(id);
  return true;
}
