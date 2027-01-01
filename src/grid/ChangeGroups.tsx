import { Fragment, useMemo, useState, type KeyboardEvent, type ReactNode } from "react";
import { changeGroups, type ChangeKind } from "./changeOrder";

const TITLES: Record<Exclude<ChangeKind, "code">, string> = { tests: "Tests", generated: "Lock files and generated" };
const FOLDED_KEY = "pzza.changes.folded";

function savedFolds(): ReadonlySet<string> {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(FOLDED_KEY) ?? "null");
    if (Array.isArray(saved)) return new Set(saved.filter((kind): kind is string => typeof kind === "string"));
  } catch { /* the default below */ }
  return new Set(["generated"]);
}

/**
 * Changed files in reading order (changeOrder.ts): code first, then tests and
 * what tools wrote, each under a heading that folds. A change of one kind is a
 * plain list. What you fold stays folded; the file on screen is always shown.
 */
export function ChangeGroups<T extends { path: string; status: string }>({ files, isOpen, children }: { files: readonly T[]; isOpen: (file: T) => boolean; children: (file: T) => ReactNode }) {
  const groups = useMemo(() => changeGroups(files), [files]);
  const [folded, setFolded] = useState(savedFolds);
  const fold = (kind: ChangeKind, on: boolean) => {
    const next = new Set(folded);
    if (on) next.add(kind); else next.delete(kind);
    setFolded(next);
    try { localStorage.setItem(FOLDED_KEY, JSON.stringify([...next])); } catch { /* not remembered */ }
  };
  return <>{groups.map(({ kind, files: own }) => {
    if (kind === "code" || groups.length === 1) return <Fragment key={kind}>{own.map(children)}</Fragment>;
    const open = !folded.has(kind);
    return <div key={kind} className="change-group" role="group" aria-label={TITLES[kind]}>
      <button type="button" className="change-group-head" aria-expanded={open} onMouseDown={(event) => event.stopPropagation()} onClick={() => fold(kind, open)}>
        {TITLES[kind]}<span>{own.length}</span>
      </button>
      {(open ? own : own.filter(isOpen)).map(children)}
    </div>;
  })}</>;
}

/** Up and Down go through the files on screen and open each, across the headings. */
export function walkChanges(event: KeyboardEvent<HTMLElement>, row: string): void {
  if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
  const rows = [...event.currentTarget.querySelectorAll<HTMLButtonElement>(row)];
  const at = rows.findIndex((entry) => entry === document.activeElement);
  if (at < 0) return;
  event.preventDefault();
  const next = rows[at + (event.key === "ArrowDown" ? 1 : -1)];
  if (next) { next.focus(); next.click(); }
}
