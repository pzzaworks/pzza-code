/** Below 0 when `a` is the older version. */
export function compareVersions(a: string, b: string): number {
  const [left = [], right = []] = [a, b].map((version) => version.split(".").map((part) => Number.parseInt(part, 10) || 0));
  for (let index = 0; index < 3; index++) {
    const step = (left[index] ?? 0) - (right[index] ?? 0);
    if (step) return step;
  }
  return 0;
}
