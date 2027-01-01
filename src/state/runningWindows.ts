import { useEffect, useState } from "react";
import { fetchWindows, type RemoteWindow } from "../serverApi";
import { QUICK_CHAT_SESSION } from "../sessionMeta";

// The app's own sessions: tile views and Quick Chat.
const internal = (session: string) => session.startsWith("pzza-v-") || session === QUICK_CHAT_SESSION;

/** The tmux windows running on a device right now, without the app's own. */
export const readRunningWindows = async (host: string): Promise<RemoteWindow[]> =>
  (await fetchWindows(host)).filter((window) => !internal(window.session));

/** The tmux windows running on a device ("" is this one), read when it is picked and when its sessions change. Empty until it answers. */
export function useRunningWindows(host: string): RemoteWindow[] {
  const [shown, setShown] = useState<{ host: string; windows: RemoteWindow[] }>({ host, windows: [] });
  useEffect(() => {
    let request = 0;
    const load = () => {
      const current = ++request;
      readRunningWindows(host).then((windows) => {
        if (current === request) setShown({ host, windows });
      }, () => { /* The list stays away; creating a session says what is wrong. */ });
    };
    const changed = (event: Event) => {
      const detail: unknown = event instanceof CustomEvent ? event.detail : undefined;
      if (detail && typeof detail === "object" && "host" in detail && (detail.host || "") === host) load();
    };
    load();
    window.addEventListener("pzza:sessions-changed", changed);
    return () => { request = -1; window.removeEventListener("pzza:sessions-changed", changed); };
  }, [host]);
  // Never the list of the device picked before.
  return shown.host === host ? shown.windows : NONE;
}
const NONE: RemoteWindow[] = [];
