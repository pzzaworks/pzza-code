import { useEffect } from "react";

// A line to show in a tile's editor, asked for from outside it (a path clicked
// in the terminal). It waits here until the panel, which may only now be
// loading, takes it.
interface EditorLine { path: string; line: number }
const waiting = new Map<string, EditorLine>();
const panels = new Map<string, () => void>();

export function requestEditorLine(tileId: string, path: string, line: number): void {
  waiting.set(tileId, { path, line });
  panels.get(tileId)?.();
}

/** Calls `show` with each line asked for in this tile's editor. `show` must be stable. */
export function useEditorLine(tileId: string, show: (path: string, line: number) => void): void {
  useEffect(() => {
    const take = () => {
      const next = waiting.get(tileId);
      waiting.delete(tileId);
      if (next) show(next.path, next.line);
    };
    panels.set(tileId, take);
    take();
    return () => { if (panels.get(tileId) === take) panels.delete(tileId); };
  }, [tileId, show]);
}
