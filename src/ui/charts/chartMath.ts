// Shared math for the small charts: status tones by threshold and smooth SVG
// paths. Pure functions, so every chart computes its geometry in a useMemo.

export type ChartTone = "accent" | "secondary" | "ok" | "warn" | "danger";

/** The tone of a percentage against warning and danger marks; the calm "ok" level below both. */
export function toneFor(value: number | null | undefined, warn: number, danger: number): ChartTone {
  if (value === null || value === undefined || !Number.isFinite(value)) return "ok";
  if (value >= danger) return "danger";
  if (value >= warn) return "warn";
  return "ok";
}

export const clampPercent = (value: number | null | undefined): number =>
  value === null || value === undefined || !Number.isFinite(value) ? 0 : Math.min(100, Math.max(0, value));

export interface Point { x: number; y: number }

// Monotone cubic interpolation (as d3's curveMonotoneX): smooth, but never
// overshoots between two samples, so a line at 0% never dips below its base.
function slopeBetween(h0: number, h1: number, s0: number, s1: number): number {
  const p = (s0 * h1 + s1 * h0) / (h0 + h1);
  return (Math.sign(s0) + Math.sign(s1)) * Math.min(Math.abs(s0), Math.abs(s1), 0.5 * Math.abs(p)) || 0;
}

const round = (value: number) => Math.round(value * 100) / 100;

/** A smooth path through points ordered by x; one point gives a tiny flat segment. */
export function smoothPath(points: readonly Point[]): string {
  if (!points.length) return "";
  const first = points[0];
  if (points.length === 1) return `M${round(first.x)},${round(first.y)}h0.01`;
  if (points.length === 2) return `M${round(first.x)},${round(first.y)}L${round(points[1].x)},${round(points[1].y)}`;
  const n = points.length;
  const tangents = new Array<number>(n);
  const steps: number[] = [];
  const slopes: number[] = [];
  for (let i = 0; i < n - 1; i++) {
    const h = points[i + 1].x - points[i].x || 1e-6;
    steps.push(h);
    slopes.push((points[i + 1].y - points[i].y) / h);
  }
  for (let i = 1; i < n - 1; i++) tangents[i] = slopeBetween(steps[i - 1], steps[i], slopes[i - 1], slopes[i]);
  tangents[0] = (3 * slopes[0] - tangents[1]) / 2;
  tangents[n - 1] = (3 * slopes[n - 2] - tangents[n - 2]) / 2;
  let path = `M${round(first.x)},${round(first.y)}`;
  for (let i = 0; i < n - 1; i++) {
    const a = points[i];
    const b = points[i + 1];
    const third = steps[i] / 3;
    path += `C${round(a.x + third)},${round(a.y + tangents[i] * third)},${round(b.x - third)},${round(b.y - tangents[i + 1] * third)},${round(b.x)},${round(b.y)}`;
  }
  return path;
}

/** Splits a series into runs of consecutive known values, so a null leaves a gap. */
export function segmentsOf(values: readonly (number | null)[], toPoint: (value: number, index: number) => Point): Point[][] {
  const segments: Point[][] = [];
  let current: Point[] = [];
  values.forEach((value, index) => {
    if (value === null || !Number.isFinite(value)) {
      if (current.length) segments.push(current);
      current = [];
      return;
    }
    current.push(toPoint(value, index));
  });
  if (current.length) segments.push(current);
  return segments;
}
