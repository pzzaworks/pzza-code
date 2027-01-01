import { Bot } from "lucide-react";
import { countLabel } from "../panels/Notifications";
import { BOT_SURFACES } from "../lazySurfaces";
import { whenLoaded } from "../lazySurface";
import { BOTS_SHORTCUT } from "../shortcuts";
import { WindowButton } from "../ui/WindowButton";
import { useBots, useBotsUi } from "./botStore";

/** The way into the Bots window; it counts the bots waiting for an answer. */
export function BotsButton({ onOpen }: { onOpen: () => void }) {
  const waiting = useBots((state) => state.runs.filter((run) => run.state === "waiting").length);
  const working = useBots((state) => state.runs.filter((run) => run.state === "working" || run.state === "starting").length);
  const open = useBotsUi((state) => state.open);
  const label = waiting ? `Bots: ${waiting} ${waiting === 1 ? "needs" : "need"} you` : working ? `Bots: ${working} working` : "Bots";
  return <WindowButton icon={Bot} name="Bots" label={label} shortcut={BOTS_SHORTCUT} badge={waiting ? countLabel(waiting) : null} open={open}
    onWarm={() => void BOT_SURFACES[0].preload()}
    onClick={() => { onOpen(); if (open) useBotsUi.getState().close(); else whenLoaded(BOT_SURFACES, () => useBotsUi.getState().show()); }} />;
}
