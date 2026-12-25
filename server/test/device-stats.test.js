// Devices hub stats: /proc and macOS parsers on recorded output, the probe's
// composition with fake device I/O, the agent-side deltas, and the shared
// SSH transport the remote probe rides on.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import os from "node:os";
import test from "node:test";
import {
  STATS_HELPERS, collectStatsSample, computeStats, createDeviceStats, normalizeSample,
  parseIoreg, parseMacMounts, parseNetstat, parseSwapUsage, parseVmStat, radeonName, temperatureList,
} from "../lib/device-stats.js";
import { DeviceHubError, SSH_MUX_OPTIONS, hubHost, probeScript, reconnectDevice, runDeviceProbe, runDeviceShell } from "../lib/device-remote.js";

const KIB = 1024;

const linuxFiles = (overrides = {}) => ({
  "/proc/stat": "cpu  300 0 100 1600 0 0 0 0 0 0\ncpu0 100 0 50 800 0 0 0 0 0 0\ncpu1 200 0 50 800 0 0 0 0 0 0\nintr 12345\nctxt 999\n",
  "/proc/meminfo": [
    "MemTotal:       16000000 kB", "MemFree:         2000000 kB", "MemAvailable:   12000000 kB", "Buffers:          100000 kB",
    "Cached:          3000000 kB", "SwapCached:            0 kB", "SReclaimable:     500000 kB", "SwapTotal:       4000000 kB",
    "SwapFree:        3000000 kB", "HugePages_Total:       0", "",
  ].join("\n"),
  "/proc/net/dev": [
    "Inter-|   Receive                                                |  Transmit",
    " face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed",
    "    lo:    5000      10    0    0    0     0          0         0     5000      10    0    0    0     0       0          0",
    "enp4s0: 1000000    2000    0    0    0     0          0         0   500000    1000    0    0    0     0       0          0",
    "  eno1:       0       0    0    0    0     0          0         0        0       0    0    0    0     0       0          0",
    "veth12ab:    10       1    0    0    0     0          0         0       10       1    0    0    0     0       0          0",
    "tailscale0:  300      3    0    0    0     0          0         0      400       4    0    0    0     0       0          0",
  ].join("\n"),
  "/proc/diskstats": [
    " 259       0 nvme0n1 64820 25171 3574743 7697 349990 361263 30633506 133321 0 41696 150270 0 0 0 0 75896 9251",
    " 259       1 nvme0n1p1 501 931 22333 82 2 0 2 0 0 29 83 0 0 0 0 0 0",
    " 259       2 nvme0n1p2 63821 24240 3538938 7570 349978 361263 30633504 133317 0 43440 140887 0 0 0 0 0 0",
    "   8       1 sda1 3462 210 50426 12391 118 149 2120 737 0 2980 13129 0 0 0 0 0 0",
    "   7       3 loop3 497 0 11840 16 0 0 0 0 0 12 16 0 0 0 0 0 0",
  ].join("\n"),
  "/proc/mounts": [
    "/dev/nvme0n1p2 / ext4 rw,relatime 0 0", "tmpfs /run tmpfs rw,nosuid 0 0", "/dev/nvme0n1p1 /boot/efi vfat rw,relatime 0 0",
    "/dev/sda1 /mnt/backup\\040disk ext4 rw,noatime 0 0", "/dev/loop3 /snap/core/1 squashfs ro 0 0",
    "overlay /var/lib/docker/overlay2/x/merged overlay rw 0 0", "/dev/nvme0n1p2 /var/snap/bound ext4 rw 0 0", "proc /proc proc rw 0 0",
    "server:/export /mnt/share nfs4 rw 0 0", "efivarfs /sys/firmware/efi/efivars efivarfs rw 0 0",
  ].join("\n"),
  "/proc/cpuinfo": "processor\t: 0\nmodel name\t: Fixture CPU 8-Core\ncpu MHz\t\t: 1000.000\n\nprocessor\t: 1\nmodel name\t: Fixture CPU 8-Core\ncpu MHz\t\t: 3000.000\n",
  "/sys/class/net/enp4s0/operstate": "up\n",
  "/sys/class/net/eno1/operstate": "down\n",
  "/sys/class/net/tailscale0/operstate": "unknown\n",
  "/sys/class/hwmon/hwmon0/name": "acpitz\n", "/sys/class/hwmon/hwmon0/temp1_input": "59000\n",
  "/sys/class/hwmon/hwmon1/name": "nvme\n", "/sys/class/hwmon/hwmon1/temp1_input": "30850\n", "/sys/class/hwmon/hwmon1/temp1_label": "Composite\n",
  "/sys/class/hwmon/hwmon1/temp1_crit": "84850\n", "/sys/class/hwmon/hwmon1/temp1_max": "81850\n",
  "/sys/class/hwmon/hwmon1/temp3_input": "33000\n", "/sys/class/hwmon/hwmon1/temp3_label": "Sensor 2\n",
  "/sys/class/hwmon/hwmon2/name": "k10temp\n", "/sys/class/hwmon/hwmon2/temp1_input": "56500\n", "/sys/class/hwmon/hwmon2/temp1_label": "Tctl\n",
  "/sys/class/hwmon/hwmon3/name": "amdgpu\n", "/sys/class/hwmon/hwmon3/temp1_input": "33000\n", "/sys/class/hwmon/hwmon3/temp1_label": "edge\n",
  ...overrides,
});

const linuxDirectories = {
  "/proc": ["1", "2", "self", "100", "sys"],
  "/dev/disk/by-label": ["backup\\x20disk"],
  "/sys/class/hwmon": ["hwmon2", "hwmon0", "hwmon3", "hwmon1"],
  "/sys/class/hwmon/hwmon0": ["name", "temp1_input"],
  "/sys/class/hwmon/hwmon1": ["name", "temp1_input", "temp1_label", "temp1_crit", "temp1_max", "temp3_input", "temp3_label"],
  "/sys/class/hwmon/hwmon2": ["name", "temp1_input", "temp1_label"],
  "/sys/class/hwmon/hwmon3": ["name", "temp1_input", "temp1_label"],
};

const linuxHelpers = (files) => ({
  ...STATS_HELPERS, platform: "linux", hostname: "fixture", uptime: 100, loadavg: [0.5, 0.25, 0.1], cpus: [],
  read: async (file) => files[file] ?? "",
  list: async (directory) => linuxDirectories[directory] ?? [],
  resolve: async (file) => ({ "/dev/disk/by-label/backup\\x20disk": "/dev/sda1" })[file] ?? (file.startsWith("/dev/") ? file : ""),
  sizes: async (mounts) => mounts.map(({ mount }) => ({ "/": { total: 1000, used: 400 }, "/boot/efi": { total: 100, used: 1 }, "/mnt/backup disk": { total: 500, used: 50 } })[mount] ?? null),
  interfaces: {
    lo: [{ address: "127.0.0.1", family: "IPv4", internal: true }],
    enp4s0: [{ address: "fe80::1", family: "IPv6", internal: false }, { address: "192.0.2.10", family: "IPv4", internal: false }],
    tailscale0: [{ address: "100.64.0.2", family: "IPv4", internal: false }],
  },
});

test("linux probe reads real filesystems, labels, up interfaces and friendly sensors", async () => {
  const sample = await collectStatsSample({}, linuxHelpers(linuxFiles()));
  assert.equal(sample.os, "linux");
  assert.equal(sample.cpu.model, "Fixture CPU 8-Core");
  assert.equal(sample.cpu.frequency, 2000);
  assert.deepEqual(sample.cpu.times, [[800, 950], [800, 1050]]);
  assert.equal(sample.processCount, 3);
  assert.deepEqual(sample.memory, {
    total: 16000000 * KIB, used: 4000000 * KIB, available: 12000000 * KIB, cached: 3500000 * KIB, swapTotal: 4000000 * KIB, swapUsed: 1000000 * KIB,
  });
  // tmpfs, overlay, squashfs, proc, efivarfs, network shares and the bind mount are left out.
  assert.deepEqual(sample.disks, [
    { device: "/dev/nvme0n1p2", mount: "/", fsType: "ext4", label: "", total: 1000, used: 400, read: 3538938 * 512, write: 30633504 * 512 },
    { device: "/dev/nvme0n1p1", mount: "/boot/efi", fsType: "vfat", label: "", total: 100, used: 1, read: 22333 * 512, write: 2 * 512 },
    { device: "/dev/sda1", mount: "/mnt/backup disk", fsType: "ext4", label: "backup disk", total: 500, used: 50, read: 50426 * 512, write: 2120 * 512 },
  ]);
  // Loopback, down and veth interfaces are left out; an addressed tunnel stays.
  assert.deepEqual(sample.network, [
    { name: "enp4s0", address: "192.0.2.10", rx: 1000000, tx: 500000 },
    { name: "tailscale0", address: "100.64.0.2", rx: 300, tx: 400 },
  ]);
  assert.deepEqual(sample.temperatures, [
    { label: "CPU", celsius: 56.5, high: null },
    { label: "GPU", celsius: 33, high: null },
    { label: "NVMe", celsius: 30.9, high: 84.85 },
    { label: "System", celsius: 59, high: null },
  ]);
});

// A processor with built-in graphics, a graphics card, and two NVIDIA cards.
const LSPCI = `0000:01:00.0 "3D controller" "NVIDIA Corporation" "AD107M [GeForce RTX 4060 Max-Q / Mobile]" -ra1 -p00 "" ""
0000:03:00.0 "VGA compatible controller" "Advanced Micro Devices, Inc. [AMD/ATI]" "Navi 31 [Radeon RX 7900 XT]" -rc8 -p00 "" ""
0000:65:00.0 "VGA compatible controller" "Advanced Micro Devices, Inc. [AMD/ATI]" "HawkPoint1" -rba -p00 "" ""
`;
const gpuProbe = async ({ files, amdgpu = [], nvidia = [], outputs = {} }) => {
  const ran = [];
  const base = linuxHelpers(linuxFiles(files));
  const sample = await collectStatsSample({}, {
    ...base,
    list: async (directory) => ({ "/sys/bus/pci/drivers/amdgpu": amdgpu, "/sys/bus/pci/drivers/nvidia": nvidia })[directory] ?? base.list(directory),
    run: async (command) => { ran.push(command); return { lspci: LSPCI, ...outputs }[command] ?? ""; },
  });
  return { gpus: normalizeSample(sample).gpus, ran };
};
const pci = (slot, values) => Object.fromEntries(Object.entries(values).map(([file, value]) => [`/sys/bus/pci/devices/${slot}/${file}`, `${value}\n`]));

test("Radeon use and memory come from the driver, and a card that is powered down is not woken", async () => {
  const { gpus, ran } = await gpuProbe({
    amdgpu: ["0000:65:00.0", "module", "0000:03:00.0", "bind"],
    files: {
      ...pci("0000:65:00.0", { "power/runtime_status": "active", gpu_busy_percent: 37, mem_info_vram_used: 300, mem_info_vram_total: 3000 }),
      ...pci("0000:03:00.0", { "power/runtime_status": "suspended", gpu_busy_percent: 99, mem_info_vram_used: 1, mem_info_vram_total: 2 }),
    },
  });
  assert.deepEqual(gpus, [
    { name: "Radeon RX 7900 XT", usage: 0, memoryUsed: null, memoryTotal: null, cores: null },
    { name: "AMD HawkPoint1", usage: 37, memoryUsed: 300, memoryTotal: 3000, cores: null },
  ]);
  assert.deepEqual(ran, ["lspci"]);
  assert.equal(radeonName("HawkPoint1", "AMD Ryzen 7 H 255 w/ Radeon 780M Graphics"), "Radeon 780M");
  assert.equal(radeonName("Navi 31 [Radeon RX 7900 XT]", "AMD Ryzen 7 H 255 w/ Radeon 780M Graphics"), "Radeon RX 7900 XT");
  assert.equal(radeonName(undefined, "Fixture CPU"), "AMD GPU");
});

test("NVIDIA cards are read through nvidia-smi, unless all of them are powered down", async () => {
  const status = (value) => ({ files: pci("0000:01:00.0", { "power/runtime_status": value }), nvidia: ["0000:01:00.0", "new_id"] });
  const outputs = { "nvidia-smi": "NVIDIA GeForce RTX 4060, 83, 2048, 8192\nTesla K80, [N/A], 11, 11441\nNVIDIA-SMI has failed\n" };
  const awake = await gpuProbe({ ...status("active"), outputs });
  assert.deepEqual(awake.gpus, [
    { name: "NVIDIA GeForce RTX 4060", usage: 83, memoryUsed: 2048 * 1024 ** 2, memoryTotal: 8192 * 1024 ** 2, cores: null },
    { name: "Tesla K80", usage: null, memoryUsed: 11 * 1024 ** 2, memoryTotal: 11441 * 1024 ** 2, cores: null },
  ]);
  const asleep = await gpuProbe({ ...status("suspended"), outputs });
  assert.deepEqual(asleep.gpus, [{ name: "GeForce RTX 4060 Max-Q / Mobile", usage: 0, memoryUsed: null, memoryTotal: null, cores: null }]);
  assert.ok(!asleep.ran.includes("nvidia-smi"));
});

test("a device with no readable GPU reports none, and asks no tool about it", async () => {
  const { gpus, ran } = await gpuProbe({});
  assert.deepEqual([gpus, ran], [[], []]);
  // A driver that publishes nothing for its card: no empty gauge.
  assert.deepEqual((await gpuProbe({ amdgpu: ["0000:03:00.0"] })).gpus, []);
  const odd = normalizeSample({ at: 1, cpu: { times: [] }, memory: {}, gpus: [{ name: "a\x07", usage: 140, memoryUsed: "x", memoryTotal: 0 }, null, { name: "b", usage: -1 }] });
  assert.deepEqual(odd.gpus, [{ name: "a", usage: 100, memoryUsed: null, memoryTotal: null, cores: null }]);
});

test("hwmon labels are friendly, deduplicated, ranked and capped at eight", () => {
  const readings = [
    { chip: "coretemp", label: "Core 0", input: 50000 }, { chip: "coretemp", label: "Package id 0", input: 61000, max: 100000, crit: 100000 },
    { chip: "spd5118", label: "", input: 28750, max: 55000, crit: 85000 }, { chip: "spd5118", label: "", input: 30000, crit: 85000 },
    { chip: "r8169_0_200:00", label: "", input: 33500, max: 120000 }, { chip: "mt7921_phy0", label: "", input: 40000 },
    { chip: "amdgpu", label: "junction", input: 45000 }, { chip: "nvme", label: "Composite", input: 31000 }, { chip: "nvme", label: "Composite", input: 32000 },
    { chip: "weird", label: "", input: 999000 }, { chip: "acpitz", label: "", input: null }, { chip: "drivetemp", label: "", input: 35000 },
    { chip: "custom", label: "board", input: 25000 },
  ];
  assert.deepEqual(temperatureList(readings).map(({ label }) => label),
    ["CPU", "GPU junction", "NVMe", "NVMe 2", "Disk", "Memory", "Memory 2", "Ethernet"]);
  assert.equal(temperatureList(readings)[0].high, 100);
});

test("cpu, disk and network deltas turn into percentages and rates", async () => {
  const first = normalizeSample(await collectStatsSample({}, linuxHelpers(linuxFiles())));
  const later = await collectStatsSample({}, linuxHelpers(linuxFiles({
    // cpu0: 50 busy of 100 ticks (iowait counts as idle); cpu1: idle throughout.
    "/proc/stat": "cpu  350 0 100 1740 10 0 0 0 0 0\ncpu0 150 0 50 840 10 0 0 0 0 0\ncpu1 200 0 50 900 0 0 0 0 0 0\n",
    "/proc/net/dev": linuxFiles()["/proc/net/dev"].replace("enp4s0: 1000000", "enp4s0: 1200000"),
    "/proc/diskstats": linuxFiles()["/proc/diskstats"].replace("63821 24240 3538938", "63821 24240 3540938"),
  })));
  const second = normalizeSample({ ...later, at: first.at + 2000 });
  const empty = computeStats(first, undefined);
  assert.equal(empty.interval, null);
  assert.equal(empty.cpu.total, null);
  assert.deepEqual(empty.cpu.cores, [null, null]);
  assert.equal(empty.disks[0].readRate, null);
  assert.equal(empty.network[0].rxRate, null);

  const stats = computeStats(second, first);
  assert.equal(stats.interval, 2);
  assert.deepEqual(stats.cpu.cores, [50, 0]);
  assert.equal(stats.cpu.total, 25);
  assert.equal(stats.disks[0].readRate, 2000 * 512 / 2);
  assert.equal(stats.disks[0].writeRate, 0);
  assert.equal(stats.network[0].rxRate, 100000);
  assert.equal(stats.network[0].txRate, 0);
  assert.equal(stats.network[0].rxTotal, 1200000);
  assert.deepEqual(Object.keys(stats).sort(), ["at", "cpu", "disks", "gpus", "hostname", "interval", "memory", "network", "os", "processCount", "temperatures", "uptime"]);

  // A stale previous sample, a clock going back, a changed core count or a
  // reset counter never produce a made-up rate.
  assert.equal(computeStats({ ...second, at: first.at + 61_000 }, first).interval, null);
  assert.equal(computeStats({ ...second, at: first.at - 1 }, first).interval, null);
  assert.equal(computeStats({ ...second, cpu: { ...second.cpu, times: [[1, 2]] } }, first).cpu.total, null);
  const reset = normalizeSample({ ...later, at: first.at + 2000, network: [{ name: "enp4s0", address: "", rx: 10, tx: 10 }] });
  assert.equal(computeStats(reset, first).network[0].rxRate, null);
});

test("normalization strips control characters and refuses non-samples", () => {
  assert.equal(normalizeSample(null), null);
  assert.equal(normalizeSample({ at: "now", cpu: { times: [] }, memory: {} }), null);
  const sample = normalizeSample({
    at: 1, os: "plan9", hostname: "host\x1b[31m\nname", uptime: -5, cpu: { model: "m", times: [[1, 2]], load: [1, Infinity] }, memory: { total: NaN },
    disks: [{ mount: "/\x07", device: "/dev/x", read: -1 }], network: [null, { name: "en0", rx: 1 }], temperatures: [{ label: "CPU", celsius: "hot" }],
  });
  assert.equal(sample.os, "linux");
  assert.equal(sample.hostname, "host[31mname");
  assert.equal(sample.uptime, 0);
  assert.deepEqual(sample.cpu.load, [1, 0, 0]);
  assert.equal(sample.memory.total, 0);
  assert.equal(sample.disks[0].mount, "/");
  assert.equal(sample.disks[0].read, null);
  assert.equal(sample.network.length, 1);
  assert.deepEqual(sample.temperatures, []);
});

const VM_STAT = `Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free:                                    1000.
Pages active:                                  5000.
Pages inactive:                                4000.
Pages speculative:                              500.
Pages wired down:                              2000.
Pages purgeable:                                100.
"Translation faults":                     5930205017.
File-backed pages:                             3000.
Anonymous pages:                               6100.
Pages occupied by compressor:                  1000.
`;
const NETSTAT = `Name       Mtu   Network       Address            Ipkts Ierrs     Ibytes    Opkts Oerrs     Obytes  Coll
lo0        16384 <Link#1>                      125842238     0 693414533018 125842238     0 693414533018     0
lo0        16384 127           127.0.0.1       125842238     - 693414533018 125842238     - 693414533018     -
gif0*      1280  <Link#2>                             0     0          0        0     0          0     0
en0        1500  <Link#15>   02:00:00:00:00:00 46281412     0 57289561732 13433100     0 11479172140     0
en0        1500  192.0.2/24  192.0.2.10        46281412     - 57289561732 13433100     - 11479172140     -
awdl0      1500  <Link#16>   02:00:00:00:00:00      914     0    1236244     2535     0     371584     0
utun0      1380  <Link#19>                            0     0          0      881     0     171230     0
`;
const MOUNT = `/dev/disk3s1s1 on / (apfs, sealed, local, read-only, journaled)
devfs on /dev (devfs, local, nobrowse)
/dev/disk3s6 on /System/Volumes/VM (apfs, local, noexec, journaled, noatime, nobrowse)
/dev/disk3s5 on /System/Volumes/Data (apfs, local, journaled, nobrowse, protect, root data)
/dev/disk6s2 on /Volumes/Fixture (Data) (hfs, local, nodev, nosuid, journaled, noowners)
/dev/disk7s2 on /Volumes/Second Volume (apfs, local, nodev, nosuid, journaled)
/dev/disk5s1 on /private/var/run/sim (apfs, sealed, local, read-only, journaled, nobrowse)
//user@server/share on /Volumes/share (smbfs, nodev, nosuid, mounted by user)
`;
const IOREG = `+-o IOBlockStorageDriver  <class IOBlockStorageDriver, id 0x1, registered>
      "Statistics" = {"Operations (Write)"=0,"Bytes (Read)"=0,"Bytes (Write)"=0}
+-o IOBlockStorageDriver  <class IOBlockStorageDriver, id 0x2, registered>
  |   "Statistics" = {"Operations (Write)"=186560146,"Bytes (Read)"=1353536495616,"Bytes (Write)"=1502627360768,"Operations (Read)"=55219105}
    |   "BSD Name" = "disk0"
      | |   "Statistics" = {"Operations (Read)"=2356,"Bytes (Write)"=7585792,"Bytes (Read)"=11436032}
      | |   "BSD Name" = "disk0s2"
      |       |   "BSD Name" = "disk3"
      |       |   |   "BSD Name" = "disk3s1s1"
      |       | |   "Statistics" = {"Bytes read from block device"=70848512}
      |       | |   "BSD Name" = "disk3s5"
+-o IOBlockStorageDriver  <class IOBlockStorageDriver, id 0x3, registered>
  |   "Statistics" = {"Operations (Write)"=18223613,"Bytes (Read)"=30007574528,"Bytes (Write)"=439214972928}
    |   "BSD Name" = "disk6"
      | |   "BSD Name" = "disk6s2"
            |   "BSD Name" = "disk7"
                |   "BSD Name" = "disk7s2"
`;

test("macOS parsers follow Activity Monitor memory and keep only browsable local volumes", () => {
  const total = 64000 * 16384;
  assert.deepEqual(parseVmStat(VM_STAT, total), { used: 9000 * 16384, available: total - 9000 * 16384, cached: 3100 * 16384 });
  assert.deepEqual(parseSwapUsage("total = 2048.00M  used = 512.50M  free = 1535.50M  (encrypted)"), { swapTotal: 2147483648, swapUsed: 537395200 });
  assert.deepEqual(parseNetstat(NETSTAT).map(({ name, up, rx, tx }) => [name, up, rx, tx]), [
    ["lo0", true, 693414533018, 693414533018], ["gif0", false, 0, 0], ["en0", true, 57289561732, 11479172140], ["awdl0", true, 1236244, 371584], ["utun0", true, 0, 171230],
  ]);
  assert.deepEqual(parseMacMounts(MOUNT), [
    { device: "/dev/disk3s1s1", mount: "/", fsType: "apfs" },
    { device: "/dev/disk6s2", mount: "/Volumes/Fixture (Data)", fsType: "hfs" },
    { device: "/dev/disk7s2", mount: "/Volumes/Second Volume", fsType: "apfs" },
  ]);
  const io = parseIoreg(IOREG);
  assert.deepEqual(io.disk3s1s1, { driver: 1, read: 1353536495616, write: 1502627360768 });
  assert.equal(io.disk7s2.driver, 2);
  assert.equal(io.disk7s2.read, 30007574528);
});

const ACCELERATOR = `+-o AGXAcceleratorG17X  <class AGXAcceleratorG17X, id 0x100000a11, registered, matched, active, busy 0 (0 ms), retain 145>
    {
      "IOClass" = "AGXAcceleratorG17X"
      "PerformanceStatistics" = {"In use system memory (driver)"=7,"Alloc system memory"=57622396928,"Tiler Utilization %"=13,"Renderer Utilization %"=31,"Device Utilization %"=33,"In use system memory"=740311040}
      "model" = "Fixture M GPU"
      "gpu-core-count" = 16
    }
`;

test("macOS probe assembles memory, volumes, drive counters once per drive and addressed interfaces", async () => {
  const outputs = { vm_stat: VM_STAT, sysctl: "total = 1024.00M  used = 0.00M  free = 1024.00M", netstat: NETSTAT, mount: MOUNT, ps: "  1\n  2\n 30\n" };
  const sample = await collectStatsSample({}, {
    ...STATS_HELPERS, platform: "darwin", hostname: "mac", uptime: 5, loadavg: [1, 1, 1], totalmem: 64000 * 16384,
    cpus: [{ model: "Fixture M", speed: 0, times: { user: 10, nice: 0, sys: 5, idle: 85, irq: 0 } }],
    run: async (command, args) => command === "ioreg" ? (args.includes("IOAccelerator") ? ACCELERATOR : IOREG) : outputs[command] ?? "",
    sizes: async (mounts) => mounts.map(() => ({ total: 10, used: 4 })),
    interfaces: { en0: [{ address: "192.0.2.10", family: "IPv4", internal: false }], lo0: [{ address: "127.0.0.1", family: "IPv4", internal: true }] },
  });
  assert.equal(sample.os, "macos");
  assert.equal(sample.cpu.frequency, null);
  assert.deepEqual(sample.cpu.times, [[85, 100]]);
  assert.equal(sample.processCount, 3);
  assert.equal(sample.memory.swapTotal, 1024 ** 3);
  // "In use system memory", not the driver's own figure of nearly the same name.
  assert.deepEqual(sample.gpus, [{ name: "Fixture M GPU", usage: 33, memoryUsed: 740311040, memoryTotal: null, cores: 16 }]);
  assert.deepEqual(sample.disks.map(({ mount, label, read }) => [mount, label, read]), [
    ["/", "", 1353536495616], ["/Volumes/Fixture (Data)", "Fixture (Data)", 30007574528], ["/Volumes/Second Volume", "Second Volume", null],
  ]);
  assert.deepEqual(sample.network, [{ name: "en0", address: "192.0.2.10", rx: 57289561732, tx: 11479172140 }]);
  assert.deepEqual(sample.temperatures, []);
});

test("every parser and the probe stay self-contained when serialized", async () => {
  for (const [name, helper] of Object.entries(STATS_HELPERS)) {
    assert.equal(typeof (0, eval)(`(${helper.toString()})`), "function", name);
  }
  const helpers = Object.fromEntries(Object.entries(STATS_HELPERS).map(([name, helper]) => [name, (0, eval)(`(${helper.toString()})`)]));
  const probe = (0, eval)(`(${collectStatsSample.toString()})`);
  const sample = await probe({}, { ...linuxHelpers(linuxFiles()), ...helpers });
  assert.equal(sample.disks.length, 3);
  // The exact script a remote device runs also works under a fresh `node -e`.
  if (["linux", "darwin"].includes(os.platform())) {
    const output = await new Promise((resolve, reject) => execFile(process.execPath, ["-e", probeScript(collectStatsSample, {}, STATS_HELPERS)],
      { timeout: 20_000, maxBuffer: 4 * 1024 * 1024 }, (error, stdout) => (error ? reject(error) : resolve(stdout))));
    const payload = JSON.parse(output);
    assert.equal(payload.ok, true);
    assert.equal(payload.result.hostname, os.hostname());
    assert.equal(payload.result.cpu.times.length, os.cpus().length);
  }
});

test("host validation refuses anything but this device or an SSH target", () => {
  assert.equal(hubHost(""), "");
  assert.equal(hubHost(undefined), "");
  assert.equal(hubHost("dev@192.0.2.10"), "dev@192.0.2.10");
  for (const host of ["-oProxyCommand=x", "a b", "host;id", 5, null, "x".repeat(200)]) {
    assert.throws(() => hubHost(host), (error) => error instanceof DeviceHubError && error.status === 400, String(host));
  }
});

// A stand-in for ssh that runs the remote command string with the local
// shell, after checking it goes to the requested host over the shared mux.
const fakeSsh = (host) => (command, args, options, callback) => {
  assert.equal(command, "ssh");
  assert.deepEqual(args.slice(0, SSH_MUX_OPTIONS.length), [...SSH_MUX_OPTIONS]);
  assert.ok(args.includes("ControlPath=~/.ssh/pzza-mux-%C"));
  assert.equal(args.at(-2), host);
  assert.ok(options.timeout <= 10_000);
  return execFile("sh", ["-c", args.at(-1)], options, callback);
};

test("remote stats run as one node -e on the shared SSH connection", { skip: !["linux", "darwin"].includes(os.platform()) }, async () => {
  const stats = createDeviceStats({ probe: (host, probe, options, helpers, settings) => runDeviceProbe(host, probe, options, helpers, { ...settings, exec: fakeSsh("dev@fixture") }) });
  const first = await stats("dev@fixture");
  assert.equal(first.hostname, os.hostname());
  // A cold poll measures against its own baseline, so even the first answer is complete.
  assert.equal(typeof first.cpu.total, "number");
  await new Promise((resolve) => setTimeout(resolve, 150));
  const second = await stats("dev@fixture");
  assert.equal(typeof second.cpu.total, "number");
  assert.ok(second.interval > 0);
});

test("a cold or stale poll takes a baseline sample first; a warm one reads once", async () => {
  let clock = 1_000_000;
  let calls = 0;
  const raw = () => ({
    at: clock, hostname: "h", platform: "linux", uptime: 1,
    cpu: { model: "m", frequency: null, load: [0, 0, 0], times: [[100 + calls * 5, 200 + calls * 10]] },
    memory: { total: 10, used: 5, available: 5, swapTotal: 0, swapUsed: 0 },
    disks: [], network: [], temperatures: [], processCount: 1,
  });
  const probe = async () => { calls += 1; clock += 100; return raw(); };
  const stats = createDeviceStats({ probe, baselineMs: 0 });

  const cold = await stats("h");
  assert.equal(calls, 2);
  assert.equal(cold.cpu.total, 50);
  const warm = await stats("h");
  assert.equal(calls, 3);
  assert.equal(typeof warm.cpu.total, "number");
  // Closed for over a minute: the old sample is too stale to average over.
  clock += 61_000;
  const stale = await stats("h");
  assert.equal(calls, 5);
  assert.equal(typeof stale.cpu.total, "number");
});

test("remote transport maps a missing Node.js, a dead connection and a timeout to 503", async () => {
  const fixed = (error, stdout = "") => (_command, _args, _options, callback) => callback(error, stdout, "");
  await assert.rejects(runDeviceProbe("h", collectStatsSample, {}, {}, { exec: fixed(null, "@@pzza-node-missing") }), { status: 503, message: /Node\.js is required/ });
  await assert.rejects(runDeviceProbe("h", collectStatsSample, {}, {}, { exec: fixed(Object.assign(new Error("x"), { code: 255 })) }), { status: 503, message: /connect/ });
  await assert.rejects(runDeviceProbe("h", collectStatsSample, {}, {}, { exec: fixed(Object.assign(new Error("x"), { killed: true })) }), { status: 503, message: /in time/ });
  await assert.rejects(runDeviceProbe("h", collectStatsSample, {}, {}, { exec: fixed(null, "not json") }), { status: 503 });
});

test("remote shell scripts receive their arguments quoted, never as code", { skip: !["linux", "darwin"].includes(os.platform()) }, async () => {
  const hostile = "it's; touch /tmp/never-$(id)";
  const remote = await runDeviceShell("dev@fixture", 'printf "%s|%s" "$1" "$2"; exit 3', [hostile, "$HOME"], { exec: fakeSsh("dev@fixture") });
  assert.deepEqual(remote, { code: 3, stdout: `${hostile}|$HOME`, stderr: "" });
  const local = await runDeviceShell("", 'printf "%s" "$1"', [hostile]);
  assert.equal(local.stdout, hostile);
});

test("reconnect retires only that device's shared connection with -O stop", async () => {
  const calls = [];
  const exec = (outcome) => (command, args, options, callback) => { calls.push([command, args, options]); callback(outcome, "", ""); };
  assert.deepEqual(await reconnectDevice("dev@fixture", { exec: exec(null) }), {
    host: "dev@fixture", closed: true, detail: "New connections to this device sign in again. Open terminals keep their current connection until they close.",
  });
  const [command, args, options] = calls[0];
  assert.equal(command, "ssh");
  assert.deepEqual(args, [...SSH_MUX_OPTIONS, "-O", "stop", "dev@fixture"]);
  assert.ok(!args.includes("exit"));
  assert.ok(options.timeout <= 5000);
  // No master open: nothing to close, and the next command signs in fresh anyway.
  assert.equal((await reconnectDevice("dev@fixture", { exec: exec(Object.assign(new Error("No such file"), { code: 255 })) })).closed, false);
  await assert.rejects(reconnectDevice("dev@fixture", { exec: exec(Object.assign(new Error("slow"), { killed: true })) }), { status: 503 });
  // Never this device, never anything ssh could read as an option.
  for (const host of ["", undefined, null, "-oProxyCommand=x", "a b", 7]) {
    await assert.rejects(reconnectDevice(host, { exec: exec(null) }), { status: 400 }, String(host));
  }
  assert.equal(calls.length, 3);
});
