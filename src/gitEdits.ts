import type { GitEdits } from "./serverApi";

// A folder's uncommitted work in the few words a tile's footer and its header
// row have room for: the lines added and removed, and how many files are new.

const short = new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 });
const many = (count: number, one: string) => `${count.toLocaleString("en")} ${one}${count === 1 ? "" : "s"}`;

export interface EditsLabel { added: string | null; removed: string | null; rest: string | null }

/** Lines when they were read, else how many files; `rest` is what the lines do not cover. */
export function editsLabel(edits: GitEdits | null | undefined): EditsLabel {
  // A device whose agent does not count yet only says that there is something.
  if (!edits) return { added: null, removed: null, rest: "Changes" };
  const fresh = edits.fresh ? `${short.format(edits.fresh)} new` : null;
  if (edits.more) return { added: null, removed: null, rest: `${short.format(edits.changed + edits.fresh)}+ files` };
  // Without lines (a wide change, a binary, a moved file) the files themselves count.
  if (!edits.added && !edits.removed) return { added: null, removed: null, rest: edits.changed ? `${short.format(edits.changed + edits.fresh)} changed` : fresh };
  return { added: edits.added ? `+${short.format(edits.added)}` : null, removed: edits.removed ? `−${short.format(edits.removed)}` : null, rest: fresh };
}

/** The same in full, for a tooltip or a screen reader. */
export function editsSentence(edits: GitEdits | null | undefined): string {
  if (!edits) return "uncommitted changes";
  if (edits.more) return `${(edits.changed + edits.fresh).toLocaleString("en")} or more uncommitted files`;
  const lines = edits.added || edits.removed ? ` (${many(edits.added ?? 0, "line")} added, ${(edits.removed ?? 0).toLocaleString("en")} removed)` : "";
  const files = [edits.changed ? `${many(edits.changed, "changed file")}${lines}` : "", edits.fresh ? many(edits.fresh, "new file") : ""].filter(Boolean);
  return `${files.join(", ")}, not committed`;
}
