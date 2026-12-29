import { confirmUnsavedWork } from "./unsavedWork";
import { create } from "zustand";
import { checkForUpdate, relaunchApp, type AvailableUpdate } from "../updater";
import { HAS_TAURI } from "../tauriEnv";
import { notify } from "./notifications";
import { localSessionWorkRunning, whenLocalSessionWorkSettled } from "./localSessionWork";

// In-app update state shared by the banner and Settings. Checks run on launch,
// hourly, and when the window regains focus; with automatic updates on (the
// default) a new release is downloaded and installed in the background and
// only the restart is left to the user.

const AUTO_KEY = "pzza.autoUpdate";
// The version whose background install failed, or that cannot be installed in
// the background (see bundleWritable). When PzzaCode's folder is not
// writable for this user, installing asks macOS for an administrator password;
// a background install must never ask again and again, so after one failure
// that version is only installed when the user chooses Update.
const SKIPPED_KEY = "pzza.autoUpdate.skipped";
const RECHECK_MS = 60 * 60 * 1000;
const FOCUS_RECHECK_MS = 15 * 60 * 1000;
// Restart looks for a newer release first. Offline or on a bad connection it
// goes on with the installed one after this long.
const RESTART_CHECK_MS = 5_000;
const RESTART_STALL_MS = 10_000;
// How long a restart waits for an install that was already under way.
const RESTART_INSTALL_MS = 60_000;

export type UpdateStatus =
  | { kind: "idle" }
  | { kind: "checking" }
  | { kind: "latest" }
  | { kind: "available"; update: AvailableUpdate }
  | { kind: "installing"; update: AvailableUpdate; pct: number }
  | { kind: "ready"; update: AvailableUpdate; restarting?: boolean; error?: string }
  | { kind: "error"; msg: string };

interface UpdateState {
  status: UpdateStatus;
  autoUpdate: boolean;
  dismissed: string | null; // version whose banner was closed this session
  setAutoUpdate: (v: boolean) => void;
  // manual = surfaced to the user (Settings); background failures stay quiet.
  check: (manual?: boolean, installAutomatically?: boolean) => Promise<void>;
  // Installs the available update because the user asked for it.
  install: () => Promise<void>;
  relaunch: () => Promise<void>;
  // Installs the latest release, when there is a newer one, ahead of a restart
  // that has another reason (see restartApp).
  prepareRestart: () => Promise<void>;
  dismiss: () => void;
}

function loadAuto(): boolean {
  try {
    const raw = localStorage.getItem(AUTO_KEY);
    return raw === null ? true : raw === "true";
  } catch {
    return true;
  }
}

function skippedVersion(): string | null {
  try {
    return localStorage.getItem(SKIPPED_KEY);
  } catch {
    return null;
  }
}

function setSkippedVersion(version: string | null): void {
  try {
    if (version === null) localStorage.removeItem(SKIPPED_KEY);
    else localStorage.setItem(SKIPPED_KEY, version);
  } catch {
    /* Without storage the skip lasts for this window only (see autoInstallFailed). */
  }
}

// Background installs that failed in this window, for when storage is unavailable.
const autoInstallFailed = new Set<string>();
const mayInstallInBackground = (version: string) => !autoInstallFailed.has(version) && skippedVersion() !== version;

const errMsg = (e: unknown) => String((e as Error)?.message || e);

// Whether release version a (major.minor.patch, as in latest.json) is newer than b.
function newerVersion(a: string, b: string): boolean {
  const parts = (v: string) => v.replace(/^v/, "").split(/[.+-]/).slice(0, 3).map(p => Number.parseInt(p, 10) || 0);
  const [x, y] = [parts(a), parts(b)];
  for (let i = 0; i < 3; i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) > (y[i] ?? 0);
  return false;
}

// Whether this user can replace PzzaCode's app bundle. When they cannot,
// installing asks macOS for an administrator password, which a background
// install must never do. null: unknown (the check failed or is not available),
// and background installs go on as before.
async function bundleWritable(): Promise<boolean | null> {
  try {
    const { invoke } = await import("@tauri-apps/api/core");
    const writable: unknown = await invoke("app_bundle_writable");
    return typeof writable === "boolean" ? writable : null;
  } catch {
    return null;
  }
}

export const useUpdates = create<UpdateState>((set, get) => {
  // The checks and installs under way, for a restart to wait on.
  let underWay: Promise<unknown> = Promise.resolve();
  const track = (work: Promise<void>): Promise<void> => {
    underWay = Promise.allSettled([underWay, work]);
    return work;
  };
  // automatic: started by a check or the switch, not by the user's Update.
  const installUpdate = async (automatic: boolean) => {
    const st = get().status;
    if (st.kind !== "available") return;
    const { update } = st;
    if (automatic) {
      if (await bundleWritable() === false) {
        // Not tried in the background again for this version; said once.
        autoInstallFailed.add(update.version);
        setSkippedVersion(update.version);
        notify({
          category: "app",
          title: `PzzaCode ${update.version} needs to be installed by hand`,
          body: "PzzaCode is in a folder this user cannot change, so updates are not installed in the background. Choose Update in the top bar and enter an administrator password when macOS asks, or install the new version from the release page.",
          target: { section: "general" },
          dedupeKey: `update-manual-install:${update.version}`,
        });
        return;
      }
      // The status may have moved on while the check ran (a manual Update started).
      if (get().status !== st) return;
    }
    set({ status: { kind: "installing", update, pct: 0 } });
    try {
      await update.install((pct) => set({ status: { kind: "installing", update, pct } }));
      setSkippedVersion(null);
      autoInstallFailed.delete(update.version);
      set({ status: { kind: "ready", update }, dismissed: null });
    } catch (e) {
      if (!automatic) {
        set({ status: { kind: "error", msg: errMsg(e) } });
        return;
      }
      // Leave the update available for the user's own Update, and say so once.
      autoInstallFailed.add(update.version);
      setSkippedVersion(update.version);
      set({ status: { kind: "available", update } });
      notify({
        category: "app",
        title: `PzzaCode ${update.version} was not installed`,
        body: `The background install did not finish (${errMsg(e)}). It is not tried in the background again. Choose Update in the top bar to install it yourself; if PzzaCode is in a folder you cannot change, install the new version from the release page instead.`,
        target: { section: "general" },
        dedupeKey: `update-auto-install:${update.version}`,
      });
    }
  };
  // Before a restart: installs a release newer than the installed one (`staged`,
  // else the running version), so one restart reaches the latest version
  // instead of the next one. Any failure leaves things as they were, and the
  // restart goes on.
  const landOnLatest = async <T extends AvailableUpdate | null>(staged: T): Promise<AvailableUpdate | T> => {
    if (!get().autoUpdate) return staged;
    try {
      const update = await Promise.race([
        checkForUpdate(RESTART_CHECK_MS),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), RESTART_CHECK_MS)),
      ]);
      if (!update || (staged && !newerVersion(update.version, staged.version)) || !mayInstallInBackground(update.version)) return staged;
      if (await bundleWritable() === false) return staged;
      const before = get().status;
      if (before.kind === "installing" || before.kind === "checking") return staged; // A background check or install started meanwhile.
      set({ status: { kind: "installing", update, pct: 0 } });
      try {
        await update.install((pct) => set({ status: { kind: "installing", update, pct } }), RESTART_STALL_MS);
      } catch {
        set({ status: before });
        return staged;
      }
      return update;
    } catch {
      return staged;
    }
  };
  return {
    status: { kind: "idle" },
    autoUpdate: loadAuto(),
    dismissed: null,
    setAutoUpdate: (v) => {
      try {
        localStorage.setItem(AUTO_KEY, String(v));
      } catch {
        /* ignore */
      }
      set({ autoUpdate: v });
      // Turning it on with an update already waiting installs it right away.
      const status = get().status;
      if (v && status.kind === "available" && mayInstallInBackground(status.update.version)) void track(installUpdate(true));
    },
    check: (manual = false, installAutomatically = true) => track((async () => {
      if (!HAS_TAURI) return;
      const before = get().status;
      if (before.kind === "checking" || before.kind === "installing") return;
      if (before.kind === "ready" && before.restarting) return;
      // An installed update waiting for its restart keeps being checked: a release
      // published since then replaces it, so the restart lands on the latest version
      // instead of one stale version per restart. The Restart button stays while it looks.
      const staged = before.kind === "ready" ? before : null;
      if (!staged) set({ status: { kind: "checking" } });
      try {
        // The updater compares with the running version, so it also offers the staged one.
        const update = await checkForUpdate();
        if (staged) {
          if (!update || !newerVersion(update.version, staged.update.version) || get().status !== staged) return;
        } else if (!update) {
          set({ status: { kind: "latest" } });
          return;
        }
        set({ status: { kind: "available", update } });
        if (installAutomatically && get().autoUpdate && mayInstallInBackground(update.version)) await installUpdate(true);
      } catch (e) {
        if (staged) return;
        set({ status: manual ? { kind: "error", msg: errMsg(e) } : { kind: "idle" } });
      }
    })()),
    install: () => track(installUpdate(false)),
    relaunch: async () => {
      const staged = get().status;
      if (staged.kind !== "ready" || staged.restarting) return;
      set({ status: { ...staged, restarting: true, error: undefined } });
      const status = { kind: "ready" as const, update: await landOnLatest(staged.update) };
      set({ status: { ...status, restarting: true } });
      try {
        // A running local session refresh or restore finishes first.
        if (localSessionWorkRunning()) await whenLocalSessionWorkSettled();
        if (!await confirmUnsavedWork()) {
          set({ status });
          return;
        }
        window.dispatchEvent(new Event("pzza:quick-chat-cancel"));
        await relaunchApp();
      } catch (error) {
        set({ status: { ...status, error: errMsg(error) } });
      }
    },
    prepareRestart: async () => {
      // A check or install under way finishes first: a restart must not cut it off.
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([underWay, new Promise<void>((resolve) => { timer = setTimeout(resolve, RESTART_INSTALL_MS); })]);
      clearTimeout(timer);
      const before = get().status;
      if (before.kind === "checking" || before.kind === "installing" || (before.kind === "ready" && before.restarting)) return;
      const staged = before.kind === "ready" ? before.update : null;
      const update = await landOnLatest(staged);
      if (update && update !== staged) set({ status: { kind: "ready", update } });
    },
    dismiss: () => {
      const st = get().status;
      if (st.kind === "available" || st.kind === "ready") set({ dismissed: st.update.version });
    },
  };
});

/** Restarts the app for any other reason than an update, also landing on the latest version. */
export async function restartApp(): Promise<void> {
  await useUpdates.getState().prepareRestart();
  await relaunchApp();
}

let started = false;
// Start the background schedule (idempotent; called once from the app shell).
export function startUpdateChecks(): void {
  if (started || !HAS_TAURI) return;
  started = true;
  let last = Date.now();
  const run = () => {
    last = Date.now();
    void useUpdates.getState().check();
  };
  run();
  setInterval(run, RECHECK_MS);
  window.addEventListener("focus", () => {
    if (Date.now() - last >= FOCUS_RECHECK_MS) run();
  });
  watchAgentRestartRequired();
}

// After a background update replaced the app on disk, the device agent is not
// started again from the newer files if it stops: until a restart, sessions,
// ports and the other panels that need it stay unreachable. Say so once.
let restartRequiredNoticed = false;
function noticeAgentRestartRequired(): void {
  if (restartRequiredNoticed) return;
  restartRequiredNoticed = true;
  notify({
    category: "app",
    title: "Restart PzzaCode to finish the update",
    body: "The device agent stopped after PzzaCode was updated, and it starts again with the new version only after a restart. Choose Restart to update in the top bar. Your terminal sessions keep running.",
    dedupeKey: "agent-restart-required",
  });
}

function watchAgentRestartRequired(): void {
  void import("@tauri-apps/api/core")
    .then(({ invoke }) => invoke<boolean>("agent_restart_required"))
    .then(required => { if (required === true) noticeAgentRestartRequired(); })
    .catch(() => { /* Older native side without the command: nothing to show. */ });
  void import("@tauri-apps/api/event")
    .then(({ listen }) => listen<boolean>("agent-restart-required", event => { if (event.payload === true) noticeAgentRestartRequired(); }))
    .catch(() => { /* Events unavailable outside the desktop app. */ });
}
