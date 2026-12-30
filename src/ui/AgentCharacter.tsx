import type { SessionAgentId } from "../../server/lib/session-agents.js";
import type { ReactNode } from "react";
import { AgentIcon } from "../icons/AgentIcon";
import { IconLayers } from "./IconLayers";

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
 * wave and its eyes close; every other mark moves as a whole. The legs reach up
 * behind the body, which bobs 1.5 units while they step: at the length of the
 * mark's own legs they would come apart from it.
 */
export function AgentCharacter({ id, size }: { id: SessionAgentId; size: number }) {
  if (id !== "claude") return <AgentIcon id={id} size={size} />;
  return (
    <IconLayers width={size}>
      <Part className="critter-leg"><path d="M4.5 13H6v6.5H4.5zM15 13h1.5v6.5H15z" /></Part>
      <Part className="critter-leg critter-leg-b"><path d="M7.5 13H9v6.5H7.5zM18 13h1.5v6.5H18z" /></Part>
      <span className="critter-body">
        <Part className="critter-arm"><path d="M0 10.5h3.5v3H0z" /></Part>
        <Part className="critter-arm critter-arm-b"><path d="M20.5 10.5H24v3h-3.5z" /></Part>
        <Part><path fillRule="evenodd" d="M3 4.5h18v12H3zM6 7.5v3h1.5v-3zM16.5 7.5v3H18v-3z" /></Part>
        <Part className="critter-lids"><path d="M5.9 7.4h1.7v2.2H5.9zM16.4 7.4h1.7v2.2h-1.7z" /></Part>
      </span>
    </IconLayers>
  );
}

function Part({ className, children }: { className?: string; children: ReactNode }) {
  return <svg className={className} viewBox="0 0 24 24" fill="currentColor">{children}</svg>;
}
