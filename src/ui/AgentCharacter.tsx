import type { SessionAgentId } from "../../server/lib/session-agents.js";
import { AgentIcon } from "../icons/AgentIcon";

// How an agent's mark moves while it works, picked for its shape; any other
// mark hops. The motions are the .motion-* rules in global.css.
type Motion = "hop" | "float" | "waddle" | "twist" | "twinkle" | "flip";
const MOTIONS: Partial<Record<SessionAgentId, Motion>> = {
  codex: "twist",
  devin: "twist",
  gemini: "twinkle",
  cursor: "flip",
  goose: "waddle",
  kiro: "float",
};

export function agentMotion(id: SessionAgentId): string {
  return id === "claude" ? "motion-critter" : `motion-${MOTIONS[id] ?? "hop"}`;
}

/**
 * An agent's mark as a character .live-icon can animate. Claude Code's critter
 * is drawn in parts (the same shape as its mark), so its legs walk, its arms
 * wave and its eyes close; every other mark moves as a whole.
 */
export function AgentCharacter({ id, size }: { id: SessionAgentId; size: number }) {
  if (id !== "claude") return <AgentIcon id={id} size={size} />;
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <path className="critter-leg" d="M4.5 16H6v3.5H4.5z" />
      <path className="critter-leg critter-leg-b" d="M7.5 16H9v3.5H7.5z" />
      <path className="critter-leg" d="M15 16h1.5v3.5H15z" />
      <path className="critter-leg critter-leg-b" d="M18 16h1.5v3.5H18z" />
      <g className="critter-body">
        <path className="critter-arm" d="M0 10.5h3.5v3H0z" />
        <path className="critter-arm critter-arm-b" d="M20.5 10.5H24v3h-3.5z" />
        <path fillRule="evenodd" d="M3 4.5h18v12H3zM6 7.5v3h1.5v-3zM16.5 7.5v3H18v-3z" />
        <path className="critter-lids" d="M5.9 7.4h1.7v2.2H5.9zM16.4 7.4h1.7v2.2h-1.7z" />
      </g>
    </svg>
  );
}
