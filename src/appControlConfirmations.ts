import type { ConfirmationOptions } from "./state/confirmations";
import type { SyncOptions } from "./serverApi";

// The questions app control asks in the app before acting for a caller, for
// actions whose visible UI asks first too. Plain data in, so the wording can
// be checked without the app.

type SyncBehavior = Pick<SyncOptions, "cloneMissing" | "switchToDefault" | "stashDirty" | "syncEnvs">;

/** One sync choice as the Sync projects dialog lists it: the Settings label, whether it is on, and what that means. */
export interface SyncStep {
  title: string;
  on: boolean;
  detail: string;
}

/**
 * What one sync does, choice by choice, titled as on the Sync preferences
 * page so the dialog reads like Settings.
 */
export function syncSteps(options: SyncBehavior): SyncStep[] {
  return [
    {
      title: "Clone missing projects", on: options.cloneMissing,
      detail: options.cloneMissing ? "A project found on one device is cloned onto the others." : "Projects are only updated where they already exist.",
    },
    {
      title: "Align to the selected remote baseline", on: options.switchToDefault,
      detail: options.switchToDefault ? "Clean checkouts move to remote development, or to main when there is no development." : "Checkouts stay on the branch and commit they are on.",
    },
    {
      title: "Stash uncommitted changes", on: options.stashDirty && options.switchToDefault,
      // The device stashes only to align a checkout (pz_update_inner in server/lib/projects.js).
      detail: !options.switchToDefault ? "Nothing is stashed while alignment is off."
        : options.stashDirty ? "Tracked and untracked edits are kept in a durable stash before a checkout is aligned." : "Projects with uncommitted changes are left alone.",
    },
    {
      title: "Sync env files", on: options.syncEnvs,
      detail: options.syncEnvs ? "The newest copy wins. Replaced files are backed up privately in that repository's Git directory." : "Environment files are not copied.",
    },
  ];
}

/** What every sync leaves as it is, whatever the choices (see SYNC_FUNCS in server/lib/projects.js). */
export function syncSkips(options: Pick<SyncOptions, "switchToDefault">): string {
  return "Checkouts where a terminal session is running a program, checkouts with uncommitted changes and a session open in them, linked worktrees, and unfinished merges or rebases"
    + (options.switchToDefault ? ". Also projects whose local development or main has commits that are not on origin." : ".");
}

/** What one sync would do, in one paragraph, for a plain confirmation. */
export function syncEffects(options: SyncBehavior): string {
  const steps = syncSteps(options).map((step) => `${step.title}: ${step.on ? "on" : "off"}. ${step.detail}`);
  return [...steps, `Left as they are: ${syncSkips(options)}`].join("\n");
}

/** The Sync projects dialog's question, for a sync started through app control. */
export function syncProjectsConfirmation({ root, options, devices }: { root: string; options: SyncOptions; devices: readonly string[] }): ConfirmationOptions {
  const where = devices.length ? `on ${devices.join(", ")}` : "with no devices enabled";
  return { title: "Sync projects?", message: `Sync enabled projects under ${root} ${where}?\n\n${syncEffects(options)}`, confirmLabel: "Sync projects", danger: true };
}

const RISKY_SYNC_CHOICES = [
  ["switchToDefault", "align clean checkouts to remote development or main"],
  ["stashDirty", "stash tracked and untracked local changes before aligning"],
  ["syncEnvs", "copy environment files between devices"],
] as const;

/**
 * The question before saved sync choices turn on something a later sync acts
 * on (switching branches, stashing edits, replacing environment files);
 * undefined when the change turns none of them on.
 */
export function configureSyncConfirmation(current: SyncOptions, requested: unknown): ConfirmationOptions | undefined {
  if (!requested || typeof requested !== "object") return undefined;
  const enabled = RISKY_SYNC_CHOICES.filter(([key]) => (requested as Partial<Record<typeof key, unknown>>)[key] === true && !current[key]).map(([, label]) => label);
  if (!enabled.length) return undefined;
  return {
    title: "Change sync choices?",
    message: `Let Sync ${enabled.join(", ")}? This applies to every enabled project and device the next time projects are synced.`,
    confirmLabel: "Save sync choices",
    danger: true,
  };
}

/** The question before app control ends a tmux session, or one window of it, on a device. */
export function terminateSessionConfirmation({ session, window, device }: { session: string; window?: number; device: string }): ConfirmationOptions {
  return window === undefined
    ? { title: "Terminate session?", message: `Stop session ${session} on ${device} and remove its tiles? Running processes will be terminated.`, confirmLabel: "Terminate", danger: true }
    : { title: "Terminate window?", message: `Stop window ${window} of session ${session} on ${device} and remove its tile? Running processes in it will be terminated.`, confirmLabel: "Terminate", danger: true };
}
