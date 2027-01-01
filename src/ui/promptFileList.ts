export interface FoundFile { name: string; file?: File; path?: string }
/** One attached file: its bytes, its path on this device, or both. */
export interface PromptFile extends FoundFile { key: number; preview?: string }

export const PROMPT_FILES_MAX = 8;
let last = 0;

/** A pasted picture can come without an ending, which agents tell a picture by. */
function withEnding(name: string, file: File | undefined): string {
  const kind = /^image\/(png|jpeg|gif|webp|bmp)$/.exec(file?.type ?? "")?.[1];
  return !kind || /\.[a-z0-9]+$/i.test(name) ? name : `${name}.${kind === "jpeg" ? "jpg" : kind}`;
}

/** A name no other attached file has, in any case: screenshots all arrive as "image.png". */
function freeName(name: string, taken: ReadonlySet<string>): string {
  const dot = name.lastIndexOf(".");
  const [stem, ending] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ""];
  let free = name;
  for (let count = 2; taken.has(free.toLowerCase()); count += 1) free = `${stem}-${count}${ending}`;
  return free;
}

/** The list with what was found added to it; a path that is in it already stays once. */
export function addFiles(files: readonly PromptFile[], found: readonly FoundFile[]): PromptFile[] {
  const next = [...files];
  for (const { file, path, name } of found) {
    if (path && next.some((item) => item.path === path)) continue;
    const free = freeName(withEnding(name, file), new Set(next.map((item) => item.name.toLowerCase())));
    next.push({ key: (last += 1), name: free, ...(path ? { path } : {}), ...(file ? { file: free === file.name ? file : new File([file], free, { type: file.type }) } : {}) });
  }
  if (next.length > PROMPT_FILES_MAX) throw new Error(`Attach at most ${PROMPT_FILES_MAX} files.`);
  return next;
}

/** A sent prompt taken apart again: its words, and the paths of its files. */
export function splitAttached(prompt: string): { words: string; paths: string[] } {
  const found = /(?:^|\n\n)Attached files?:\n((?:\/[^\n]+(?:\n|$))+)$/.exec(prompt);
  return found ? { words: prompt.slice(0, found.index), paths: found[1].trim().split("\n") } : { words: prompt, paths: [] };
}

/** The prompt with the files that go with it, each path on a line of its own. */
export function attachedPrompt(prompt: string, paths: readonly string[]): string {
  if (!paths.length) return prompt;
  const words = prompt.trim();
  return `${words ? `${words}\n\n` : ""}Attached ${paths.length === 1 ? "file" : "files"}:\n${paths.join("\n")}`;
}
