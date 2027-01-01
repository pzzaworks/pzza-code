import type { CSSProperties, ReactNode } from "react";
import { GitBranch } from "lucide-react";
import "../ui/WorkGlyph.css";

// Where the work goes: a line from the base branch to every agent that will
// start, each ending at the row that picks the agent. A row is LANE high.

const LANE = 44;
const WIDTH = 112;

export function TaskLanes({ from, lanes, steps = false, children }: {
  from: string;
  /** How many start side by side. A chain is one line, into its first step. */
  lanes: number;
  steps?: boolean;
  children: ReactNode;
}) {
  const height = Math.max(1, lanes) * LANE;
  const middle = height / 2;
  const delay = (index: number): CSSProperties & Record<"--i", number> => ({ "--i": index % 6 });
  const paths = Array.from({ length: lanes }, (_, index) => {
    const y = index * LANE + LANE / 2;
    return `M2 ${middle}C${WIDTH * 0.55} ${middle} ${WIDTH * 0.4} ${y} ${WIDTH - 6} ${y}`;
  });
  return (
    <div className={`task-lanes ${steps ? "has-steps" : ""}`}>
      <div className="task-lanes-art" style={{ height }} aria-hidden="true">
        <span className="task-lanes-from"><GitBranch size={13} /><span>{from}</span></span>
        <svg className="work-glyph is-parallel" width={WIDTH} height={height} viewBox={`0 0 ${WIDTH} ${height}`} fill="none" stroke="currentColor" strokeLinecap="round">
          {paths.map((path) => <path key={path} className="glyph-track" d={path} />)}
          {paths.map((path, index) => (
            <g key={path} className="glyph-line" style={delay(index)}>
              <path className="glyph-trail" d={path} pathLength={1} />
              <path className="glyph-head" d={path} pathLength={1} />
            </g>
          ))}
        </svg>
      </div>
      <div className="task-lanes-rows">{children}</div>
    </div>
  );
}
