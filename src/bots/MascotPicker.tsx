import { useState, type KeyboardEvent } from "react";
import { Check } from "lucide-react";
import { BOT_MASCOTS, type BotMascot } from "../../server/lib/bot-mascots.js";
import { sessionAgent, type SessionAgentId } from "../../server/lib/session-agents.js";
import { BotFace } from "./BotFace";
import { mascotName } from "./Mascot";
import { WORKSPACE_COLORS } from "../workspaces";

const CHOICES: readonly BotMascot[] = [...BOT_MASCOTS, "agent"];

/** Who the bot is: the pizza crew side by side, and its agent's own mark at the end. The one under the pointer shows how it works. */
export function MascotPicker({ value, color, agent, onChange }: { value: BotMascot; color: string | null; agent: SessionAgentId; onChange: (mascot: BotMascot) => void }) {
  const [near, setNear] = useState<BotMascot | null>(null);
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const index = CHOICES.indexOf(value), last = CHOICES.length - 1;
    const next = event.key === "ArrowRight" || event.key === "ArrowDown" ? (index === last ? 0 : index + 1)
      : event.key === "ArrowLeft" || event.key === "ArrowUp" ? (index === 0 ? last : index - 1)
      : event.key === "Home" ? 0 : event.key === "End" ? last : null;
    if (next === null) return;
    event.preventDefault();
    onChange(CHOICES[next]);
    event.currentTarget.querySelectorAll<HTMLButtonElement>("[role=radio]")[next]?.focus();
  };
  return (
    <div className="mascot-picks" role="radiogroup" aria-label="Mascot" onKeyDown={onKeyDown}>
      {CHOICES.map((mascot) => {
        const name = mascot === "agent" ? `${sessionAgent(agent)?.label ?? "Agent"}'s own mark` : mascotName(mascot);
        return (
          <button key={mascot} type="button" role="radio" aria-checked={mascot === value} aria-label={name} title={name} tabIndex={mascot === value ? 0 : -1}
            className={`mascot-pick ${mascot === value ? "on" : ""}`} onClick={() => onChange(mascot)} onPointerEnter={() => setNear(mascot)} onPointerLeave={() => setNear(null)}>
            <BotFace agent={agent} mascot={mascot} color={color} mood={near === mascot ? "working" : "awake"} size={mascot === "agent" ? 26 : 34} />
          </button>
        );
      })}
    </div>
  );
}

/** The mascot's color: white, or one of the soft ones workspaces have. */
export function MascotColor({ value, onChange }: { value: string | null; onChange: (color: string | null) => void }) {
  return (
    <div className="mascot-colors" role="group" aria-label="Color">
      {[null, ...WORKSPACE_COLORS].map((color) => (
        <button key={color ?? "white"} type="button" className={`color-choice ${color ? "" : "is-plain"}`} style={color ? { background: color } : undefined} aria-label={color ? `Color ${color}` : "White"} title={color ? undefined : "White"} aria-pressed={value === color} onClick={() => onChange(color)}>
          {value === color ? <Check size={13} aria-hidden="true" /> : null}
        </button>
      ))}
    </div>
  );
}
