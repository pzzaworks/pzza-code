import { exportSnapshot, importSnapshot, type WorkspaceSnapshot } from "./workspaceSnapshots";

// Workspaces as a file or text to carry to another machine: each one's name,
// look, columns and snapshots. Its sessions travel as a snapshot, so nothing
// starts on import; restoring that snapshot brings them up. No terminal
// output, credentials or local ids are included. Pure, so it can be tested
// without the app store; state/workspaceTransfer.ts reads and applies it.

const FORMAT = "pzzacode.workspaces";
const MAX_IMPORT_LENGTH = 8 * 1024 * 1024;
export const MAX_IMPORT_WORKSPACES = 50;
const COLOR = /^#[0-9a-f]{6}$/i;
// Snapshots are validated with the workspace they belong to, which does not exist yet.
const PENDING_WORKSPACE = "pending";
const ICON = /^[A-Za-z0-9:_-]{1,64}$/;

export interface TransferWorkspace {
  name: string;
  icon?: string;
  color?: string;
  hidden?: boolean;
  columns?: number;
  /** Their workspaceId is PENDING_WORKSPACE until the workspace they come with is added. */
  snapshots: WorkspaceSnapshot[];
}

export function exportWorkspaces(workspaces: readonly TransferWorkspace[]): string {
  return JSON.stringify({
    format: FORMAT, version: 1,
    workspaces: workspaces.map(({ name, icon, color, hidden, columns, snapshots }) => ({
      name, ...(icon ? { icon } : {}), ...(color ? { color } : {}), ...(hidden ? { hidden: true } : {}), ...(columns !== undefined ? { columns } : {}),
      snapshots: snapshots.map((snapshot) => JSON.parse(exportSnapshot(snapshot)) as unknown),
    })),
  }, null, 2);
}

/** Reads exported workspaces; throws when the text is not one. Entries that do not fit are dropped, never repaired. */
export function parseWorkspaces(text: string, newId: () => string, now: number): TransferWorkspace[] {
  if (text.length > MAX_IMPORT_LENGTH) throw new Error("That file is too large.");
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    value = null;
  }
  const file = value && typeof value === "object" ? value as Record<string, unknown> : {};
  if (file.format === "pzzacode.workspace-snapshot") throw new Error("This is a single snapshot. Add it to a workspace under Snapshots.");
  if (file.format !== FORMAT || file.version !== 1 || !Array.isArray(file.workspaces)) throw new Error("These are not workspaces exported from PzzaCode.");
  const workspaces = file.workspaces.slice(0, MAX_IMPORT_WORKSPACES).flatMap((entry: unknown): TransferWorkspace[] => {
    if (!entry || typeof entry !== "object") return [];
    const row = entry as Record<string, unknown>;
    const name = typeof row.name === "string" ? row.name.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, 80) : "";
    if (!name) return [];
    const snapshots = (Array.isArray(row.snapshots) ? row.snapshots : []).flatMap((snapshot: unknown) => {
      try {
        return [importSnapshot(JSON.stringify(snapshot), PENDING_WORKSPACE, newId(), now)];
      } catch {
        return [];
      }
    });
    return [{
      name,
      ...(typeof row.icon === "string" && ICON.test(row.icon) ? { icon: row.icon } : {}),
      ...(typeof row.color === "string" && COLOR.test(row.color) ? { color: row.color } : {}),
      ...(row.hidden === true ? { hidden: true } : {}),
      ...(typeof row.columns === "number" && Number.isInteger(row.columns) && row.columns >= 0 && row.columns <= 12 ? { columns: row.columns } : {}),
      snapshots,
    }];
  });
  if (!workspaces.length) throw new Error("That file has no workspaces in it.");
  return workspaces;
}

/** `name`, or "name 2", "name 3"… when one of `taken` already uses it. */
export function uniqueName(name: string, taken: ReadonlySet<string>): string {
  if (!taken.has(name)) return name;
  for (let index = 2; ; index++) if (!taken.has(`${name} ${index}`)) return `${name} ${index}`;
}
