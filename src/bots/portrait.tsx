import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import type { SessionAgentId } from "../../server/lib/session-agents.js";
import { AgentIcon } from "../icons/AgentIcon";
import { agentColor } from "../sessionMeta";
import type { Bot } from "./botApi";
import { GROUND, MascotPortrait } from "./Mascot";

// A bot's profile photo for Telegram, which takes a JPEG: the drawing itself,
// set on its own ground and painted once.

const SIZE = 640;

function AgentPortrait({ id }: { id: SessionAgentId }) {
  return (
    <svg xmlns="http://www.w3.org/2000/svg" width={SIZE} height={SIZE} viewBox="0 0 68 68">
      <path d="M0 0h68v68H0z" fill={GROUND} />
      <g transform="translate(17 17)" color={agentColor(id) ?? "#fbf7ef"} fontFamily="system-ui, sans-serif"><AgentIcon id={id} size={34} /></g>
    </svg>
  );
}

/** The JPEG in base64. */
export async function botPhoto(bot: Bot): Promise<string> {
  const host = document.createElement("div");
  const root = createRoot(host);
  flushSync(() => root.render(bot.mascot === "agent" ? <AgentPortrait id={bot.agent.id} /> : <MascotPortrait id={bot.mascot} color={bot.color} size={SIZE} />));
  const drawing = host.firstElementChild;
  const source = drawing ? new XMLSerializer().serializeToString(drawing) : "";
  root.unmount();
  const image = new Image(SIZE, SIZE);
  image.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(source)}`;
  await image.decode();
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = SIZE;
  const paint = canvas.getContext("2d");
  if (!paint) throw new Error("The profile photo could not be drawn.");
  paint.drawImage(image, 0, 0, SIZE, SIZE);
  return canvas.toDataURL("image/jpeg", 0.93).split(",")[1];
}
