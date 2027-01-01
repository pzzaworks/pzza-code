import { useEffect, useRef } from "react";
import { noticeDeviceFor } from "../devices";
import { playSound } from "../sound/sounds";
import { notify, useNotifications } from "../state/notifications";
import { useStore } from "../state/store";
import type { BotRun } from "./botApi";
import { botTileId } from "./botActions";
import { backgroundAlerts, HAS_BACKGROUND, syncBotBackground, useBotBackground } from "./botBackground";
import { isActive, refreshBots, useBots, useBotsUi } from "./botStore";

// Keeps the list of bots current and says when one is done or needs an answer.
// The device agent does the work; this only reads it, often while the window
// is open or a bot works, and rarely otherwise.
const OPEN_MS = 2000, WORKING_MS = 4000, QUIET_MS = 15000;

/** When the runs were last read, so what ended while PzzaCode was closed is still news. */
const SEEN_KEY = "pzza.bots.seenAt.v1";
function lastSeen(): number {
  try { return Number(localStorage.getItem(SEEN_KEY)) || Date.now(); } catch { return Date.now(); }
}

/** `away`: it happened while PzzaCode was closed, so the background service has already alerted. */
function announce(run: BotRun, away = false, before?: BotRun["state"]): void {
  const bot = useBots.getState().bots.find((item) => item.id === run.botId);
  if (!bot) return;
  const store = useStore.getState();
  const tileOpen = store.tiles.some((tile) => tile.id === botTileId(bot));
  const about = { category: "app" as const, source: bot.name, agent: bot.agent.id, device: noticeDeviceFor(store.devices, bot.host || undefined), target: { botId: bot.id }, dedupeKey: `bot:${run.id}:${run.state}` };
  // An open tile already announces its agent's own question, with the answer buttons, and is heard at work.
  if (!tileOpen && !away && run.state === "working" && before !== "waiting") playSound("start", bot.id, bot.agent.id);
  const heard = { listed: away, ...(tileOpen ? { sound: null } : {}) };
  if (run.state === "waiting" && !tileOpen) notify({ ...about, event: "bot-waiting", title: `${bot.name} needs you`, body: run.note ?? "It stopped to ask something." }, { listed: away });
  else if (run.state === "done") notify({ ...about, event: "bot-finished", title: `${bot.name} is done`, body: run.said ?? run.prompt.slice(0, 200) }, heard);
  else if (run.state === "failed") notify({ ...about, event: "bot-failed", title: `${bot.name} could not finish`, body: run.note ?? run.prompt.slice(0, 200) }, { listed: away });
}

export function BotsTracker() {
  const open = useBotsUi((state) => state.open);
  const working = useBots((state) => state.runs.some(isActive));
  const runs = useBots((state) => state.runs);
  const loaded = useBots((state) => state.loaded);
  const seen = useRef<Map<string, BotRun["state"]> | null>(null);
  useEffect(() => {
    void refreshBots();
    const timer = setInterval(() => void refreshBots(), open ? OPEN_MS : working ? WORKING_MS : QUIET_MS);
    return () => clearInterval(timer);
  }, [open, working]);
  useEffect(() => {
    if (!loaded) return;
    const before = seen.current;
    seen.current = new Map(runs.map((run) => [run.id, run.state]));
    // The first reading is where things stand; only what ended since the last
    // time is news. After it, so is a run that began and ended between two.
    if (before) {
      for (const run of runs) if (before.get(run.id) !== run.state) announce(run, false, before.get(run.id));
    } else {
      const since = lastSeen();
      for (const run of runs) if ((run.endedAt ?? 0) > since) announce(run, true);
    }
    try { localStorage.setItem(SEEN_KEY, String(Date.now())); } catch { /* the next start then says nothing about the time between */ }
  }, [runs, loaded]);
  // Those that live on another device need nothing of this one.
  const crew = useBots((state) => state.bots.some((bot) => !bot.home || bot.waits !== null));
  const wanted = useBotBackground((state) => state.on) && crew;
  const alerts = useNotifications((state) => backgroundAlerts(state.preferences));
  useEffect(() => { if (HAS_BACKGROUND && loaded) void syncBotBackground(wanted, alerts); }, [loaded, wanted, alerts]);
  return null;
}
