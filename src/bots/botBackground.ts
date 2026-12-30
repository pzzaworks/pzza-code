import { create } from "zustand";
import { IS_MAC } from "../shortcuts";
import { noticeAllowed, useNotifications, type NotificationEvent } from "../state/notifications";
import { HAS_TAURI } from "../tauriEnv";

// Whether bots go on working while PzzaCode is closed. The app's native side
// keeps a background service for it (src-tauri/src/bots_service.rs), there for
// as long as there is a bot; this remembers the user's choice and passes it on.

export const HAS_BACKGROUND = HAS_TAURI && IS_MAC;
const KEY = "pzza.bots.background.v1";
const saved = () => { try { return localStorage.getItem(KEY) !== "off"; } catch { return true; } };

/** `problem` says why the service could not be set up. */
export const useBotBackground = create<{ on: boolean; problem: string | null }>(() => ({ on: saved(), problem: null }));
export function setBotBackground(on: boolean): void {
  try { localStorage.setItem(KEY, on ? "on" : "off"); } catch { /* remembered until the app closes */ }
  useBotBackground.setState({ on });
}

const EVENTS: readonly [string, NotificationEvent][] = [["done", "bot-finished"], ["failed", "bot-failed"], ["waiting", "bot-waiting"]];
/** The desktop alerts the service may show, as the notification settings have them; a string, so an unchanged choice compares equal. */
export function backgroundAlerts(preferences = useNotifications.getState().preferences): string {
  const states = preferences.desktop ? EVENTS.filter(([, event]) => noticeAllowed("app", event)).map(([state]) => state) : [];
  return JSON.stringify({ states, quietUntil: Math.max(0, Math.floor(preferences.mutedUntil)) });
}

export async function syncBotBackground(wanted: boolean, alerts: string): Promise<void> {
  const { invoke } = await import("@tauri-apps/api/core");
  try {
    await invoke("bots_background_sync", { wanted, alerts: JSON.parse(alerts) });
    useBotBackground.setState({ problem: null });
  } catch (cause) {
    useBotBackground.setState({ problem: cause instanceof Error ? cause.message : String(cause) });
  }
}
