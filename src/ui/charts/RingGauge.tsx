import { memo, type ReactNode } from "react";
import { clampPercent, toneFor } from "./chartMath";
import "./charts.css";

interface Props {
  /** 0..100; null while unknown. */
  value: number | null;
  label: string;
  size?: number;
  thickness?: number;
  warn?: number;
  danger?: number;
  /** Replaces the centered percentage. */
  children?: ReactNode;
}

/** A small donut for one percentage (CPU, memory, a disk), with its value in the middle. */
export const RingGauge = memo(function RingGauge({ value, label, size = 64, thickness = 6, warn = 75, danger = 90, children }: Props) {
  const percent = clampPercent(value);
  const radius = (size - thickness) / 2;
  const circumference = 2 * Math.PI * radius;
  const tone = toneFor(value, warn, danger);
  return <div className={`chart-ring chart-tone-${tone}`} style={{ width: size, height: size }}
    role="meter" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={value === null ? undefined : Math.round(percent)}
    aria-valuetext={value === null ? "Unknown" : `${Math.round(percent)}%`}>
    <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} aria-hidden="true" focusable="false">
      <circle className="chart-ring-track" cx={size / 2} cy={size / 2} r={radius} strokeWidth={thickness} fill="none" />
      {value === null ? null : <circle className="chart-ring-fill" cx={size / 2} cy={size / 2} r={radius} strokeWidth={thickness} fill="none"
        strokeLinecap="round" strokeDasharray={`${(percent / 100) * circumference} ${circumference}`}
        transform={`rotate(-90 ${size / 2} ${size / 2})`} />}
    </svg>
    <span className="chart-ring-center" aria-hidden="true">
      {children ?? (value === null ? "-" : `${Math.round(percent)}%`)}
    </span>
  </div>;
});
