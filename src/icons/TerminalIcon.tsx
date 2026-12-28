import { createLucideIcon } from "lucide-react";

/**
 * A terminal session: a wide, soft-cornered window with a quiet edge and a
 * clear prompt, the small form of the one on an idle tile's shade
 * (SleepingTerminal). Its prompt and cursor are animated by class in
 * global.css (.live-icon).
 */
export const TerminalIcon = createLucideIcon("session-terminal", [
  ["rect", { x: "1.75", y: "3.75", width: "20.5", height: "16.5", rx: "4.75", strokeWidth: "1.5", opacity: "0.55", key: "window" }],
  ["path", { d: "m7 9 3 3-3 3", key: "prompt" }],
  ["path", { d: "M12.75 15.25h4.25", key: "cursor" }],
]);
