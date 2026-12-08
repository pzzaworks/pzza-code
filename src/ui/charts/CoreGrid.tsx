import { memo } from "react";
import { clampPercent, toneFor } from "./chartMath";
import "./charts.css";

interface Props {
  /** 0..100 per logical core; null while unknown. */
  cores: readonly (number | null)[];
  warn?: number;
  danger?: number;
  label?: string;
}

/** One mini bar per logical core, like btop's core view, colored by load. */
export const CoreGrid = memo(function CoreGrid({ cores, warn = 75, danger = 90, label = "CPU cores" }: Props) {
  if (!cores.length) return null;
  return <div className="chart-cores" role="list" aria-label={label}>
    {cores.map((value, index) => {
      const percent = clampPercent(value);
      const text = value === null ? "Unknown" : `${Math.round(percent)}%`;
      return <div key={index} role="listitem" className={`chart-core chart-tone-${toneFor(value, warn, danger)}`} title={`Core ${index + 1}: ${text}`} aria-label={`Core ${index + 1}, ${text}`}>
        <span className="chart-core-bar"><span className="chart-core-fill" style={{ height: `${percent}%` }} /></span>
        <span className="chart-core-index" aria-hidden="true">{index + 1}</span>
      </div>;
    })}
  </div>;
});
