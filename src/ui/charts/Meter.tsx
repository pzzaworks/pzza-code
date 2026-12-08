import { memo, type ReactNode } from "react";
import { clampPercent, toneFor } from "./chartMath";
import "./charts.css";

interface Props {
  /** 0..100; null while unknown (an empty track). */
  value: number | null;
  /** Accessible name, e.g. "Memory used". */
  label: string;
  /** Shown above the track on the left; the label is used when absent and `compact` is off. */
  title?: ReactNode;
  /** Shown above the track on the right, e.g. "6.2 of 16 GB". */
  valueText?: ReactNode;
  warn?: number;
  danger?: number;
  /** A bare track (no text row), for rails and table cells. */
  compact?: boolean;
  className?: string;
}

/** A horizontal usage bar that turns warning and danger colored past its marks. */
export const Meter = memo(function Meter({ value, label, title, valueText, warn = 75, danger = 90, compact = false, className = "" }: Props) {
  const percent = clampPercent(value);
  const tone = toneFor(value, warn, danger);
  return <div className={`chart-meter chart-tone-${tone} ${compact ? "is-compact" : ""} ${className}`}
    role="meter" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={value === null ? undefined : Math.round(percent)}
    aria-valuetext={value === null ? "Unknown" : `${Math.round(percent)}%`}>
    {compact ? null : <div className="chart-meter-row">
      <span className="chart-meter-title">{title ?? label}</span>
      {valueText !== undefined ? <span className="chart-meter-value">{valueText}</span> : null}
    </div>}
    <div className="chart-meter-track"><div className="chart-meter-fill" style={{ width: `${percent}%` }} /></div>
  </div>;
});
