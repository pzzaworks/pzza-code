import { useEffect, useState } from "react";
import { visibleInterval } from "../visibility";

/** The current time, ticking while `enabled`, for elapsed times. */
export function useNow(enabled: boolean, interval = 1000): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!enabled) return;
    setNow(Date.now());
    // No wake-ups while the window is hidden; a tick comes due on return.
    return visibleInterval(() => setNow(Date.now()), interval);
  }, [enabled, interval]);
  return now;
}
