import { createLucideIcon } from "lucide-react";
import { IconLayers } from "../ui/IconLayers";

/**
 * A terminal session: a wide, soft-cornered window with a quiet edge and a
 * clear prompt, the small form of the one on an idle tile's shade
 * (SleepingTerminal).
 */
const WINDOW = { x: "1.75", y: "3.75", width: "20.5", height: "16.5", rx: "4.75", strokeWidth: "1.5", opacity: "0.55" };
const PROMPT = "m7 9 3 3-3 3";
const CURSOR = "M12.75 15.25h4.25";
export const TerminalIcon = createLucideIcon("session-terminal", [
  ["rect", { ...WINDOW, key: "window" }],
  ["path", { d: PROMPT, key: "prompt" }],
  ["path", { d: CURSOR, key: "cursor" }],
]);

const LINE = { viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 2, strokeLinecap: "round", strokeLinejoin: "round" } as const;

/** The same icon with its prompt and cursor apart, for .live-icon in global.css to animate. */
export function LiveTerminalIcon({ size }: { size: number }) {
  return <IconLayers className="live-terminal" width={size}>
    <svg {...LINE}><rect {...WINDOW} /></svg>
    <svg className="live-terminal-prompt" {...LINE}><path d={PROMPT} /></svg>
    <svg className="live-terminal-cursor" {...LINE}><path d={CURSOR} /></svg>
  </IconLayers>;
}
