import { useEffect, useMemo, useRef, useState } from "react";
import { initTerminalAppControlHandlers } from "./appControlTerminal";
import { initIntegrationAppControlHandlers } from "./appControlIntegrations";
import { confirmAppControlAction, initCoreAppControlHandlers } from "./appControlCore";
import { initDeviceAppControlHandlers } from "./appControlDevice";
import { initEditorAppControlHandlers } from "./appControlEditor";
import { initWorkflowAppControlHandlers } from "./appControlWorkflow";
import { initThemeAppControlHandlers } from "./appControlThemes";
import { initAgentSessionsAppControlHandlers } from "./appControlAgentSessions";
import { initSessionMoveAppControlHandlers } from "./appControlSessionMove";
import { useStore } from "./state/store";
import { currentDeviceControlGrants, deviceControlAllowed, GRANTS_EVENT, readDeviceControlGrants, useAppControlLinks, writeDeviceControlGrants, type AppControlLink } from "./state/appControlAccess";
import { deviceHost } from "./devices";
import { executeAppControlRuntime, readAppControlRuntime, runAppControlExecution, finishAppControlReport, discardAppControlReport, runConfirmedAppCommand } from "./appControlRuntime";
import { ensureWorkspaceIcon, hasIcon } from "./workspaceIcons";
import { HAS_TAURI } from "./tauriEnv";
import { hasUnsavedEditors } from "./editorChanges";
import { ALL_WORKSPACE_ID } from "./workspaces";
import { executeAppControl, type AppControlContext } from "./appControlCommands";
import { confirmAction, type ConfirmationOptions } from "./ui/ConfirmDialog";
import { notify } from "./state/notifications";
import { askingAppControl, pollAppControl, registerAppControl, reportAppControl, unregisterAppControl, type AppControlOutcome } from "./serverApi";

function storedEnabled(): boolean {
  try { return localStorage.getItem("pzza.mcp.enabled") === "1"; } catch { return false; }
}
const context: AppControlContext = {
  getState: useStore.getState,
  hasUnsavedEditor: (id) => hasUnsavedEditors([id]),
  allWorkspaceId: ALL_WORKSPACE_ID,
  isWorkspaceIcon: hasIcon,
  executeRuntime: executeAppControlRuntime,
  readRuntime: readAppControlRuntime,
};

// Icons outside the bundled set are checked against the full set, loaded first.
async function execute(action: string, args: Record<string, unknown>): Promise<unknown> {
  if (typeof args.icon === "string") await ensureWorkspaceIcon(args.icon);
  return executeAppControl(action, args, context);
}

/** Runs an app command for an in-app caller through the same confirmation and dispatcher as remote app control. */
export function runLocalAppCommand(action: string, args: Record<string, unknown>): Promise<unknown> {
  return runConfirmedAppCommand(action, args, { confirm: confirmAppControlAction, execute });
}

function pause(delay: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const finish = () => { clearTimeout(timer); signal.removeEventListener("abort", finish); resolve(); };
    const timer = setTimeout(finish, delay);
    signal.addEventListener("abort", finish, { once: true });
    if (signal.aborted) finish();
  });
}


// Commands from every link run one at a time, as they did with a single link:
// the runtime tracks one executing command, and two devices must not stack
// confirmations or interleave their edits.
let executions: Promise<unknown> = Promise.resolve();
function serialized<T>(run: () => Promise<T>): Promise<T> {
  const next = executions.then(run, run);
  executions = next.catch(() => undefined);
  return next;
}

/** Where a link registers: this device's agent (host "") or another device's, over SSH. */
interface AppControlTarget {
  id: string;
  host: string;
  label: string;
  /** The other device's ID, for its link status and confirmations. */
  deviceId?: string;
}

// One link: registers this window with a device agent under its own client
// ID, long-polls it for commands and reports each outcome. Every link uses the
// same validation, confirmation, expiry, replay and execution path. Returns
// the function that stops it and unregisters the window.
function startAppControlLink(target: AppControlTarget, active: () => boolean): () => void {
  const clientId = crypto.randomUUID();
  const controller = new AbortController();
  const { signal } = controller;
  const completed = new Map<string, { outcome: AppControlOutcome; bytes: number }>();
  const link = (value: AppControlLink | null) => { if (target.deviceId) useAppControlLinks.getState().setLink(target.deviceId, value); };
  const origin = () => target.deviceId ? useStore.getState().devices.find(device => device.id === target.deviceId)?.name ?? target.host : undefined;
  let completedBytes = 0;
  let registering: Promise<unknown> | undefined;
  const run = async () => {
    let registered = false;
    let retry = 250;
    link({ state: "connecting" });
    while (!signal.aborted && active()) {
      try {
        if (!registered) {
          registering = registerAppControl(target.host, clientId, target.label, signal);
          await registering;
          registering = undefined;
          registered = true;
          link({ state: "connected" });
        }
        if (signal.aborted || !active()) break;
        const command = await pollAppControl(target.host, clientId, signal);
        if (signal.aborted || !active()) break;
        retry = 250;
        if (!command) continue;
        let outcome = completed.get(command.id)?.outcome;
        if (!outcome) {
          try {
            outcome = { result: await serialized(() => {
              if (Date.now() >= command.expiresAt) throw new Error("App control command expired before execution.");
              return runAppControlExecution(command.id, async () => {
                // The user gets their time to answer. Past it the tool has been
                // told nothing was done, so the question goes too, with a word
                // about what was asked.
                const ask = async (question: ConfirmationOptions) => {
                  const expiresAt = await askingAppControl(target.host, clientId, command.id, signal);
                  const late = new AbortController();
                  const withdraw = () => late.abort();
                  const timer = setTimeout(withdraw, expiresAt - Date.now());
                  signal.addEventListener("abort", withdraw, { once: true });
                  try {
                    const accepted = await confirmAction(question, late.signal);
                    if (!late.signal.aborted || signal.aborted) return accepted;
                  } finally {
                    clearTimeout(timer);
                    signal.removeEventListener("abort", withdraw);
                  }
                  notify({ category: "app", title: "An agent's request ran out of time", body: `${question.message} Nothing was done. Ask the agent again if you want it.` });
                  throw new Error("The user did not answer in time.");
                };
                if (!await confirmAppControlAction(command.action, command.args, origin(), ask)) throw new Error("The action was cancelled in the app.");
                if (signal.aborted || !active()) throw new Error("App control was disabled before execution.");
                return execute(command.action, command.args);
              });
            }) };
          }
          catch (error) { outcome = { error: error instanceof Error ? error.message : "App control command failed." }; }
          const bytes = JSON.stringify(outcome).length * 2;
          completed.set(command.id, { outcome, bytes });
          completedBytes += bytes;
          // Bound retained result data as well as entry count so repeated
          // state snapshots cannot grow the UI's replay cache without limit.
          while (completed.size > 128 || completedBytes > 4 * 1024 * 1024) {
            const oldest = completed.entries().next().value;
            if (!oldest) break;
            completedBytes -= oldest[1].bytes;
            completed.delete(oldest[0]);
            discardAppControlReport(oldest[0]);
          }
        }
        await reportAppControl(target.host, clientId, command.id, outcome, signal);
        await finishAppControlReport(command.id);
      } catch (error) {
        if (signal.aborted || !active()) break;
        // A restarted agent has forgotten this client. Registration is
        // idempotent, and completed command IDs prevent accidental replay.
        registered = false;
        link({ state: "failed", detail: error instanceof Error && error.message ? error.message : "The device agent could not be reached." });
        await pause(retry, signal);
        retry = Math.min(retry * 2, 10000);
      }
    }
  };
  void run();
  return () => {
    controller.abort();
    link(null);
    for (const id of completed.keys()) discardAppControlReport(id);
    // Wait for an in-flight registration to settle before unregistering, so
    // teardown cannot leave a just-registered ghost client behind.
    void Promise.resolve(registering).catch(() => {}).then(() => unregisterAppControl(target.host, clientId)).catch(() => {});
  };
}

export function useAppControl(): void {
  useEffect(() => {
    const cleanups = [initCoreAppControlHandlers(), initTerminalAppControlHandlers(), initDeviceAppControlHandlers(), initEditorAppControlHandlers(), initIntegrationAppControlHandlers(), initWorkflowAppControlHandlers(), initThemeAppControlHandlers(), initAgentSessionsAppControlHandlers(), initSessionMoveAppControlHandlers()];
    return () => cleanups.forEach(cleanup => cleanup());
  }, []);
  const [enabled, setEnabled] = useState(storedEnabled);
  const [grants, setGrants] = useState(readDeviceControlGrants);
  const [pageSession, setPageSession] = useState(0);
  const devices = useStore(state => state.devices);
  const enabledRef = useRef(enabled);
  const grantsRef = useRef(grants);
  useEffect(() => {
    const update = (next: boolean) => { enabledRef.current = next; setEnabled(next); };
    const updateGrants = () => { const next = readDeviceControlGrants(); grantsRef.current = next; setGrants(next); };
    const localChange = (event: Event) => {
      const detail: unknown = event instanceof CustomEvent ? event.detail : undefined;
      if (detail && typeof detail === "object" && "enabled" in detail && typeof detail.enabled === "boolean") update(detail.enabled);
      else update(storedEnabled());
    };
    const storageChange = (event: StorageEvent) => {
      if (event.key === "pzza.mcp.enabled" || event.key === null) update(storedEnabled());
      if (event.key === "pzza.mcp.devices" || event.key === null) updateGrants();
    };
    const restored = (event: PageTransitionEvent) => { if (event.persisted) setPageSession((value) => value + 1); };
    window.addEventListener("pzza:mcp-enabled-changed", localChange);
    window.addEventListener(GRANTS_EVENT, updateGrants);
    window.addEventListener("storage", storageChange);
    window.addEventListener("pageshow", restored);
    return () => {
      window.removeEventListener("pzza:mcp-enabled-changed", localChange);
      window.removeEventListener(GRANTS_EVENT, updateGrants);
      window.removeEventListener("storage", storageChange);
      window.removeEventListener("pageshow", restored);
    };
  }, []);

  // A removed device (or one now at another address) loses its grant.
  useEffect(() => {
    const current = currentDeviceControlGrants(devices, grants);
    if (Object.keys(current).length === Object.keys(grants).length) return;
    try { writeDeviceControlGrants(current); } catch { grantsRef.current = current; setGrants(current); }
  }, [devices, grants]);

  // This device's agent, plus every enabled device allowed to control this
  // window; nothing while window control is off.
  const targets = useMemo<AppControlTarget[]>(() => {
    if (!enabled) return [];
    const base = HAS_TAURI ? "Desktop app" : `Browser (${location.hostname || "local"})`;
    return [
      { id: "local", host: "", label: base },
      ...devices.filter(device => deviceControlAllowed(device, grants)).map(device => ({
        id: `device:${device.id}:${deviceHost(device)}`, host: deviceHost(device), label: `${base} on another device, over SSH`, deviceId: device.id,
      })),
    ];
  }, [enabled, grants, devices]);

  const links = useRef(new Map<string, () => void>());
  useEffect(() => {
    const wanted = new Map(targets.map(target => [target.id, target]));
    for (const [id, stop] of links.current) if (!wanted.has(id)) { stop(); links.current.delete(id); }
    for (const [id, target] of wanted) {
      if (links.current.has(id)) continue;
      const allowed = target.deviceId
        ? () => enabledRef.current && grantsRef.current[target.deviceId ?? ""] === target.host
        : () => enabledRef.current;
      links.current.set(id, startAppControlLink(target, allowed));
    }
  }, [targets, pageSession]);
  useEffect(() => {
    const all = links.current;
    const stopAll = () => { for (const stop of all.values()) stop(); all.clear(); };
    window.addEventListener("pagehide", stopAll);
    return () => { window.removeEventListener("pagehide", stopAll); stopAll(); };
  }, []);
}
