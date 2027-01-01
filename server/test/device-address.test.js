import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  DeviceAddressError, createDeviceAddress, formatManaged, isLanIPv4, localScanTargets, parseKeyLines,
  parseManaged, parseSshConfig, pinnedKeyName, withManagedInclude,
} from "../lib/device-address.js";

const ED_KEY = "AAAAC3NzaC1lZDI1NTE5AAAAIA14devicekey";
const OTHER_KEY = "AAAAC3NzaC1lZDI1NTE5AAAAIOTHERmachine";

test("only private IPv4 counts as a LAN address that can move", () => {
  for (const ip of ["10.1.2.3", "172.16.0.9", "172.31.255.1", "192.168.64.104"]) assert.equal(isLanIPv4(ip), true, ip);
  for (const ip of ["172.32.0.1", "100.101.102.103", "8.8.8.8", "devbox.local", "192.168.1", "256.1.1.1"]) assert.equal(isLanIPv4(ip), false, ip);
});

test("scan targets cover the subnet, cap it at a /22 and skip this machine", () => {
  const small = localScanTargets({ en0: [{ family: "IPv4", internal: false, address: "192.168.1.20", cidr: "192.168.1.20/24" }] });
  assert.equal(small.length, 253);
  assert.ok(small.includes("192.168.1.1") && small.includes("192.168.1.254"));
  assert.ok(!small.includes("192.168.1.20") && !small.includes("192.168.1.0") && !small.includes("192.168.1.255"));

  const wide = localScanTargets({ en0: [{ family: "IPv4", internal: false, address: "10.0.5.7", cidr: "10.0.5.7/8" }] });
  assert.equal(wide.length, 1021);
  assert.ok(wide.includes("10.0.4.1") && wide.includes("10.0.7.254") && !wide.includes("10.0.8.1"));

  assert.deepEqual(localScanTargets({
    lo0: [{ family: "IPv4", internal: true, address: "127.0.0.1", cidr: "127.0.0.1/8" }],
    utun: [{ family: "IPv4", internal: false, address: "100.64.0.2", cidr: "100.64.0.2/10" }],
    en1: [{ family: "IPv6", internal: false, address: "fe80::1", cidr: "fe80::1/64" }],
  }), []);
});

test("ssh -G output and known_hosts lines parse into what the probes need", () => {
  const config = parseSshConfig("user devbox\nhostname 192.168.64.104\nport 2222\nuserknownhostsfile /h/.ssh/known_hosts /h/.ssh/known_hosts2\n");
  assert.deepEqual(config, { hostname: "192.168.64.104", port: 2222, hostKeyAlias: undefined, knownHosts: ["/h/.ssh/known_hosts", "/h/.ssh/known_hosts2"] });
  assert.equal(pinnedKeyName(config), "[192.168.64.104]:2222");
  assert.equal(pinnedKeyName({ ...config, port: 22 }), "192.168.64.104");
  assert.equal(pinnedKeyName({ ...config, hostKeyAlias: "192.168.64.9" }), "192.168.64.9");

  const keys = parseKeyLines(`# Host x found: line 4\n|1|salt|hash ssh-ed25519 ${ED_KEY}\n@revoked * ssh-rsa AAAAB\nx ssh-rsa AAAArsa\n`);
  assert.deepEqual([...keys], [["ssh-ed25519", ED_KEY], ["ssh-rsa", "AAAArsa"]]);
});

test("the managed file round-trips and the include goes on top once", () => {
  const blocks = [{ host: "devbox", hostname: "devbox.local", hostKeyAlias: "192.168.64.104" }];
  assert.deepEqual(parseManaged(formatManaged(blocks)), blocks);
  const added = withManagedInclude("Host devbox\n  HostName 192.168.64.104\n");
  assert.match(added, /^# Added by PzzaCode.*\nInclude ~\/\.ssh\/pzzacode\/config\n\nHost devbox/);
  assert.equal(withManagedInclude(added), null);
  assert.equal(withManagedInclude("include ~/.ssh/pzzacode/config\n"), null);
  assert.match(withManagedInclude(""), /^# Added by PzzaCode.*\nInclude ~\/\.ssh\/pzzacode\/config\n$/);
});

// A fake network: `machines` maps an address to the host key it presents.
function fakeSystem({ sshDir, hostname = "192.168.64.104", machines = {}, names = {}, remoteHostname = "devbox", pinned = true }) {
  const calls = [];
  const run = async (command, args) => {
    calls.push([command, ...args]);
    if (command === "ssh" && args[0] === "-G") {
      return { ok: true, stdout: `hostname ${hostname}\nport 22\nuserknownhostsfile ${path.join(sshDir, "known_hosts")}\n` };
    }
    if (command === "ssh-keygen") {
      return { ok: true, stdout: pinned && args[1] === "192.168.64.104" ? `192.168.64.104 ssh-ed25519 ${ED_KEY}\n` : "" };
    }
    if (command === "ssh-keyscan") {
      const address = args.at(-1);
      const key = machines[address];
      return { ok: true, stdout: key ? `${address} ssh-ed25519 ${key}\n` : "" };
    }
    if (command === "ssh") {
      const override = args.find((arg) => arg.startsWith("HostName="))?.slice("HostName=".length) ?? hostname;
      return machines[override] === ED_KEY ? { ok: true, stdout: `${remoteHostname}\n` } : { ok: false, stdout: "" };
    }
    throw new Error(`unexpected ${command}`);
  };
  return {
    calls,
    deps: {
      sshDir, run,
      probe: async (ip) => ip in machines,
      resolve: async (name) => names[name] ?? null,
      scanTargets: () => ["192.168.64.50", "192.168.64.77", "192.168.64.100", "192.168.64.120"],
    },
  };
}

async function tempSshDir(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pzza-address-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

test("locate finds the moved device by its pinned key, not by any open SSH port", async (t) => {
  const sshDir = await tempSshDir(t);
  const { deps, calls } = fakeSystem({
    sshDir,
    machines: { "192.168.64.50": OTHER_KEY, "192.168.64.100": ED_KEY },
    remoteHostname: "devbox",
  });
  const result = await createDeviceAddress(deps).locate("user@192.168.64.104");
  assert.deepEqual(result, { found: true, address: "192.168.64.100", ip: "192.168.64.100", stableName: null });
  // The hostname check rides on the pinned key, never on a fresh trust decision.
  const hostnameCall = calls.find(([command, ...args]) => command === "ssh" && args.includes("hostname"));
  assert.ok(hostnameCall.includes("HostKeyAlias=192.168.64.104") && hostnameCall.includes("StrictHostKeyChecking=yes"));
});

test("locate prefers the mDNS name when it reaches the same machine", async (t) => {
  const sshDir = await tempSshDir(t);
  const { deps } = fakeSystem({
    sshDir, machines: { "192.168.64.100": ED_KEY, "devbox.local": ED_KEY }, names: { "devbox.local": "192.168.64.100" },
  });
  const service = createDeviceAddress(deps);
  assert.deepEqual(await service.locate("devbox"), { found: true, address: "devbox.local", ip: "192.168.64.100", stableName: "devbox.local" });
  assert.deepEqual(await service.locate("user@192.168.64.104"), { found: true, address: "devbox.local", ip: "192.168.64.100", stableName: "devbox.local" });
});

test("locate reports nothing found, and refuses without a pinned key", async (t) => {
  const sshDir = await tempSshDir(t);
  assert.deepEqual(await createDeviceAddress(fakeSystem({ sshDir, machines: { "192.168.64.50": OTHER_KEY } }).deps).locate("devbox"),
    { found: false, scanned: 4 });
  await assert.rejects(createDeviceAddress(fakeSystem({ sshDir, pinned: false }).deps).locate("devbox"),
    (error) => error instanceof DeviceAddressError && error.status === 409);
  await assert.rejects(createDeviceAddress(fakeSystem({ sshDir }).deps).locate("-oProxyCommand=x"),
    (error) => error instanceof DeviceAddressError && error.status === 400);
});

test("apply writes the managed entry and the include, and refuses another machine", async (t) => {
  const sshDir = await tempSshDir(t);
  await fs.writeFile(path.join(sshDir, "config"), "Host devbox\n  HostName 192.168.64.104\n  User devbox\n", { mode: 0o644 });
  const { deps } = fakeSystem({ sshDir, machines: { "192.168.64.100": ED_KEY, "192.168.64.50": OTHER_KEY } });
  const service = createDeviceAddress(deps);

  await assert.rejects(service.apply("devbox", "192.168.64.50"), (error) => error instanceof DeviceAddressError && error.status === 409);
  await assert.rejects(service.apply("devbox", "-oProxyCommand=x"), (error) => error.status === 400);
  await assert.rejects(fs.access(path.join(sshDir, "pzzacode", "config")));

  assert.deepEqual(await service.apply("devbox", "192.168.64.100"), { target: "devbox", address: "192.168.64.100" });
  const managed = await fs.readFile(path.join(sshDir, "pzzacode", "config"), "utf8");
  assert.deepEqual(parseManaged(managed), [{ host: "devbox", hostname: "192.168.64.100", hostKeyAlias: "192.168.64.104" }]);
  const config = await fs.readFile(path.join(sshDir, "config"), "utf8");
  assert.match(config, /^# Added by PzzaCode.*\nInclude ~\/\.ssh\/pzzacode\/config\n\nHost devbox\n {2}HostName 192\.168\.64\.104/);
  assert.equal((await fs.stat(path.join(sshDir, "config"))).mode & 0o777, 0o644);
  assert.equal((await fs.stat(path.join(sshDir, "pzzacode", "config"))).mode & 0o777, 0o600);

  // A second apply replaces the block and leaves the include alone.
  await service.apply("devbox", "192.168.64.100");
  assert.equal((await fs.readFile(path.join(sshDir, "config"), "utf8")).match(/Include/g).length, 1);
  assert.equal(parseManaged(await fs.readFile(path.join(sshDir, "pzzacode", "config"), "utf8")).length, 1);
});

test("apply back to the pinned address removes the entry", async (t) => {
  const sshDir = await tempSshDir(t);
  const { deps } = fakeSystem({ sshDir, machines: { "192.168.64.100": ED_KEY, "192.168.64.104": ED_KEY } });
  const service = createDeviceAddress(deps);
  await service.apply("devbox", "192.168.64.100");
  await service.apply("devbox", "192.168.64.104");
  assert.deepEqual(parseManaged(await fs.readFile(path.join(sshDir, "pzzacode", "config"), "utf8")), []);
});

test("apply writes through a symlinked ~/.ssh/config", async (t) => {
  const sshDir = await tempSshDir(t);
  const real = path.join(sshDir, "dotfiles-config");
  await fs.writeFile(real, "Host devbox\n  HostName 192.168.64.104\n");
  await fs.symlink(real, path.join(sshDir, "config"));
  const { deps } = fakeSystem({ sshDir, machines: { "192.168.64.100": ED_KEY } });
  await createDeviceAddress(deps).apply("devbox", "192.168.64.100");
  assert.ok((await fs.lstat(path.join(sshDir, "config"))).isSymbolicLink());
  assert.match(await fs.readFile(real, "utf8"), /^# Added by PzzaCode/);
});

test("describe suggests the mDNS name only for a LAN IP that reaches the same machine", async (t) => {
  const sshDir = await tempSshDir(t);
  const onLan = fakeSystem({ sshDir, machines: { "192.168.64.104": ED_KEY, "devbox.local": ED_KEY }, names: { "devbox.local": "192.168.64.104" } });
  assert.deepEqual(await createDeviceAddress(onLan.deps).describe("devbox"),
    { target: "devbox", address: "192.168.64.104", port: 22, managed: false, lanIp: true, pinned: true, stableName: "devbox.local" });

  const impostor = fakeSystem({ sshDir, machines: { "192.168.64.104": ED_KEY, "devbox.local": OTHER_KEY }, names: { "devbox.local": "192.168.64.9" } });
  assert.equal((await createDeviceAddress(impostor.deps).describe("devbox")).stableName, null);

  const named = fakeSystem({ sshDir, hostname: "devbox.local", machines: { "devbox.local": ED_KEY } });
  const result = await createDeviceAddress(named.deps).describe("devbox");
  assert.equal(result.lanIp, false);
  assert.equal(result.stableName, null);
  assert.ok(!named.calls.some(([command]) => command === "ssh-keyscan"));
});

// What ssh -G says for a target before PzzaCode adds anything.
const sshSays = (lines) => async (command, args) => {
  assert.deepEqual([command, args[0]], ["ssh", "-G"]);
  return { ok: true, stdout: lines.join("\n") + "\n" };
};

test("a port or key file of its own gives a device an ssh name of its own", async (t) => {
  const sshDir = await tempSshDir(t);
  await fs.writeFile(path.join(sshDir, "config"), "Host example.com\n  User git\n");
  const { remember } = createDeviceAddress({ sshDir, run: sshSays(["user dev", "hostname example.com", "port 22", "identityfile ~/.ssh/id_ed25519", "proxyjump gate"]) });
  const host = await remember("dev@example.com", { port: 2222, identity: "/keys/100% mine" });
  assert.equal(host, "pzza-dev-example.com-2222");
  const block = { host, hostname: "example.com", options: ["User dev", "Port 2222", 'IdentityFile "/keys/100%% mine"', "ProxyJump gate"] };
  const managed = async () => parseManaged(await fs.readFile(path.join(sshDir, "pzzacode", "config"), "utf8"));
  assert.deepEqual(await managed(), [block]);
  // The user's own settings for that host stay below the include, unchanged.
  assert.match(await fs.readFile(path.join(sshDir, "config"), "utf8"), /Include ~\/\.ssh\/pzzacode\/config\n\nHost example\.com\n  User git\n$/);
  // Adding it again replaces its block.
  await remember("dev@example.com", { port: 2222 });
  assert.deepEqual(await managed(), [{ ...block, options: ["User dev", "Port 2222", "ProxyJump gate"] }]);
});

test("a target whose ssh settings already say so keeps its name and nothing is written", async (t) => {
  const sshDir = await tempSshDir(t);
  const { remember } = createDeviceAddress({ sshDir, run: sshSays(["user dev", "hostname example.com", "port 2222", "identityfile ~/.ssh/device", "proxyjump none"]) });
  assert.equal(await remember("box", { port: 2222 }), "box");
  assert.equal(await remember("box", { port: 2222, identity: path.join(path.dirname(sshDir), ".ssh/device") }), "box");
  await assert.rejects(fs.stat(path.join(sshDir, "pzzacode")), { code: "ENOENT" });
  await assert.rejects(remember("box", { identity: '/keys/a"\nProxyCommand x' }), { status: 400 });
});

test("a device with its own port keeps it when its address changes", async (t) => {
  const sshDir = await tempSshDir(t);
  const { deps } = fakeSystem({ sshDir, machines: { "192.168.64.100": ED_KEY } });
  const address = createDeviceAddress(deps);
  const host = await address.remember("dev@192.168.64.104", { port: 2222 });
  await address.apply(host, "192.168.64.100");
  assert.deepEqual(parseManaged(await fs.readFile(path.join(sshDir, "pzzacode", "config"), "utf8")),
    [{ host, hostname: "192.168.64.100", hostKeyAlias: "192.168.64.104", options: ["Port 2222"] }]);
});
