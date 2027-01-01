// Install the agent on a remote device the user already has SSH access to. We
// only take their SSH details; the whole install runs over that connection:
// push the agent files, then run install.sh on the device. Progress streams
// back line by line as chunked text.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import { APP_VERSION, REPO_ROOT } from "./config.js";
import { SSH_TOKEN, sshBaseArgs } from "./shell.js";
import { cors } from "./http.js";
import { KEY_FILE, deviceAddress } from "./device-address.js";

// install.sh exits with this when something needs root and sudo needs a
// password. The dialog then opens a terminal that runs the same install with
// PZZA_INSTALL_RESULT=<id>, where sudo asks, and this stream waits for that
// run's result on the device and ends like any other install.
export const NEEDS_TERMINAL_EXIT = 10;
/** The line that hands the install to a terminal; the dialog reads the run's id from it. */
export const needsTerminalLine = (id) => `==> NEEDS TERMINAL ${id} - type the device password in the terminal; this continues on its own.`;
/** The line that names the ssh host the device is reached by from now on, when that is not the target itself. */
export const deviceHostLine = (host) => `==> DEVICE HOST ${host}`;
/** How often, and for how long, the device is asked how the terminal's install went. */
const RESULT_POLL_MS = 2000;
const RESULT_WAIT_MS = 30 * 60 * 1000;
// Read through sh: the device's login shell may be fish or csh.
const READ_RESULT = `sh -c 'cat "\${XDG_CONFIG_HOME:-\$HOME/.config}/pzzacode/install-result" 2>/dev/null; true'`;

/** The run's outcome from the device's result file: "ok", "failed", or null while it is not this run's yet. */
export function parseInstallResult(text, id) {
  const [status, runId] = String(text).trim().split(/\s+/);
  if (runId !== id) return null;
  return status === "ok" || status === "failed" ? status : null;
}

/** Devices being installed on now: two installs at once would replace each other's files. */
const installing = new Set();

export function installAgent(opts, res, { remember = deviceAddress.remember } = {}) {
  cors(res);
  res.writeHead(200, {
    "Content-Type": "text/plain; charset=utf-8",
    "Cache-Control": "no-cache",
  });
  const say = (line) => res.write(String(line).replace(/\r/g, ""));

  const target = String(opts.target || "").trim();
  if (!SSH_TOKEN.test(target)) {
    say("ERROR: invalid SSH target\n");
    return res.end();
  }
  const port = opts.port ? Number(opts.port) : 0;
  if (opts.port && (!Number.isInteger(port) || port < 1 || port > 65535)) {
    say("ERROR: invalid port\n");
    return res.end();
  }
  const identity = opts.identity ? String(opts.identity) : "";
  if (identity && !KEY_FILE.test(identity)) {
    say("ERROR: enter the full path of the identity file\n");
    return res.end();
  }
  const serverHost = opts.serverHost ? String(opts.serverHost) : "";
  if (serverHost && !SSH_TOKEN.test(serverHost)) {
    say("ERROR: invalid source host\n");
    return res.end();
  }
  // An update keeps the port and role the device's agent runs with (install.sh PZZA_UPDATE).
  if (opts.update !== undefined && typeof opts.update !== "boolean") {
    say("ERROR: invalid update flag\n");
    return res.end();
  }
  const update = opts.update === true;
  if (update && (opts.serverHost || opts.agentPort !== undefined)) {
    say("ERROR: an update keeps the device's own port and role\n");
    return res.end();
  }
  const agentPort = opts.agentPort === undefined ? 5190 : Number(opts.agentPort);
  if (!Number.isInteger(agentPort) || agentPort < 1 || agentPort > 65535) {
    say("ERROR: invalid agent port\n");
    return res.end();
  }
  if (installing.has(target)) {
    say(`ERROR: PzzaCode is already being installed on ${target}\n`);
    return res.end();
  }
  installing.add(target);
  const base = sshBaseArgs({ port, identity });
  let disconnected = false;
  res.on("close", () => { disconnected = true; });

  // A command whose output is read, not streamed to the dialog.
  const readSsh = (remoteCmd) =>
    new Promise((resolve) => {
      const p = spawn("ssh", [...base, target, remoteCmd]);
      let out = "";
      p.stdout.setEncoding("utf8").on("data", (text) => { out += text; });
      p.on("error", () => resolve(""));
      p.on("close", () => resolve(out));
    });

  // Waits for the terminal's install (see NEEDS_TERMINAL_EXIT) to leave its result.
  const waitForTerminal = async (id) => {
    const deadline = Date.now() + RESULT_WAIT_MS;
    while (!disconnected && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, RESULT_POLL_MS));
      const result = parseInstallResult(await readSsh(READ_RESULT), id);
      if (result) return result;
    }
    return disconnected ? "disconnected" : "timeout";
  };

  const runSsh = (remoteCmd) =>
    new Promise((resolve) => {
      const p = spawn("ssh", [...base, target, remoteCmd]);
      p.stdout.setEncoding("utf8").on("data", say);
      p.stderr.setEncoding("utf8").on("data", say);
      p.on("error", (e) => {
        say(`ERROR: ${e.message}\n`);
        resolve(1);
      });
      // No exit code: a signal ended ssh, so the command did not finish.
      p.on("close", (code) => resolve(code ?? 1));
    });

  // The port and key file reached the device for this install; every later
  // connection needs them as well.
  const finish = async () => {
    if (!update && (port || identity)) {
      try {
        const host = await remember(target, { port, identity });
        if (host !== target) say(`\n${deviceHostLine(host)}\n`);
      } catch (error) {
        say(`\nERROR: the agent is installed, but how to reach the device could not be saved in ~/.ssh/pzzacode/config: ${error.message}\n`);
        return res.end();
      }
    }
    say(`\n==> DONE - agent installed on ${target}.\n`);
    return res.end();
  };

  (async () => {
    say(`==> Connecting to ${target} ...\n`);
    if ((await runSsh("echo pzza-ok")) !== 0) {
      say("ERROR: could not SSH in. Set up key-based access first (e.g. ssh-copy-id).\n");
      return res.end();
    }
    say("Connected.\n\n==> Transferring agent files ...\n");

    // The agent entry, its lib/ modules and package manifest, plus the MCP
    // server and installer. Explicit paths so no node_modules is ever shipped.
    // The lockfiles pin the versions npm ci installs on the device (and
    // server/package.json's allowScripts lets npm run node-pty's native build).
    const files = [
      "server/index.js",
      "server/lib",
      "server/package.json",
      "server/package-lock.json",
      "mcp/server.js",
      "mcp/lib",
      "mcp/package.json",
      "mcp/package-lock.json",
      "install.sh",
    ];
    const missing = files.filter((file) => !existsSync(path.join(REPO_ROOT, file)));
    if (missing.length) {
      say(`ERROR: this PzzaCode build is missing agent files: ${missing.join(", ")}\n`);
      return res.end();
    }
    // macOS tar adds Apple metadata (extended attributes, ._ files) that GNU
    // tar on the device warns about line by line; leave it out.
    const darwin = process.platform === "darwin";
    const tar = spawn("tar", [...(darwin ? ["--no-mac-metadata", "--no-xattrs"] : []), "-czf", "-", "-C", REPO_ROOT, ...files], {
      env: darwin ? { ...process.env, COPYFILE_DISABLE: "1" } : process.env,
    });
    const ssh = spawn("ssh", [
      ...base,
      target,
      "mkdir -p ~/pzzacode-agent && tar xzf - -C ~/pzzacode-agent",
    ]);
    tar.stderr.setEncoding("utf8").on("data", say);
    ssh.stderr.setEncoding("utf8").on("data", say);
    // ssh can end before it has read everything; its exit code reports that.
    ssh.stdin.on("error", () => {});
    tar.stdout.pipe(ssh.stdin);
    const packed = new Promise((r) => {
      tar.on("error", () => r(1));
      tar.on("close", (c) => r(c ?? 1));
    });
    const xfer = await new Promise((r) => {
      ssh.on("error", () => r(1));
      ssh.on("close", (c) => r(c ?? 1));
    });
    if (xfer !== 0) tar.kill();
    if (xfer !== 0 || (await packed) !== 0) {
      say("ERROR: file transfer failed.\n");
      return res.end();
    }
    say("Files in ~/pzzacode-agent\n\n==> Running installer on the device (may take a minute) ...\n");

    // `env` sets the variables in any login shell (csh has no VAR=value prefix).
    const version = APP_VERSION ? `PZZA_VERSION=${APP_VERSION} ` : "";
    const code = await runSsh(
      update ? `env ${version}PZZA_UPDATE=1 sh ~/pzzacode-agent/install.sh` : `env ${version}PORT=${agentPort} PZZA_SERVER_HOST=${serverHost} sh ~/pzzacode-agent/install.sh`,
    );
    if (code === NEEDS_TERMINAL_EXIT) {
      const id = randomBytes(16).toString("hex");
      say(`\n${needsTerminalLine(id)}\n`);
      const result = await waitForTerminal(id);
      if (result === "disconnected") return res.end();
      if (result !== "ok") {
        say(result === "timeout"
          ? "\nERROR: the install in the terminal did not finish within 30 minutes.\n"
          : "\nERROR: the install in the terminal failed. Its output is in that terminal.\n");
        return res.end();
      }
      return finish();
    }
    if (code !== 0) {
      say(`\nERROR: installer exited with code ${code}\n`);
      return res.end();
    }
    return finish();
  })().finally(() => installing.delete(target));
}
