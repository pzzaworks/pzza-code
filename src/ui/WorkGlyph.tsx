import type { CSSProperties } from "react";
import "./WorkGlyph.css";

// How work spreads, played out in a small drawing: a head runs along each line
// and leaves its trail. Every line has a path length of 1, so one set of
// keyframes fits them all; the head is a dash of no length with round ends.
// With reduced motion each drawing rests on its last frame.

export type WorkShape = "one" | "parallel" | "chain" | "race" | "keep" | "fresh";

const STATIONS = "M4 14h36";
const SHAPES: Record<WorkShape, { lines: readonly string[]; stations?: readonly number[] }> = {
  one: { lines: ["M4 14h36"] },
  parallel: { lines: ["M4 5h36", "M4 14h36", "M4 23h36"] },
  // Stations at 12, 26 and 40: the stops in glyphStep* are their share of the line.
  chain: { lines: [STATIONS], stations: [12, 26, 40] },
  // The middle one arrives first; the others stop where they are and go.
  race: { lines: ["M4 14c10 0 8-9 18-9s8 9 18 9", "M4 14h36", "M4 14c10 0 8 9 18 9s8-9 18-9"] },
  keep: { lines: [STATIONS], stations: [12, 26, 40] },
  fresh: { lines: ["M4 14h6", "M20 14h6", "M36 14h6"] },
};

export function WorkGlyph({ shape }: { shape: WorkShape }) {
  const { lines, stations = [] } = SHAPES[shape];
  const nth = (index: number): CSSProperties & Record<"--i", number> => ({ "--i": index });
  return (
    <svg className={`work-glyph is-${stations.length ? "steps" : shape}`} width="46" height="28" viewBox="0 0 46 28" fill="none" stroke="currentColor" strokeLinecap="round" aria-hidden="true">
      {lines.map((line) => <path key={line} className="glyph-track" d={line} />)}
      {stations.map((x) => <circle key={x} className="glyph-stop" cx={x} cy="14" r="3" />)}
      {lines.map((line, index) => (
        <g key={line} className="glyph-line" style={nth(index)}>
          <path className="glyph-trail" d={line} pathLength={1} />
          <path className="glyph-head" d={line} pathLength={1} />
        </g>
      ))}
      {stations.map((x, index) => <circle key={x} className={`glyph-lit glyph-lit-${index}`} cx={x} cy="14" r="3.5" />)}
    </svg>
  );
}
