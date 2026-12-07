import type { DeviceClonePolicy, RepoSyncOptions, SyncOptions } from "./serverApi";

// Matches the agent's normalizeOptions: device ids are bounded, printable keys.
const MAX_DEVICES = 64;
const validDeviceId = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= 128 && !/[\u0000-\u001f\u007f]/.test(value) && value !== "__proto__";

export function deviceExclusions(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
}

function copyTargets(value: unknown): string[] {
  return Array.isArray(value) ? [...new Set(value.filter(validDeviceId))].slice(0, MAX_DEVICES) : [];
}

export function projectSettings(value: unknown, fallback: SyncOptions): SyncOptions {
  if (!value || typeof value !== "object" || Array.isArray(value)) return fallback;
  const input = value as Record<string, unknown>;
  const repos: SyncOptions["repos"] = {};
  if (input.repos && typeof input.repos === "object" && !Array.isArray(input.repos)) {
    for (const [id, settings] of Object.entries(input.repos)) {
      if (!settings || typeof settings !== "object" || Array.isArray(settings) || id === "__proto__") continue;
      const item = settings as Record<string, unknown>;
      const copyTo = copyTargets(item.copyTo);
      repos[id] = { enabled: typeof item.enabled === "boolean" ? item.enabled : true, env: typeof item.env === "boolean" ? item.env : true, ...(copyTo.length ? { copyTo } : {}) };
    }
  }
  const deviceClone: SyncOptions["deviceClone"] = {};
  if (input.deviceClone && typeof input.deviceClone === "object" && !Array.isArray(input.deviceClone)) {
    for (const [id, mode] of Object.entries(input.deviceClone).slice(0, MAX_DEVICES)) {
      if (validDeviceId(id) && (mode === "all" || mode === "chosen")) deviceClone[id] = mode;
    }
  }
  const boolean = (key: "cloneMissing" | "switchToDefault" | "stashDirty" | "syncEnvs") =>
    typeof input[key] === "boolean" ? input[key] : fallback[key];
  return { cloneMissing: boolean("cloneMissing"), switchToDefault: boolean("switchToDefault"),
    stashDirty: boolean("stashDirty"), syncEnvs: boolean("syncEnvs"), envExclude: deviceExclusions(input.envExclude), repos, deviceClone };
}

export function clonePolicy(options: SyncOptions, deviceId: string): DeviceClonePolicy {
  return Object.hasOwn(options.deviceClone, deviceId) ? options.deviceClone[deviceId] : "all";
}

export function copyChosen(options: SyncOptions, projectId: string, deviceId: string): boolean {
  return Object.hasOwn(options.repos, projectId) && (options.repos[projectId].copyTo ?? []).includes(deviceId);
}

// Whether Sync clones a project onto a device where it is missing, by the
// same rule as the agent's planSync: an explicit choice, or automatic cloning
// on a device that takes every project.
export function clonesOnto(options: SyncOptions, projectId: string, deviceId: string): boolean {
  if (options.repos[projectId]?.enabled === false) return false;
  return copyChosen(options, projectId, deviceId) || (options.cloneMissing && clonePolicy(options, deviceId) === "all");
}

// Choose (or un-choose) these projects for one device.
export function withCopyTo(options: SyncOptions, projectIds: readonly string[], deviceId: string, chosen: boolean): SyncOptions {
  const repos = { ...options.repos };
  for (const id of projectIds) {
    const current: RepoSyncOptions = repos[id] ?? { enabled: true, env: true };
    const others = (current.copyTo ?? []).filter((target) => target !== deviceId);
    const copyTo = chosen ? [...others, deviceId] : others;
    const settings: RepoSyncOptions = { enabled: current.enabled, env: current.env };
    repos[id] = copyTo.length ? { ...settings, copyTo } : settings;
  }
  return { ...options, repos };
}

export function withClonePolicy(options: SyncOptions, deviceId: string, policy: DeviceClonePolicy): SyncOptions {
  const deviceClone = { ...options.deviceClone };
  if (policy === "chosen") deviceClone[deviceId] = policy;
  else delete deviceClone[deviceId];
  return { ...options, deviceClone };
}
