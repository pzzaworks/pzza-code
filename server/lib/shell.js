// Subprocess helpers. Every shell-out the agent does goes through here, so the
// source/receiver split (run locally vs hop over ssh to the devbox) lives in
// one place.
import { execFile } from "node:child_process";
import { DEVBOX, IS_CLIENT } from "./config.js";
import { MORE_PATH, remoteShell } from "./remote-shell.js";

// [user@]host or an ssh-config alias. Kept strict so it is safe to interpolate,
// and it may not start with "-" or ssh would read it as an option.
export const SSH_TOKEN = /^[A-Za-z0-9._][A-Za-z0-9._@-]{0,127}$/;

// Single-quote a value for safe embedding in a remote shell command string.
export function shQuote(v) {
  return `'${String(v).replace(/'/g, `'\\''`)}'`;
}

// The remote shell command that runs a script under the device's own Node.js,
// also where a non-login SSH shell has no node on its PATH (install.sh puts it
// in ~/.local/bin). `missing` runs when there is none.
export function remoteNodeCommand(script, missing) {
  const firstOf = (paths) => `for runtime in ${paths}; do test -x "$runtime" && echo "$runtime" && break; done`;
  return remoteShell(`pzza_node=$(command -v node 2>/dev/null || ${firstOf('"$HOME/.local/bin/node" /opt/homebrew/bin/node /usr/local/bin/node /usr/bin/node')}); ` +
    `[ -n "$pzza_node" ] || pzza_node=$(${firstOf('"$HOME"/.nvm/versions/node/*/bin/node')}); ` +
    `if [ -n "$pzza_node" ]; then ${MORE_PATH}; exec "$pzza_node" -e ${shQuote(script)}; else ${MORE_PATH}; ${missing}; fi`, [], { morePath: false });
}

export function deviceEnv(host, environment = process.env) {
  const env = { ...environment };
  if (env.PZZA_TMUX_SOCKET !== undefined) delete env.TMUX;
  if (host) delete env.PZZA_TMUX_SOCKET;
  return env;
}

// Run a command string either locally (source) or on the devbox over ssh.
export function sh(remote, cb) {
  // ConnectTimeout keeps a command to an unreachable source device from hanging
  // on the OS default (~75s+); every other server ssh helper already sets it.
  if (IS_CLIENT) execFile("ssh", ["-o", "BatchMode=yes", "-o", "ConnectTimeout=8", DEVBOX, remoteShell(remote)], { env: deviceEnv(DEVBOX) }, cb);
  else execFile("sh", ["-c", remote], { env: deviceEnv("") }, cb);
}

// Run a command on a specific device: locally/on the connected device when host
// is empty, else over SSH to that host.
export function shOn(host, remote, cb) {
  if (!host) return sh(remote, cb);
  execFile(
    "ssh",
    ["-o", "BatchMode=yes", "-o", "ConnectTimeout=8", "-o", "StrictHostKeyChecking=yes", host, remoteShell(remote)],
    { env: deviceEnv(host) },
    cb,
  );
}

export function sshBaseArgs({ port, identity }) {
  const args = [
    "-o",
    "BatchMode=yes",
    "-o",
    "ConnectTimeout=8",
    "-o",
    "StrictHostKeyChecking=yes",
  ];
  if (port) args.push("-p", String(port));
  if (identity) args.push("-i", identity);
  return args;
}

// Run a command and collect its result as { ok, output, error }.
export function run(cmd, args, options = {}) {
  return new Promise((resolve) => {
    execFile(cmd, args, options, (err, stdout, stderr) => {
      resolve({
        ok: !err,
        output: `${stdout || ""}${stderr || ""}`.trim(),
        error: err ? err.message : null,
      });
    });
  });
}

// Run a diagnostic command, returning trimmed stdout or null on failure/timeout.
export function runCheck(cmd, args) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: 6000 }, (err, stdout) =>
      resolve(err ? null : String(stdout).trim()),
    );
  });
}
