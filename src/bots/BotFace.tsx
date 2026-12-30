import type { CSSProperties } from "react";
import { agentColor } from "../sessionMeta";
import { AgentCharacter, agentMotion } from "../ui/AgentCharacter";
import { BOT_MASCOTS, type BotMascot } from "../../server/lib/bot-mascots.js";
import type { SessionAgentId } from "../../server/lib/session-agents.js";
import { Mascot } from "./Mascot";
import "./BotFace.css";

export type BotMood = "working" | "waiting" | "asleep" | "awake";

/** A bot is its mascot, or without one its agent's own character: it moves while it works, asks with a question when it needs you, and sleeps otherwise. */
export function BotFace({ agent, mascot = "agent", color, mood, size }: { agent: SessionAgentId; mascot?: BotMascot; color?: string | null; mood: BotMood; size: number }) {
  const state = mood === "working" ? "is-working" : mood === "asleep" ? "is-idle" : mood === "waiting" ? "is-asking" : "";
  // As an idle tile sleeps, in the size of the face; each at a moment of its own, so a row of them never snores as one.
  const snore: CSSProperties & Record<"--beat", string> = { fontSize: Math.max(9, Math.round(size * 0.17)), "--beat": `${BOT_MASCOTS.findIndex((id) => id === mascot) * -0.73 - 0.73}s` };
  return (
    <span className={`bot-face bot-face-${mood}`} aria-hidden="true">
      {mascot === "agent" ? <span className={`live-icon ${state} ${agentMotion(agent)}`} style={{ color: agentColor(agent) }}><AgentCharacter id={agent} size={size} /></span>
        : <span className={`live-icon ${state}`}><Mascot id={mascot} color={color} size={size} /></span>}
      {mood === "asleep" ? <span className="bot-snore" style={snore}><i>z</i><i>z</i><i>z</i></span> : null}
      {mood === "waiting" ? <span className="bot-hand">?</span> : null}
    </span>
  );
}
