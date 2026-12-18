// The service definitions install.sh writes must never let the service
// manager take a tmux server down with the agent.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const installer = await readFile(new URL("../../install.sh", import.meta.url), "utf8");
const section = (start, end) => {
  const from = installer.indexOf(start);
  const to = installer.indexOf(end, from + start.length);
  assert.ok(from >= 0 && to > from, `${start} block is present`);
  return installer.slice(from, to);
};

test("the systemd unit stops only the agent process, never the tmux server it started", () => {
  const unit = section("<<UNIT", "\nUNIT\n");
  const service = unit.slice(unit.indexOf("[Service]"), unit.indexOf("[Install]"));
  assert.match(service, /^KillMode=process$/m);
  assert.doesNotMatch(service, /^KillMode=(?!process$)/m);
  assert.match(service, /^Restart=on-failure$/m);
  // Existing installs pick the new unit up when the installer runs again.
  const register = section("register_systemd() {", "\n}\n");
  assert.ok(register.indexOf("systemctl --user daemon-reload") > register.indexOf("\nUNIT\n"));
});

test("the launchd job abandons its process group so tmux outlives an agent restart", () => {
  const plist = section("<<PLIST", "\nPLIST\n");
  assert.match(plist, /<key>AbandonProcessGroup<\/key><true\/>/);
});

test("an update restarts a running agent and keeps the port and role it runs with", async () => {
  const register = section("register_systemd() {", "\n}\n");
  // enable --now leaves an agent that already runs on its old files.
  assert.match(register, /systemctl --user restart pzzacode-agent\.service/);
  assert.doesNotMatch(register, /^\s*systemctl --user enable --now/m);
  const settings = section("installed_setting() {", "\nPORT=\"${PORT:-5190}\"");
  assert.match(settings, /\[ "\$\{PZZA_UPDATE:-\}" = 1 \]/);
  assert.match(settings, /\[ -n "\$\{PORT\+x\}" \] \|\| PORT="\$\(installed_setting PORT\)"/);
  assert.match(settings, /\[ -n "\$\{PZZA_SERVER_HOST\+x\}" \] \|\| PZZA_SERVER_HOST="\$\(installed_setting PZZA_SERVER_HOST\)"/);
  // Values read back from a unit or plist are checked like any other.
  assert.match(installer, /if ! \[\[ "\$PORT" =~ \^\[0-9\]\{1,5\}\$ \]\]; then echo "invalid PORT"/);
});
