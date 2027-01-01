// Which files a search covers, from a list like "src, *.ts, !*.test.ts":
// names, paths and patterns separated by commas, "!" leaving files out. One
// without a slash fits a file or folder of that name anywhere, one with a
// slash starts at the searched folder, and a folder covers all that is in it.
// "*" and "?" stay within a name, "**" stands for any folders. Case is ignored.

// Whether `items` fit `pattern`, where `isStar` marks the entry that stands for
// any run of items. Only the last star is ever tried again, so a pattern full
// of stars takes no longer than its length times the items'.
function fits(pattern, items, isStar, same) {
  let at = 0;
  let star = -1;
  let from = 0;
  for (let index = 0; index < items.length;) {
    if (at < pattern.length && isStar(pattern[at])) { star = at++; from = index; }
    else if (at < pattern.length && same(pattern[at], items[index])) { at++; index++; }
    else if (star >= 0) { at = star + 1; index = ++from; }
    else return false;
  }
  while (at < pattern.length && isStar(pattern[at])) at++;
  return at === pattern.length;
}

const nameFits = (pattern, name) => fits(pattern, name, (sign) => sign === "*", (sign, letter) => sign === "?" || sign === letter);
const pathFits = (pattern, parts) => fits(pattern, parts, (part) => part === "**", nameFits);

// macOS may hand out a name with its accents apart from their letters.
const plain = (text) => text.normalize("NFC").toLowerCase();

function parsePattern(text) {
  const anchored = text.replace(/\/+$/, "").includes("/");
  const parts = plain(text).split("/").filter((part) => part && part !== ".");
  if (!parts.length) return null;
  // "src/" is a folder only, "src" also a file of that name.
  return [...(anchored ? [] : ["**"]), ...parts, ...(text.endsWith("/") ? ["*"] : []), "**"];
}

/** A test for paths relative to the searched folder; null when `text` names nothing. */
export function pathFilter(text) {
  const only = [];
  const without = [];
  for (const entry of text.split(",")) {
    const trimmed = entry.trim();
    const leaveOut = trimmed.startsWith("!");
    const pattern = parsePattern(leaveOut ? trimmed.slice(1).trim() : trimmed);
    if (pattern) (leaveOut ? without : only).push(pattern);
  }
  if (!only.length && !without.length) return null;
  return (path) => {
    const parts = plain(path).split("/");
    return (!only.length || only.some((pattern) => pathFits(pattern, parts))) && !without.some((pattern) => pathFits(pattern, parts));
  };
}
