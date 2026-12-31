// Whether the agents of this device work with the user's browser by default.
// Claude Code keeps that choice per device, so a bot that moves to another one
// would lose its browser; it is started there with the same choice instead and
// reaches the browser here through its own account.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const isOn = (file) => {
  try { return JSON.parse(fs.readFileSync(file, "utf8"))?.claudeInChromeDefaultEnabled === true; } catch { return false; }
};

/** Read each time: the user may change it while the app runs. */
export function browserOnHere(home = os.homedir()) {
  let folders = [];
  try { folders = fs.readdirSync(home).filter(name => /^\.claude(-[^/]+)?$/.test(name)); } catch { /* no home to read */ }
  return [path.join(home, ".claude.json"), ...folders.map(name => path.join(home, name, ".claude.json"))].some(isOn);
}
