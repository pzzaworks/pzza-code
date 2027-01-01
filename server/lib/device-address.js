// Keeps a device reachable when its LAN address changes.
//
// A device is stored by its SSH target ("devbox" or "user@192.168.64.104") and
// that string is baked into tile ids, snapshots and sessions, so the target
// itself never changes. What changes is where ssh sends it: PzzaCode keeps its
// own ssh config file (~/.ssh/pzzacode/config, included at the top of
// ~/.ssh/config so its values win) with one block per moved device:
//
//   Host devbox
//     HostName devbox.local
//     HostKeyAlias 192.168.64.104
//
// Every ssh the app runs (tiles, tmux, forwarding, remote desktop) picks the
// new address up on its own. HostKeyAlias keeps the host key check against the
// key pinned when the device was first reached, so a new address is only ever
// accepted for the same machine, and every candidate address is checked
// against that pinned key here before it is written.
//
// A device added with its own port or key file gets a block under a name of its
// own (see remember), so the user's other connections to that host stay as
// they are:
//
//   Host pzza-dev-example.com-2222
//     HostName example.com
//     User dev
//     Port 2222
//
// Two ways to a new address: the device's mDNS name (<hostname>.local), which
// follows the device across DHCP changes, and a scan of this machine's local
// subnets for an SSH server that presents the pinned host key.
import { execFile } from "node:child_process";
import dns from "node:dns/promises";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { SSH_TOKEN } from "./shell.js";
import { SSH_MUX_OPTIONS } from "./device-remote.js";

// An error with the HTTP status the route should answer with.
export class DeviceAddressError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const IPV4 = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;
// A DNS name or IPv4 address ssh can be pointed at; never starts with "-".
const ADDRESS = /^[A-Za-z0-9][A-Za-z0-9.-]{0,252}$/;
const HOST_LABEL = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;
const MANAGED_INCLUDE = "~/.ssh/pzzacode/config";
// Scanning a wider subnet than a /22 (1022 hosts) takes too long to be useful.
const WIDEST_PREFIX = 22;
const PROBE_TIMEOUT_MS = 600;
const PROBE_CONCURRENCY = 128;
// Each key scan is a full SSH connection; stay well under rate limits such as
// ufw's "limit" rule (6 connections in 30 s from one address).
const KEYSCAN_CONCURRENCY = 3;
const RESOLVE_TIMEOUT_MS = 3000;

// known_hosts key type -> ssh-keyscan -t type, in preference order.
const KEYSCAN_TYPES = [
  ["ssh-ed25519", "ed25519"],
  ["ecdsa-sha2-nistp256", "ecdsa"],
  ["ecdsa-sha2-nistp384", "ecdsa"],
  ["ecdsa-sha2-nistp521", "ecdsa"],
  ["ssh-rsa", "rsa"],
];

export function isIPv4(value) {
  return IPV4.test(value);
}

/** Private (RFC 1918) IPv4: the addresses a router hands out and may change. */
export function isLanIPv4(value) {
  if (!isIPv4(value)) return false;
  const [a, b] = value.split(".").map(Number);
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

const toInt = (ip) => ip.split(".").reduce((sum, part) => sum * 256 + Number(part), 0);
const toIp = (n) => [24, 16, 8, 0].map((shift) => Math.floor(n / 2 ** shift) % 256).join(".");

/**
 * The addresses to scan: every host of this machine's private IPv4 subnets
 * (narrowed to a /22 around its own address when wider), without its own.
 */
export function localScanTargets(interfaces = os.networkInterfaces()) {
  const own = new Set();
  const targets = new Set();
  for (const entries of Object.values(interfaces)) {
    for (const entry of entries ?? []) {
      if (entry.family !== "IPv4" || entry.internal || !isLanIPv4(entry.address)) continue;
      own.add(entry.address);
      const prefix = Math.max(Number(entry.cidr?.split("/")[1] ?? 24), WIDEST_PREFIX);
      if (prefix > 30) continue;
      const size = 2 ** (32 - prefix);
      const network = Math.floor(toInt(entry.address) / size) * size;
      for (let n = network + 1; n < network + size - 1; n++) targets.add(toIp(n));
    }
  }
  return [...targets].filter((ip) => !own.has(ip));
}

/** The fields of `ssh -G` this module needs. */
export function parseSshConfig(stdout) {
  const values = new Map();
  for (const line of stdout.split("\n")) {
    const match = line.match(/^(\S+)\s+(.*)$/);
    if (match && !values.has(match[1])) values.set(match[1], match[2].trim());
  }
  const hostname = values.get("hostname") ?? "";
  const port = Number(values.get("port") ?? 22);
  const alias = values.get("hostkeyalias");
  const knownHosts = (values.get("userknownhostsfile") ?? "").split(/\s+/).filter(Boolean);
  return {
    hostname,
    port: Number.isInteger(port) && port > 0 ? port : 22,
    hostKeyAlias: alias && alias !== "none" ? alias : undefined,
    knownHosts,
  };
}

/** The name the device's host key is pinned under in known_hosts. */
export function pinnedKeyName({ hostname, port, hostKeyAlias }) {
  if (hostKeyAlias) return hostKeyAlias;
  return port === 22 ? hostname : `[${hostname}]:${port}`;
}

/** key type -> base64 key, from `ssh-keygen -F` or `ssh-keyscan` output. */
export function parseKeyLines(stdout) {
  const keys = new Map();
  for (const line of stdout.split("\n")) {
    if (!line || line.startsWith("#") || line.startsWith("@")) continue;
    const [, type, key] = line.trim().split(/\s+/);
    if (type && key && !keys.has(type)) keys.set(type, key);
  }
  return keys;
}

const hostPart = (target) => target.slice(target.lastIndexOf("@") + 1);

// ---------- PzzaCode's own ssh config ----------

const MANAGED_HEADER = [
  "# Managed by PzzaCode: devices whose address changed on the network, and",
  "# devices added with a port or key file of their own (Host pzza-...).",
  "# HostKeyAlias keeps a moved one checked against the host key it was first",
  "# reached with. Remove its block to go back to the address in ~/.ssh/config.",
];

/** Blocks of the managed file: { host, hostname, hostKeyAlias?, options? }; options are its other lines as written. */
export function parseManaged(text) {
  const blocks = [];
  let current = null;
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    const match = line.startsWith("#") ? null : line.match(/^(\S+)\s+(.+)$/);
    if (!match) continue;
    const key = match[1].toLowerCase();
    if (key === "host") blocks.push(current = { host: match[2] });
    else if (current && key === "hostname") current.hostname = match[2];
    else if (current && key === "hostkeyalias") current.hostKeyAlias = match[2];
    else if (current) (current.options ??= []).push(line);
  }
  return blocks.filter((block) => block.hostname && (block.hostKeyAlias || block.options));
}

export function formatManaged(blocks) {
  const body = blocks.map((block) => [
    `Host ${block.host}`,
    `  HostName ${block.hostname}`,
    ...(block.hostKeyAlias ? [`  HostKeyAlias ${block.hostKeyAlias}`] : []),
    ...(block.options ?? []).map((line) => `  ${line}`),
    "",
  ].join("\n"));
  return `${MANAGED_HEADER.join("\n")}\n\n${body.join("\n")}`;
}

const INCLUDE_LINE = /^\s*Include\s+\S*pzzacode\/config\s*$/im;

/** ~/.ssh/config with the managed include on top, or null when it is there. */
export function withManagedInclude(config) {
  if (INCLUDE_LINE.test(config)) return null;
  const head = "# Added by PzzaCode: addresses of devices that moved. Keep it above every Host block.\n" +
    `Include ${MANAGED_INCLUDE}\n`;
  return config ? `${head}\n${config}` : head;
}

// A key file as it may stand in an ssh config, quoted there.
export const KEY_FILE = /^~?\/[^"\\\x00-\x1f\x7f]{1,1024}$/;
// ssh expands %-tokens in these values.
const literal = (value) => value.replaceAll("%", "%%");

// Writes through a symlink (dotfile managers) into its target, atomically,
// keeping the file's mode (0600 for a new one).
async function writeAtomic(file, text) {
  let real = file;
  try { real = await fs.realpath(file); } catch (error) { if (error.code !== "ENOENT") throw error; }
  let mode = 0o600;
  try { mode = (await fs.stat(real)).mode & 0o777; } catch (error) { if (error.code !== "ENOENT") throw error; }
  const temporary = path.join(path.dirname(real), `.${path.basename(real)}.pzza-${process.pid}-${Date.now()}`);
  await fs.writeFile(temporary, text, { mode });
  try { await fs.rename(temporary, real); }
  catch (error) { await fs.rm(temporary, { force: true }); throw error; }
}

async function readText(file) {
  try { return await fs.readFile(file, "utf8"); }
  catch (error) { if (error.code === "ENOENT") return ""; throw error; }
}

// ---------- probes ----------

function runFile(command, args, { timeout = 8000, maxBuffer = 64 * 1024 } = {}) {
  return new Promise((resolve) => {
    execFile(command, args, { timeout, maxBuffer }, (error, stdout) => resolve({ ok: !error, stdout: String(stdout ?? "") }));
  });
}

function probePort(ip, port, timeout = PROBE_TIMEOUT_MS) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: ip, port });
    const done = (open) => { socket.destroy(); resolve(open); };
    socket.setTimeout(timeout, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

async function resolveName(name) {
  let timer;
  const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve(null), RESOLVE_TIMEOUT_MS); });
  try {
    return await Promise.race([dns.lookup(name, { family: 4 }).then((result) => result.address, () => null), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

// Runs `work` over `items` with at most `limit` in flight; stops handing out
// items once `stop()` is true.
async function eachLimited(items, limit, work, stop = () => false) {
  let next = 0;
  const worker = async () => {
    while (next < items.length && !stop()) await work(items[next++]);
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

// ---------- the service ----------

/**
 * Address handling for SSH devices. Everything that touches the system comes
 * in through `deps` so tests can run it without a network or a real ~/.ssh.
 */
export function createDeviceAddress(deps = {}) {
  const sshDir = deps.sshDir ?? path.join(os.homedir(), ".ssh");
  const run = deps.run ?? runFile;
  const probe = deps.probe ?? probePort;
  const resolve = deps.resolve ?? resolveName;
  const scanTargets = deps.scanTargets ?? (() => localScanTargets());
  const managedFile = path.join(sshDir, "pzzacode", "config");
  const userConfig = path.join(sshDir, "config");
  let writing = Promise.resolve();

  const checkTarget = (target) => {
    if (typeof target !== "string" || !SSH_TOKEN.test(target)) throw new DeviceAddressError(400, "Invalid device host");
  };

  async function sshConfig(target) {
    const { ok, stdout } = await run("ssh", ["-G", "--", target], { timeout: 5000 });
    const config = ok ? parseSshConfig(stdout) : null;
    if (!config?.hostname) throw new DeviceAddressError(503, `Could not read the SSH settings for ${target}.`);
    return config;
  }

  async function pinnedKeys(config) {
    const name = pinnedKeyName(config);
    for (const file of config.knownHosts) {
      const { stdout } = await run("ssh-keygen", ["-F", name, "-f", file], { timeout: 5000 });
      const keys = parseKeyLines(stdout);
      if (keys.size) return keys;
    }
    return new Map();
  }

  // One key type, so a check costs one SSH connection.
  async function presentsKey(address, port, pinned) {
    const [type, scanType] = KEYSCAN_TYPES.find(([known]) => pinned.has(known)) ?? [];
    if (!type) return false;
    const { stdout } = await run("ssh-keyscan", ["-T", "3", "-p", String(port), "-t", scanType, address], { timeout: 6000 });
    return parseKeyLines(stdout).get(type) === pinned.get(type);
  }

  // <hostname>.local when it reaches the same machine.
  async function mdnsName(name, port, pinned) {
    const label = name.split(".")[0];
    if (!HOST_LABEL.test(label)) return null;
    const candidate = `${label.toLowerCase()}.local`;
    if (!await resolve(candidate)) return null;
    return await presentsKey(candidate, port, pinned) ? candidate : null;
  }

  // The device's own host name, over SSH at `address` with the key checked
  // against the pinned one.
  async function remoteHostname(target, config, address) {
    // ssh keeps the first value of an option, so the overrides go first.
    const overrides = address ? ["-o", `HostName=${address}`, "-o", `HostKeyAlias=${pinnedKeyName(config)}`, "-o", "ControlMaster=no"] : [];
    const { ok, stdout } = await run("ssh", [...overrides, ...SSH_MUX_OPTIONS, "--", target, "hostname"], { timeout: 8000, maxBuffer: 4096 });
    const name = stdout.trim().split("\n")[0] ?? "";
    return ok && /^[A-Za-z0-9.-]{1,253}$/.test(name) ? name : null;
  }

  async function managedBlocks() {
    return parseManaged(await readText(managedFile));
  }

  /**
   * Where `target` goes now, whether PzzaCode moved it, and, when it sits on
   * a LAN address that can change, the mDNS name that would follow it.
   */
  async function describe(target) {
    checkTarget(target);
    const config = await sshConfig(target);
    const managed = (await managedBlocks()).some((block) => block.host === hostPart(target) && block.hostKeyAlias);
    const lanIp = isLanIPv4(config.hostname);
    const pinned = await pinnedKeys(config);
    let stableName = null;
    if (lanIp && pinned.size) {
      const name = await remoteHostname(target, config);
      if (name) stableName = await mdnsName(name, config.port, pinned);
    }
    return { target, address: config.hostname, port: config.port, managed, lanIp, pinned: pinned.size > 0, stableName };
  }

  /**
   * Looks for the machine behind `target` on the local network by its pinned
   * host key: first its mDNS name, then every SSH server on this machine's
   * subnets.
   */
  async function locate(target) {
    checkTarget(target);
    const config = await sshConfig(target);
    const pinned = await pinnedKeys(config);
    if (!pinned.size) throw new DeviceAddressError(409, `PzzaCode has no saved host key for ${target}, so it cannot tell it apart from other machines. Connect to it over SSH once first.`);
    const name = hostPart(target);
    if (!isIPv4(name) && !name.endsWith(".local")) {
      const stable = await mdnsName(name, config.port, pinned);
      if (stable) return { found: true, address: stable, ip: await resolve(stable), stableName: stable };
    }
    const open = [];
    const targets = scanTargets();
    await eachLimited(targets, PROBE_CONCURRENCY, async (ip) => { if (await probe(ip, config.port)) open.push(ip); });
    let found = null;
    await eachLimited(open, KEYSCAN_CONCURRENCY, async (ip) => {
      if (await presentsKey(ip, config.port, pinned)) found ??= ip;
    }, () => found !== null);
    if (!found) return { found: false, scanned: targets.length };
    const hostname = await remoteHostname(target, config, found);
    const stableName = hostname ? await mdnsName(hostname, config.port, pinned) : null;
    return { found: true, address: stableName ?? found, ip: found, stableName };
  }

  // Changes the managed file's blocks and makes sure ~/.ssh/config reads it.
  async function writeManaged(change) {
    const write = writing.then(async () => {
      await fs.mkdir(path.dirname(managedFile), { recursive: true, mode: 0o700 });
      await writeAtomic(managedFile, formatManaged(change(await managedBlocks())));
      const updated = withManagedInclude(await readText(userConfig));
      if (updated !== null) {
        await fs.mkdir(sshDir, { recursive: true, mode: 0o700 });
        await writeAtomic(userConfig, updated);
      }
    });
    writing = write.catch(() => {});
    await write;
  }

  /**
   * The ssh name that reaches `target` on `port` with the key file `identity`
   * from now on: the target itself when its own ssh settings say the same,
   * else a name of PzzaCode's own.
   */
  async function remember(target, { port, identity } = {}) {
    checkTarget(target);
    if (port && (!Number.isInteger(port) || port < 1 || port > 65535)) throw new DeviceAddressError(400, "Invalid port");
    if (identity && !KEY_FILE.test(identity)) throw new DeviceAddressError(400, "Enter the full path of the key file.");
    const { ok, stdout } = await run("ssh", ["-G", "--", target], { timeout: 5000 });
    const config = ok ? parseSshConfig(stdout) : null;
    if (!config?.hostname) throw new DeviceAddressError(503, `Could not read the SSH settings for ${target}.`);
    const values = (key) => stdout.split("\n").filter((line) => line.startsWith(`${key} `)).map((line) => line.slice(key.length + 1).trim());
    const expand = (file) => file.startsWith("~/") ? path.join(path.dirname(sshDir), file.slice(2)) : file;
    const samePort = !port || port === config.port;
    if (samePort && (!identity || values("identityfile").some((file) => expand(file) === expand(identity)))) return target;
    const [user] = values("user");
    const host = `pzza-${target.replace("@", "-")}-${port || config.port}`;
    if (!SSH_TOKEN.test(host)) throw new DeviceAddressError(400, "The SSH target is too long. Add it to ~/.ssh/config under a shorter name.");
    // How the target is reached otherwise (a jump host) comes along.
    const proxy = [["proxyjump", "ProxyJump"], ["proxycommand", "ProxyCommand"]].flatMap(([key, name]) =>
      values(key).filter((value) => value && value !== "none").slice(0, 1).map((value) => `${name} ${value}`));
    const block = {
      host,
      hostname: literal(config.hostname),
      ...(config.hostKeyAlias ? { hostKeyAlias: config.hostKeyAlias } : {}),
      options: [
        ...(user ? [`User ${user}`] : []),
        `Port ${port || config.port}`,
        ...(identity ? [`IdentityFile "${literal(identity)}"`] : []),
        ...proxy,
      ],
    };
    await writeManaged((blocks) => [...blocks.filter((item) => item.host !== host), block]);
    return host;
  }

  /**
   * Sends `target` to `address` from now on, once the machine there has shown
   * the pinned host key. Going back to the address the key was pinned under
   * removes PzzaCode's entry instead.
   */
  async function apply(target, address) {
    checkTarget(target);
    if (typeof address !== "string" || !ADDRESS.test(address) || address.includes("..")) throw new DeviceAddressError(400, "Enter an IP address or a host name.");
    const config = await sshConfig(target);
    const pinned = await pinnedKeys(config);
    if (!pinned.size) throw new DeviceAddressError(409, `PzzaCode has no saved host key for ${target}. Connect to it over SSH once first.`);
    if (!await presentsKey(address, config.port, pinned)) {
      throw new DeviceAddressError(409, `The machine at ${address} is not ${target}: it did not show the host key saved for it.`);
    }
    const keyAlias = pinnedKeyName(config);
    const host = hostPart(target);
    await writeManaged((blocks) => {
      // A device with a port or key of its own keeps them wherever it goes.
      const options = blocks.find((block) => block.host === host)?.options;
      const others = blocks.filter((block) => block.host !== host);
      return address === keyAlias && !options ? others : [...others, { host, hostname: address, hostKeyAlias: keyAlias, ...(options ? { options } : {}) }];
    });
    return { target, address };
  }

  return { describe, locate, apply, remember };
}

export const deviceAddress = createDeviceAddress();
