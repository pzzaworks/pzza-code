import { registerAppControlHandler, registerAppControlState } from "./appControlRuntime";
import { useIntegrationHealth } from "./state/integrationHealth";
import { useMcpSettings } from "./state/mcpSettings";
import { useStore } from "./state/store";
import { deviceHost } from "./devices";

function snapshot() {
  const settings = useMcpSettings.getState();
  const health = useIntegrationHealth.getState();
  return { config: settings.config, loading: settings.loading, error: settings.error,
    installing: settings.busy, notes: settings.notes, batch: health.batch, devices: Object.values(health.devices) };
}
export function initIntegrationAppControlHandlers(): () => void {
  const handlers: Record<string, (args: Readonly<Record<string, unknown>>) => unknown | Promise<unknown>> = {
    get_integrations: async () => { const settings = useMcpSettings.getState(); if (!settings.config && !settings.loading) await settings.load(); return snapshot(); },
    check_integrations: args => {
      const devices = useStore.getState().activeDevices;
      const ids = args.deviceIds as string[] | undefined;
      if (ids?.some(id => !devices.some(device => device.id === id))) throw new Error("Select configured devices for integration checks.");
      const targets = devices.filter(device => !ids || ids.includes(device.id)).map(device => ({ host: deviceHost(device), name: device.name }));
      return { accepted: true, operation: useIntegrationHealth.getState().checkAll(targets, args.fresh !== false) };
    },
    install_integration: args => {
      const settings = useMcpSettings.getState();
      if (settings.busy) throw new Error("An integration installation is already running.");
      void settings.install(args.framework as string).catch(() => {});
      return { accepted: true, ...snapshot() };
    },
    copy_integration_config: async args => { await useMcpSettings.getState().copy(args.framework as string); return { copied: true }; },
  };
  const cleanups = Object.entries(handlers).map(([action, handler]) => registerAppControlHandler(action, handler));
  cleanups.push(registerAppControlState("integrations", snapshot));
  return () => { for (const cleanup of cleanups.reverse()) cleanup(); };
}
