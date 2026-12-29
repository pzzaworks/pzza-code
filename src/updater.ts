import { HAS_TAURI } from "./tauriEnv";
import { whenLocalSessionWorkSettled } from "./state/localSessionWork";

// In-app updates. The Tauri updater plugin fetches latest.json from the GitHub
// release, verifies the artifact's minisign signature against the public key
// baked into the app, downloads and installs it, then we relaunch. Everything
// is a no-op in the browser build.

export interface AvailableUpdate {
  version: string;
  currentVersion: string;
  body?: string;
  date?: string;
  // Download + install, reporting progress in [0, 1]; resolves when installed.
  // With stallMs, a download that receives nothing for that long is given up:
  // it rejects and nothing is installed.
  install: (onProgress?: (fraction: number) => void, stallMs?: number) => Promise<void>;
}

export async function checkForUpdate(timeout?: number): Promise<AvailableUpdate | null> {
  if (!HAS_TAURI) return null;
  const { check } = await import("@tauri-apps/plugin-updater");
  const update = await check(timeout === undefined ? undefined : { timeout });
  if (!update) return null;
  return {
    version: update.version,
    currentVersion: update.currentVersion,
    body: update.body ?? undefined,
    date: update.date ?? undefined,
    install: async (onProgress, stallMs) => {
      let total = 0;
      let got = 0;
      let stalled = () => {};
      let timer: ReturnType<typeof setTimeout> | undefined;
      const alive = () => {
        clearTimeout(timer);
        if (stallMs !== undefined) timer = setTimeout(() => stalled(), stallMs);
      };
      const stall = new Promise<never>((_, reject) => { stalled = () => reject(new Error("The download stopped.")); });
      alive();
      try {
        await Promise.race([stall, update.download((ev) => {
          alive();
          if (ev.event === "Started") total = ev.data.contentLength ?? 0;
          else if (ev.event === "Progress") {
            got += ev.data.chunkLength;
            if (total > 0) onProgress?.(Math.min(1, got / total));
          } else if (ev.event === "Finished") onProgress?.(1);
        })]);
      } finally {
        clearTimeout(timer);
        stallMs = undefined; // A late chunk must not start the timer again.
      }
      await update.install();
    },
  };
}

// The restart itself: callers use restartApp (state/updates.ts), which lands on
// the latest version first. Every restart waits for a running local session
// refresh or restore to finish.
export async function relaunchApp(): Promise<void> {
  if (!HAS_TAURI) return;
  await whenLocalSessionWorkSettled();
  const { invoke } = await import("@tauri-apps/api/core");
  await invoke("app_restart");
}
