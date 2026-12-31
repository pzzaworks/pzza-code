// Which PzzaCode another device runs, so the app can bring it up to its own
// version (src/deviceUpdates.ts). install.sh leaves the version of the app that
// installed it next to the agent, once that agent answers.
import { APP_VERSION } from "./config.js";
import { DeviceHubError, hubFailure, hubHost, runDeviceShell } from "./device-remote.js";

const NOT_INSTALLED = 3;
const READ_VERSION = `dir="$HOME/pzzacode-agent"; [ -f "$dir/server/index.js" ] || exit ${NOT_INSTALLED}; cat "$dir/version" 2>/dev/null; exit 0`;
const VERSION = /^\d{1,6}\.\d{1,6}\.\d{1,6}$/;

/** Whether `version` is older than `own`. An agent from before versions were kept is. */
export function isBehind(version, own) {
  if (!VERSION.test(own)) return false;
  if (!version) return true;
  const theirs = version.split("."), ours = own.split(".");
  const at = ours.findIndex((part, index) => part !== theirs[index]);
  return at >= 0 && Number(theirs[at]) < Number(ours[at]);
}

/**
 * What a device runs. Only an older one is `behind`: two computers with
 * different versions of the app must not keep replacing each other's agent.
 */
export async function deviceVersion(host, { own = APP_VERSION, run = runDeviceShell } = {}) {
  const { code, stdout } = await run(host, READ_VERSION);
  const current = own || null;
  if (code === NOT_INSTALLED) return { installed: false, version: null, current, behind: false };
  if (code !== 0) throw new DeviceHubError(503, "Could not read the PzzaCode version of that device.");
  const text = stdout.trim();
  const version = VERSION.test(text) ? text : null;
  return { installed: true, version, current, behind: isBehind(version, own) };
}

export async function deviceVersionRouter(req, res, url, json, read = deviceVersion) {
  if (url.pathname !== "/agent/version" || req.method !== "GET") return false;
  try {
    const host = hubHost(url.searchParams.get("host"));
    if (!host) throw new DeviceHubError(400, "Choose another device.");
    json(res, 200, await read(host));
  } catch (error) { hubFailure(json, res, error, "Could not read the PzzaCode version of that device."); }
  return true;
}
