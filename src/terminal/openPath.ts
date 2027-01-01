import { invoke } from "@tauri-apps/api/core";
import { confirmEditorDiscard } from "../editorChanges";
import { requestEditorLine } from "../grid/editorLine";
import { fetchCodeFiles, fetchFileStat, type FsStat } from "../serverApi";
import { useStore } from "../state/store";
import { HAS_TAURI } from "../tauriEnv";
import { tileGitTarget } from "../tileGit";

const TIMEOUT_MS = 15000;

/** `path` under `folder`, with its "." and ".." steps taken. */
export function joinPath(folder: string, path: string): string {
  const parts: string[] = [];
  for (const part of `${folder}/${path}`.split("/")) {
    if (part === "..") parts.pop();
    else if (part && part !== ".") parts.push(part);
  }
  return `/${parts.join("/")}`;
}

/** The one file of a project whose path ends in `path`, as a tool run in a subfolder prints it. */
export function projectFile(files: readonly string[], path: string): string | null {
  const wanted = path.replace(/^(?:(?:\.{1,2}|@)\/)+/, "");
  const found = files.filter((file) => file === wanted || file.endsWith(`/${wanted}`));
  return found.length === 1 ? found[0] : null;
}

const inside = (folder: string | undefined, path: string): folder is string => !!folder && (path === folder || path.startsWith(folder === "/" ? folder : `${folder}/`));
const notFound = (error: unknown) => error instanceof Error && "status" in error && error.status === 404;

// The path as written, then without a diff's a/ or b/, then by its ending among the project's files.
async function locate(path: string, folder: string, host: string): Promise<FsStat | null> {
  const stat = (target: string) => fetchFileStat(target, host, AbortSignal.timeout(TIMEOUT_MS))
    .catch((error: unknown) => { if (notFound(error)) return null; throw error; });
  if (/^~?\//.test(path)) return stat(path);
  const plain = path.replace(/^[ab]\//, "");
  const direct = await stat(joinPath(folder, path)) ?? (plain === path ? null : await stat(joinPath(folder, plain)));
  if (direct) return direct;
  const project = await fetchCodeFiles(folder, host, AbortSignal.timeout(TIMEOUT_MS)).catch(() => null);
  const file = project && projectFile(project.files, plain);
  return project && file ? stat(joinPath(project.root, file)) : null;
}

/**
 * Opens a path printed in a tile's terminal: a file in the tile's own editor,
 * at its line, on whichever device the session runs. A folder opens in Finder
 * (in the editor for another device), and so does a file the editor may not
 * read or that `finder` asks for. Throws with what to tell the user.
 */
export async function openTerminalPath(tileId: string, host: string | undefined, { path, line }: { path: string; line?: number }, finder = false): Promise<void> {
  const local = HAS_TAURI && !host;
  const rooted = /^~?\//.test(path);
  const reveal = (target: string) => invoke<void>("reveal_path", { path: target });
  const target = tileGitTarget(tileId);
  if (!target && !rooted) throw new Error("This session's folder is not known yet.");
  // A tile without a folder of its own (a quick chat) has no editor.
  if (!target) { if (local) await reveal(path); return; }
  let found: FsStat | null;
  try {
    found = await locate(path, target.folder, target.host);
  } catch (error) {
    // Outside the home folder: Finder may still show it.
    if (local && rooted) return reveal(path);
    throw error;
  }
  if (!found) throw new Error(rooted ? `${path} does not exist.` : `${path} was not found in ${target.folder}.`);
  const folder = found.type === "dir";
  if (local && (finder || folder || found.type === "other")) return reveal(found.path);
  if (found.type === "other") throw new Error(`${path} is not a file that can be opened.`);
  const state = useStore.getState();
  const current = state.tileCode[tileId];
  const file = folder ? undefined : found.path;
  const root = [current?.root, target.folder].find((candidate) => inside(candidate, found.path)) ?? (folder ? found.path : found.path.slice(0, found.path.lastIndexOf("/")) || "/");
  if (current?.open && (current.path !== file || current.root !== root) && !await confirmEditorDiscard([tileId])) return;
  state.openTileFile(tileId, folder ? found.path : root, file);
  if (file && line) requestEditorLine(tileId, file, line);
}
