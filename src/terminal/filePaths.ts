// File paths in terminal text: absolute ("/Users/me/x.ts"), home-relative
// ("~/notes") and relative to the session's folder ("src/app.ts:42"), with the
// line compilers, test runners and agents put after them.

// Route folders such as [slug] and (docs) belong to a path only inside it.
const CHAR = String.raw`[\p{L}\p{N}\p{M}_@%+~.-]`;
const ROUTE = String.raw`\[[\p{L}\p{N}_.-]+\](?=[/.]|\s|$)|\([\p{L}\p{N}_.-]+\)(?=/)`;
const PART = `(?:${CHAR}|${ROUTE})+`;
const ROOTED_PART = `(?:[=,]|${CHAR}|${ROUTE})+`;
// Not preceded by text that would make it part of a word or a URL.
const PATH = new RegExp(
  `(?<![\\p{L}\\p{N}\\p{M}_:/.~@-])(?:~?/${ROOTED_PART}(?:/${ROOTED_PART})*/?|${PART}(?:/${PART})*)`, "gu");
// "file.ts:12:3", "file.ts(12,3)" and "file.ts", line 12.
const LINE = /^(?::(\d{1,7})(?::\d{1,7})?(?!\d)|\((\d{1,7})(?:,\s?\d{1,7})?\)|", line (\d{1,7})(?!\d))/;
const EXTENSION = /[^/]\.[A-Za-z][A-Za-z0-9]{0,9}$/;
const DOTFILE = /(?:^|\/)\.[A-Za-z][\w.-]+$/;
// "example.com/page.html" and "example.com:8080" are addresses.
const HOST_NAME = /^[\w-]+(?:\.[\w-]+)*\.(?:com|org|net|io|dev|app|ai|co|sh|local|test|internal)$/i;

export interface FilePath {
  /** Where it starts in the text, and its length with the line behind it. */
  index: number;
  length: number;
  path: string;
  line?: number;
}

export function filePathsIn(text: string): FilePath[] {
  const found: FilePath[] = [];
  for (const match of text.matchAll(PATH)) {
    const index = match.index ?? 0;
    // A sentence's full stop or comma is not part of the path.
    const path = match[0].replace(/[.,]+$/, "");
    const suffix = path === match[0] ? LINE.exec(text.slice(index + path.length, index + path.length + 32)) : null;
    const line = suffix ? Number(suffix[1] ?? suffix[2] ?? suffix[3]) : undefined;
    if (/^~?\//.test(path)) {
      if (path.replace(/^~/, "").length < 2) continue;
    } else {
      // A bare name counts only with a line; words with a slash ("and/or") never do.
      if (!EXTENSION.test(path) && !DOTFILE.test(path)) continue;
      if (!path.includes("/") && line === undefined) continue;
      if (HOST_NAME.test(path.split("/")[0])) continue;
    }
    found.push({ index, length: path.length + (suffix?.[0].length ?? 0), path, ...(line ? { line } : {}) });
  }
  return found;
}
