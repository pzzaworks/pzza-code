import { useStore } from "./store";
import { addImportedSnapshots, currentWorkspaceSnapshot, useWorkspaceSnapshots } from "./workspaceSnapshots";
import { exportWorkspaces, parseWorkspaces, uniqueName, type TransferWorkspace } from "../workspaceTransfer";

/**
 * Every workspace as text to import on another machine. Its sessions as they
 * are now go first as a snapshot, then the ones saved by hand; auto-saved
 * snapshots stay behind, as the first one is newer.
 */
export function exportAllWorkspaces(): string {
  const { workspaces, workspaceColumns } = useStore.getState();
  const { snapshots } = useWorkspaceSnapshots.getState();
  return exportWorkspaces(workspaces.map((workspace): TransferWorkspace => {
    const current = currentWorkspaceSnapshot(workspace.id, "Exported sessions");
    return {
      name: workspace.name, icon: workspace.icon, color: workspace.color, hidden: workspace.hidden, columns: workspaceColumns[workspace.id],
      snapshots: [...(current ? [current] : []), ...snapshots.filter((snapshot) => !snapshot.auto && snapshot.workspaceId === workspace.id)],
    };
  }));
}

export interface ImportResult { workspaces: string[]; snapshots: number; leftOut: number }

/**
 * Adds exported workspaces next to the ones here (a name in use gets a
 * number) with their snapshots. Starts nothing. Throws when the text is not
 * an export.
 */
export function importAllWorkspaces(text: string): ImportResult {
  const parsed = parseWorkspaces(text, () => crypto.randomUUID(), Date.now());
  const taken = new Set(useStore.getState().workspaces.map((workspace) => workspace.name));
  const named = parsed.map((workspace) => {
    const name = uniqueName(workspace.name, taken);
    taken.add(name);
    return { ...workspace, name };
  });
  const ids = useStore.getState().importWorkspaces(named);
  const snapshots = named.flatMap((workspace, index) => workspace.snapshots.map((snapshot) => ({ ...snapshot, workspaceId: ids[index] })));
  const leftOut = addImportedSnapshots(snapshots);
  return { workspaces: named.map((workspace) => workspace.name), snapshots: snapshots.length - leftOut, leftOut };
}
