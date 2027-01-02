import type { ConfirmationOptions } from "./state/confirmations";
import type { SyncOptions } from "./serverApi";

// The questions app control asks in the app before acting for a caller, for
// actions whose visible UI asks first too. Plain data in, so the wording can
// be checked without the app.

type SyncBehavior = Pick<SyncOptions, "cloneMissing" | "switchToDefault" | "stashDirty" | "syncEnvs">;

/** One sync choice as the Sync projects dialog lists it: the Settings label and whether it is on. */
export interface SyncStep {
  title: string;
  /** What it means for the files on a device, in one short sentence. */
  detail: string;
  on: boolean;
}

// The labels the Sync preferences page uses, so the dialogs read like Settings.
const SYNC_TITLES = {
  cloneMissing: "Clone missing projects",
  switchToDefault: "Switch to the latest development or main",
  stashDirty: "Stash uncommitted changes",
  syncEnvs: "Sync env files",
} as const;

/** What one sync does, choice by choice. */
export function syncSteps(options: SyncBehavior): SyncStep[] {
  return [
    { title: SYNC_TITLES.cloneMissing, detail: "A project on one device is cloned onto the others", on: options.cloneMissing },
    { title: SYNC_TITLES.switchToDefault, detail: "Uses development where the remote has it, otherwise main", on: options.switchToDefault },
    // The device stashes only to align a checkout (pz_update_inner in server/lib/projects.js).
    { title: SYNC_TITLES.stashDirty, detail: "Your edits wait in the stash of their own project", on: options.stashDirty && options.switchToDefault },
    { title: SYNC_TITLES.syncEnvs, detail: "The newest copy wins; replaced files are backed up", on: options.syncEnvs },
  ];
}

/** What every sync leaves as it is, whatever the choices (see SYNC_FUNCS in server/lib/projects.js). */
export function syncSkips(options: Pick<SyncOptions, "switchToDefault">): string {
  return options.switchToDefault
    ? "Left alone: projects a program is working in, edited ones with a session open, worktrees, unfinished merges, and a main or development with commits you have not pushed."
    : "No branch is switched: a main or development without edits only moves forward to its remote. Left alone: other branches, projects a program is working in, worktrees, unfinished merges, and commits you have not pushed.";
}

const listNames = (names: readonly string[]) => names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}` : names.join("");

/** The Sync projects dialog's question, for a sync started through app control. */
export function syncProjectsConfirmation({ root, options, devices }: { root: string; options: SyncOptions; devices: readonly string[] }): ConfirmationOptions {
  return {
    title: "Sync projects?",
    message: devices.length ? `Sync projects on ${listNames(devices)}?` : "Sync projects? No devices are enabled.",
    rows: [{ label: "Folder", value: root }, ...syncSteps(options).map(step => ({ label: step.title, on: step.on }))],
    note: syncSkips(options),
    confirmLabel: "Sync projects",
    danger: true,
  };
}

const RISKY_SYNC_CHOICES = ["switchToDefault", "stashDirty", "syncEnvs"] as const;

/**
 * The question before saved sync choices turn on something a later sync acts
 * on (switching branches, stashing edits, replacing environment files);
 * undefined when the change turns none of them on.
 */
export function configureSyncConfirmation(current: SyncOptions, requested: unknown): ConfirmationOptions | undefined {
  if (!requested || typeof requested !== "object") return undefined;
  const enabled = RISKY_SYNC_CHOICES.filter(key => (requested as Partial<Record<typeof key, unknown>>)[key] === true && !current[key]);
  if (!enabled.length) return undefined;
  return {
    title: "Change sync choices?",
    message: `Turn on ${enabled.length === 1 ? "this sync choice" : "these sync choices"}?`,
    rows: enabled.map(key => ({ label: SYNC_TITLES[key], on: true })),
    note: "Applies to every enabled project and device on the next sync.",
    confirmLabel: "Save sync choices",
    danger: true,
  };
}

/** The question before app control ends a tmux session, or one window of it, on a device. */
export function terminateSessionConfirmation({ session, window, device }: { session: string; window?: number; device: string }): ConfirmationOptions {
  return window === undefined
    ? { title: "Terminate session?", message: `Stop session ${session} on ${device}?`, note: "Its tiles close and running processes are terminated.", confirmLabel: "Terminate", danger: true }
    : { title: "Terminate window?", message: `Stop window ${window} of session ${session} on ${device}?`, note: "Its tile closes and running processes in it are terminated.", confirmLabel: "Terminate", danger: true };
}
