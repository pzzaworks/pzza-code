// Workspaces group sessions into tabs. The list is the user's: any workspace
// can be renamed, hidden or deleted, as long as one stays visible. The active
// workspace decides which sessions show.
export interface Workspace {
  id: string;
  name: string;
  short: string; // 2-letter mark
  icon?: string; // icon key (see workspaceIcons)
  color?: string; // accent color shown subtly on the workspace's tiles
  // Out of the tabs and out of All; its sessions keep running. Opening it
  // (search, a notification, Settings) shows its tab for as long as it is active.
  hidden?: boolean;
}

// Preset colors, for workspaces and the bots' mascots: sixteen soft ones, no two alike.
export const WORKSPACE_COLORS = [
  "#7aa2f7",
  "#9ece6a",
  "#e0af68",
  "#f7768e",
  "#bb9af7",
  "#2ac3de",
  "#ff9e64",
  "#73daca",
  "#b7c9f2",
  "#45b98a",
  "#f0da72",
  "#ffc0ae",
  "#f08fd0",
  "#f7c4ec",
  "#b5b257",
  "#a79ba6",
];

// What a first launch starts with; nothing depends on this workspace later on.
export const INITIAL_WORKSPACES: Workspace[] = [
  { id: "devbox", name: "Main", short: "M" },
];

// Pseudo-workspace: shows every visible workspace's tiles at once.
export const ALL_WORKSPACE_ID = "__all__";

// Two-letter mark from a workspace name, e.g. "Pzzaworks Devbox" -> "PD".
export function markFor(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  if (words.length >= 2) return (words[0][0] + words[1][0]).toUpperCase();
  return name.slice(0, 2).toUpperCase();
}

type TileKey = { kind?: undefined; host?: string; session?: string; name: string } | { kind: "file"; id: string };

// Workspace-assignment key for a tile: the base session name, namespaced by
// host so the same session name on two devices maps independently. Window tiles
// of a session share their base session's key; a file tile's key is its id.
// Every place that reads or writes sessionWs must use this, or tiles silently
// fall back to the default workspace.
export const wsKeyOf = (t: TileKey): string =>
  t.kind === "file" ? t.id : (t.host ? `${t.host}::` : "") + (t.session ?? t.name);

/** The store's part that decides where tiles belong. */
export interface WorkspaceState {
  workspaces: readonly Workspace[];
  // Where sessions without a workspace of their own belong, and where a
  // deleted workspace's sessions go. Always one of `workspaces`, never hidden.
  defaultWorkspaceId: string;
  sessionWs: Readonly<Record<string, string>>;
}

/** The workspace a tile belongs to. */
export const tileWorkspaceId = (state: Pick<WorkspaceState, "sessionWs" | "defaultWorkspaceId">, tile: TileKey): string =>
  state.sessionWs[wsKeyOf(tile)] ?? state.defaultWorkspaceId;

/** Whether a tile belongs in what `viewId` shows: its own workspace, or All while that workspace is not hidden. */
export function tileInWorkspace(state: WorkspaceState, viewId: string, tile: TileKey): boolean {
  const workspaceId = tileWorkspaceId(state, tile);
  return viewId === ALL_WORKSPACE_ID ? !state.workspaces.find((workspace) => workspace.id === workspaceId)?.hidden : workspaceId === viewId;
}

/** `wanted` while it is a workspace, else the default one (All, or one that was deleted). */
export const existingWorkspaceId = (state: Pick<WorkspaceState, "workspaces" | "defaultWorkspaceId">, wanted: string | undefined): string =>
  wanted !== undefined && state.workspaces.some((workspace) => workspace.id === wanted) ? wanted : state.defaultWorkspaceId;

export const visibleWorkspaces = (workspaces: readonly Workspace[]): Workspace[] => workspaces.filter((workspace) => !workspace.hidden);

/**
 * The saved list and default made consistent: at least one workspace, at
 * least one of them visible, and a visible default (the saved one while it
 * qualifies, else the first visible).
 */
export function normalizeWorkspaces(workspaces: readonly Workspace[], defaultId: string | undefined): { workspaces: Workspace[]; defaultWorkspaceId: string } {
  let list = workspaces.length ? [...workspaces] : INITIAL_WORKSPACES;
  if (list.every((workspace) => workspace.hidden)) list = list.map((workspace, index) => (index === 0 ? { ...workspace, hidden: undefined } : workspace));
  const visible = visibleWorkspaces(list);
  return { workspaces: list, defaultWorkspaceId: (visible.find((workspace) => workspace.id === defaultId) ?? visible[0]).id };
}
