import test from 'node:test';
import assert from 'node:assert/strict';
import { APP_COMMANDS, validateAppCommand } from '../lib/app-control-schema.js';
import { DEVICE_APP_COMMANDS, DEVICE_HUB_TABS } from '../lib/app-control-device-schema.js';
import { APP_TOOLS } from '../../mcp/lib/app-tools.js';

test('device UI actions share validated schemas with the actual app tool catalog', () => {
  for (const [action, schema] of Object.entries(DEVICE_APP_COMMANDS)) {
    assert.equal(APP_COMMANDS[action], schema);
    const tool = APP_TOOLS.find(tool => tool.name === `app_${action}`);
    assert.ok(tool, action);
    assert.ok(tool.inputSchema.properties.clientId && !tool.inputSchema.required.includes('clientId'));
    assert.equal(tool.inputSchema.additionalProperties, false);
  }
});

test('saved device preferences validate nested sync choices, paths, permissions and bounded collections', () => {
  const args = { root: '~/Projects', devicesOff: ['device'], options: { stashDirty: false, repos: [{ id: 'project', enabled: false, env: false }], envExclude: ['local'] } };
  assert.deepEqual(validateAppCommand('configure_sync', args), args);
  assert.throws(() => validateAppCommand('configure_sync', { root: '/' }), /Invalid/);
  assert.throws(() => validateAppCommand('configure_sync', { options: { execute: 'command' } }), /Unknown/);
  assert.throws(() => validateAppCommand('configure_sync', { options: { repos: [{ id: 'project', enabled: 'yes', env: true }] } }), /Invalid/);
  assert.throws(() => validateAppCommand('configure_sync', { devicesOff: Array(65).fill('device') }), /Invalid/);
  const choices = { options: { repos: [{ id: 'project', enabled: true, env: true, copyTo: ['devbox'] }], deviceClone: [{ deviceId: 'devbox', mode: 'chosen' }] } };
  assert.deepEqual(validateAppCommand('configure_sync', choices), choices);
  assert.throws(() => validateAppCommand('configure_sync', { options: { deviceClone: [{ deviceId: 'devbox', mode: 'some' }] } }), /Invalid/);
  assert.throws(() => validateAppCommand('configure_sync', { options: { deviceClone: [{ deviceId: 'devbox' }] } }), /mode is required/);
  assert.throws(() => validateAppCommand('configure_sync', { options: { repos: [{ id: 'project', enabled: true, env: true, copyTo: ['devbox', 'devbox'] }] } }), /unique/);
  assert.throws(() => validateAppCommand('configure_sync', { options: { repos: [{ id: 'project', enabled: true, env: true, copyTo: [''] }] } }), /Invalid/);
  assert.throws(() => validateAppCommand('configure_remote_desktop', { serverId: 'device', password: 'disallowed' }), /Unknown/);
  assert.throws(() => validateAppCommand('configure_quick_chat', { agent: 'unknown' }), /Invalid/);
  assert.throws(() => validateAppCommand('install_update', {}), /version/);
  assert.deepEqual(validateAppCommand('install_update', { version: '0.2.30' }), { version: '0.2.30' });
});

test('Devices hub actions validate tabs, device IDs and bounded preference changes', () => {
  assert.deepEqual(validateAppCommand('open_device_hub', {}), {});
  for (const tab of DEVICE_HUB_TABS) assert.deepEqual(validateAppCommand('open_device_hub', { deviceId: 'devbox', tab }), { deviceId: 'devbox', tab });
  assert.throws(() => validateAppCommand('open_device_hub', { tab: 'terminal' }), /Invalid/);
  assert.throws(() => validateAppCommand('open_device_hub', { deviceId: '' }), /Invalid/);
  assert.throws(() => validateAppCommand('open_device_hub', { deviceId: 'dev\nbox' }), /Invalid/);
  const prefs = { liveStats: false, menuMeters: true, interval: 2500, pausedDevices: ['devbox'], docker: false };
  assert.deepEqual(validateAppCommand('configure_device_hub', prefs), prefs);
  assert.deepEqual(validateAppCommand('configure_device_hub', { pausedDevices: [] }), { pausedDevices: [] });
  assert.throws(() => validateAppCommand('configure_device_hub', { interval: 500 }), /Invalid/);
  assert.throws(() => validateAppCommand('configure_device_hub', { interval: 2500.5 }), /Invalid/);
  assert.throws(() => validateAppCommand('configure_device_hub', { liveStats: 'off' }), /Invalid/);
  assert.throws(() => validateAppCommand('configure_device_hub', { pausedDevices: ['devbox', 'devbox'] }), /unique/);
  assert.throws(() => validateAppCommand('configure_device_hub', { pausedDevices: Array.from({ length: 65 }, (_, i) => `device-${i}`) }), /Invalid/);
  assert.throws(() => validateAppCommand('configure_device_hub', { polling: true }), /Unknown/);
  const tools = Object.fromEntries(APP_TOOLS.map(tool => [tool.name, tool]));
  assert.equal(tools.app_open_device_hub.annotations.destructiveHint, false);
  assert.equal(tools.app_configure_device_hub.annotations.destructiveHint, false);
});

test('the Devices menu and the Devices settings pages are reachable by app control', () => {
  assert.deepEqual(validateAppCommand('open_menu', { menu: 'devices', open: true }), { menu: 'devices', open: true });
  for (const section of ['devices', 'live-stats', 'ports', 'remote', 'sync', 'device-health', 'mcp']) {
    assert.deepEqual(validateAppCommand('open_settings', { section }), { section });
  }
  assert.deepEqual(validateAppCommand('open_settings', { section: 'devices', page: 'devbox' }), { section: 'devices', page: 'devbox' });
  assert.deepEqual(validateAppCommand('open_settings', { section: 'sync', page: 'preferences' }), { section: 'sync', page: 'preferences' });
  assert.throws(() => validateAppCommand('open_settings', { section: 'devices', page: 'x'.repeat(129) }), /Invalid/);
  assert.throws(() => validateAppCommand('open_settings', { section: 'connections' }), /Invalid/);
});

test('the Devices hub tab list in the schema matches the app', async () => {
  const { readFile } = await import('node:fs/promises');
  const source = await readFile(new URL('../../src/state/deviceHub.ts', import.meta.url), 'utf8');
  const declared = source.match(/DEVICE_HUB_TABS = \[([^\]]*)\]/)?.[1];
  assert.ok(declared, 'DEVICE_HUB_TABS is declared in src/state/deviceHub.ts');
  assert.deepEqual([...declared.matchAll(/"([a-z-]+)"/g)].map(match => match[1]), DEVICE_HUB_TABS);
});
