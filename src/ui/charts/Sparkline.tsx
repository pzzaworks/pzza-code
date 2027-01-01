import { memo, useId, useMemo, useState, type PointerEvent } from "react";
import { segmentsOf, smoothPath, type ChartTone } from "./chartMath";
import "./charts.css";

interface Props {
  values: readonly (number | null)[];
  /** Read by screen readers and shown nowhere else, e.g. "CPU, last 3 minutes". */
  label: string;
  /** The most slots on the x axis. A short history takes fewer and draws closer as it grows, so the chart is full from its first seconds. */
  capacity?: number;
  /** Fixed domain (0..100 for percentages); without max the domain follows the data. */
  min?: number;
  max?: number;
  /** The smallest top of an automatic domain, so a quiet series stays flat instead of filling the chart. */
  floor?: number;
  height?: number;
  tone?: ChartTone;
  /** Fills the area under the line. */
  area?: boolean;
  /** Formats the value under the pointer; without it the chart has no hover readout. */
  format?: (value: number) => string;
  className?: string;
}

const WIDTH = 300;
const HEIGHT = 100;
const TOP = 6;
/** Slots a chart with a capacity starts with; the values fill them from the right. */
const SLOTS_FROM = 8;

/**
 * A small time-series chart: a smooth line with an optional soft area, gaps
 * where samples are missing, and a crosshair readout on hover. The SVG
 * stretches to its box (no measuring), so it costs one path per render.
 */
export const Sparkline = memo(function Sparkline({ values, label, capacity, min = 0, max, floor = 1, height = 40, tone = "accent", area = true, format, className = "" }: Props) {
  const gradient = useId();
  const slots = Math.max(capacity === undefined ? 2 : Math.min(capacity, SLOTS_FROM), values.length, 2);
  const offset = slots - values.length;
  const geometry = useMemo(() => {
    let top = max;
    if (top === undefined) {
      top = floor;
      for (const value of values) if (value !== null && Number.isFinite(value) && value > top) top = value;
    }
    const span = top - min || 1;
    const x = (index: number) => ((index + offset) / (slots - 1)) * WIDTH;
    const y = (value: number) => TOP + (1 - Math.min(1, Math.max(0, (value - min) / span))) * (HEIGHT - TOP);
    const segments = segmentsOf(values, (value, index) => ({ x: x(index), y: y(value) }));
    const lines = segments.map(smoothPath);
    const areas = segments.map((points, index) => points.length > 1
      ? `${lines[index]}L${points[points.length - 1].x},${HEIGHT}L${points[0].x},${HEIGHT}Z`
      : "");
    return { lines, areas };
  }, [values, slots, offset, min, max, floor]);

  const [hover, setHover] = useState<number | null>(null);
  const track = (event: PointerEvent<HTMLDivElement>) => {
    if (!format) return;
    const box = event.currentTarget.getBoundingClientRect();
    const slot = Math.round(((event.clientX - box.left) / Math.max(1, box.width)) * (slots - 1));
    const index = slot - offset;
    setHover(index >= 0 && index < values.length ? index : null);
  };
  const hovered = hover !== null && hover < values.length ? values[hover] : null;
  const left = hover !== null ? ((hover + offset) / (slots - 1)) * 100 : 0;

  return <div className={`chart-spark chart-tone-${tone} ${className}`} style={{ height }} onPointerMove={format ? track : undefined} onPointerLeave={format ? () => setHover(null) : undefined}>
    <svg viewBox={`0 0 ${WIDTH} ${HEIGHT}`} preserveAspectRatio="none" role="img" aria-label={label} focusable="false">
      {area ? <defs>
        <linearGradient id={gradient} x1="0" x2="0" y1="0" y2="1">
          <stop offset="0%" stopColor="currentColor" stopOpacity="0.22" />
          <stop offset="100%" stopColor="currentColor" stopOpacity="0.02" />
        </linearGradient>
      </defs> : null}
      {area ? geometry.areas.map((path, index) => path ? <path key={`a${index}`} d={path} fill={`url(#${gradient})`} stroke="none" /> : null) : null}
      {geometry.lines.map((path, index) => <path key={`l${index}`} d={path} className="chart-spark-line" vectorEffect="non-scaling-stroke" />)}
    </svg>
    {hover !== null && hovered !== null && format ? <>
      <span className="chart-spark-cross" style={{ left: `${left}%` }} aria-hidden="true" />
      <span className={`chart-spark-readout ${left > 60 ? "is-left" : ""}`} style={{ left: `${left}%` }} aria-hidden="true">{format(hovered)}</span>
    </> : null}
  </div>;
});
