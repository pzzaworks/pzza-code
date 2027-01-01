import { editsLabel } from "../gitEdits";
import type { GitEdits } from "../serverApi";
import "./EditsCount.css";

/** A folder's uncommitted work: "+53 −6 2 new". */
export function EditsCount({ edits }: { edits: GitEdits | null | undefined }) {
  const { added, removed, rest } = editsLabel(edits);
  return <span className="edits-count">
    {added ? <span className="edits-added">{added}</span> : null}
    {removed ? <span className="edits-removed">{removed}</span> : null}
    {rest ? <span className="edits-rest">{rest}</span> : null}
  </span>;
}
