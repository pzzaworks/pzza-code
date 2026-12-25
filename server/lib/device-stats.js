// Live system stats for the Devices hub (GET /device/stats).
//
// A probe on the device (in this process for this device, `node -e` over the
// shared SSH connection for another one) reads raw, mostly cumulative
// counters: per-core CPU times, network and disk byte totals, plus point
// values like memory and temperatures. This agent keeps the previous raw
// sample per device and turns the difference into percentages and rates, so
// the device itself keeps no state and every poll is one round trip.
//
// The parsers below are pure text-to-data functions. They are passed to the
// probe as `helpers` and serialized with it for remote devices, so each must
// stay self-contained: no references to anything outside its own body.
import { DeviceHubError, hubFailure, hubHost, runDeviceProbe, sharedRequest } from "./device-remote.js";

// /proc/stat: per-core [idle, total] in clock ticks. iowait counts as idle;
// guest time is already included in user and nice.
export function parseProcStat(text) {
  const cores = [];
  for (const line of String(text).split("\n")) {
    const match = line.match(/^cpu\d+\s+(.*)$/);
    if (!match) continue;
    const [user = 0, nice = 0, system = 0, idle = 0, iowait = 0, irq = 0, softirq = 0, steal = 0] = match[1].trim().split(/\s+/).map(Number);
    const total = user + nice + system + idle + iowait + irq + softirq + steal;
    if (Number.isFinite(total)) cores.push([idle + iowait, total]);
  }
  return cores;
}

// /proc/meminfo, in bytes. "Available" is the kernel's own estimate of what
// can be used without swapping; cache includes reclaimable slab.
export function parseMeminfo(text) {
  const bytes = {};
  for (const line of String(text).split("\n")) {
    const match = line.match(/^([A-Za-z0-9_()]+):\s+(\d+)\s+kB$/);
    if (match) bytes[match[1]] = Number(match[2]) * 1024;
  }
  const total = bytes.MemTotal || 0;
  const available = bytes.MemAvailable ?? (bytes.MemFree || 0) + (bytes.Buffers || 0) + (bytes.Cached || 0);
  const swapTotal = bytes.SwapTotal || 0;
  return {
    total, used: Math.max(0, total - available), available,
    cached: (bytes.Cached || 0) + (bytes.SReclaimable || 0),
    swapTotal, swapUsed: Math.max(0, swapTotal - (bytes.SwapFree || 0)),
  };
}

// /proc/net/dev: cumulative received and transmitted bytes per interface.
export function parseNetDev(text) {
  const interfaces = [];
  for (const line of String(text).split("\n")) {
    const match = line.match(/^\s*([^:\s]+):\s*(.*)$/);
    if (!match) continue;
    const fields = match[2].trim().split(/\s+/).map(Number);
    if (fields.length >= 9 && Number.isFinite(fields[0]) && Number.isFinite(fields[8])) interfaces.push({ name: match[1], rx: fields[0], tx: fields[8] });
  }
  return interfaces;
}

// /proc/diskstats: cumulative bytes read and written per kernel block device.
// The kernel always counts these in 512-byte sectors.
export function parseDiskstats(text) {
  const devices = {};
  for (const line of String(text).split("\n")) {
    const fields = line.trim().split(/\s+/);
    if (fields.length < 10) continue;
    const read = Number(fields[5]);
    const write = Number(fields[9]);
    if (Number.isFinite(read) && Number.isFinite(write)) devices[fields[2]] = { read: read * 512, write: write * 512 };
  }
  return devices;
}

// /proc/mounts: filesystems on real storage, once per device (bind mounts
// repeat their device). Pseudo, memory and image filesystems (proc, tmpfs,
// overlay, squashfs, ...) are left out, as are network shares, whose size
// query can hang on a dead server.
export function parseMounts(text) {
  const REAL = new Set(["ext2", "ext3", "ext4", "xfs", "btrfs", "vfat", "exfat", "ntfs", "ntfs3", "fuseblk", "f2fs", "zfs", "jfs", "reiserfs", "hfsplus", "apfs", "bcachefs"]);
  // The kernel escapes spaces and other separators as octal (\040).
  const decode = (value) => value.replace(/\\([0-7]{3})/g, (_, octal) => String.fromCharCode(parseInt(octal, 8)));
  const seen = new Set();
  const mounts = [];
  for (const line of String(text).split("\n")) {
    const [source, target, fsType] = line.split(" ");
    if (!source || !target || !REAL.has(fsType)) continue;
    const device = decode(source);
    if ((!device.startsWith("/") && fsType !== "zfs") || seen.has(device)) continue;
    seen.add(device);
    mounts.push({ device, mount: decode(target), fsType });
  }
  return mounts;
}

// /proc/cpuinfo: the CPU model and the average current clock of all cores.
export function parseCpuinfo(text) {
  let model = "";
  const clocks = [];
  for (const line of String(text).split("\n")) {
    const match = line.match(/^([^:]+?)\s*:\s*(.*)$/);
    if (!match) continue;
    if (!model && /^(model name|Hardware|Processor|cpu model)$/.test(match[1]) && match[2]) model = match[2];
    if (match[1] === "cpu MHz") {
      const mhz = Number(match[2]);
      if (Number.isFinite(mhz) && mhz > 0) clocks.push(mhz);
    }
  }
  return { model, frequency: clocks.length ? Math.round(clocks.reduce((sum, mhz) => sum + mhz, 0) / clocks.length) : null };
}

// hwmon readings ({ chip, label, input, crit, max } in millidegrees) to at
// most eight readable sensors: CPU first, then GPU, storage and memory.
// Per-core CPU sensors and secondary NVMe sensors are skipped so they do not
// crowd out the rest of the machine.
export function temperatureList(readings) {
  const celsius = (value) => typeof value === "number" && Number.isFinite(value) ? value / 1000 : null;
  const named = [];
  for (const { chip = "", label = "", input, crit, max } of readings) {
    const value = celsius(input);
    if (value === null || value <= -40 || value >= 150) continue;
    let name;
    let rank = 4;
    if (chip === "k10temp" || chip === "zenpower") {
      rank = 0;
      if (!label || /^tctl$/i.test(label)) name = "CPU";
      else if (/^tdie$/i.test(label)) name = "CPU die";
      else if (/^tccd\d+$/i.test(label)) name = `CPU CCD${label.slice(4)}`;
      else name = `CPU ${label}`;
    } else if (chip === "coretemp") {
      const pkg = label.match(/^Package id (\d+)$/);
      if (!pkg) continue;
      rank = 0;
      name = pkg[1] === "0" ? "CPU" : `CPU ${Number(pkg[1]) + 1}`;
    } else if (/^(cpu[_-]thermal|soc[_-]thermal)$/.test(chip)) {
      rank = 0;
      name = "CPU";
    } else if (/^(amdgpu|radeon|nouveau|i915|xe)$/.test(chip)) {
      rank = 1;
      name = !label || label === "edge" ? "GPU" : label === "junction" ? "GPU junction" : label === "mem" ? "GPU memory" : `GPU ${label}`;
    } else if (chip === "nvme") {
      if (label && label !== "Composite") continue;
      rank = 2;
      name = "NVMe";
    } else if (chip === "drivetemp") {
      rank = 2;
      name = "Disk";
    } else if (/^(spd5118|jc42|ee1004)$/.test(chip)) {
      rank = 3;
      name = "Memory";
    } else if (chip === "acpitz") name = "System";
    else if (/^(r8169|r8152|igb|igc|ixgbe|e1000e|atlantic)/.test(chip)) name = "Ethernet";
    else if (/^(iwlwifi|mt7\d+|ath\d+k|rtw\d+)|(^|_)phy\d+$/.test(chip)) name = "Wi-Fi";
    else name = label ? `${chip} ${label}` : chip || "Sensor";
    const high = [crit, max].map(celsius).find((mark) => mark !== null && mark > 0 && mark < 200);
    named.push({ name, rank, celsius: Math.round(value * 10) / 10, high: high ?? null });
  }
  // A stable sort keeps the device's own order within each kind.
  named.sort((a, b) => a.rank - b.rank);
  const used = new Map();
  return named.slice(0, 8).map(({ name, celsius: value, high }) => {
    const seen = (used.get(name) || 0) + 1;
    used.set(name, seen);
    return { label: seen === 1 ? name : `${name} ${seen}`, celsius: value, high };
  });
}

// `lspci -Dmm`: each PCI slot's device name.
export function parseLspci(text) {
  const names = {};
  for (const line of String(text).split("\n")) {
    const match = line.match(/^(\S+) "[^"]*" "[^"]*" "([^"]*)"/);
    if (match) names[match[1].toLowerCase()] = match[2];
  }
  return names;
}

// A Radeon's product name. lspci has it in brackets for a graphics card
// ("Navi 31 [Radeon RX 7900 XT]"), but only the chip's code name for graphics
// built into a processor, whose own name then ends with it ("w/ Radeon 780M").
export function radeonName(device, cpuModel) {
  const product = String(device || "").match(/\[([^\]]+)\]/)?.[1] || String(cpuModel || "").match(/\bw\/ (Radeon.*)$/i)?.[1];
  return product ? product.replace(/ Graphics$/i, "").trim() : device ? `AMD ${device}` : "AMD GPU";
}

// `nvidia-smi --query-gpu=name,utilization.gpu,memory.used,memory.total
// --format=csv,noheader,nounits`: percent and MiB, "[N/A]" where a card does
// not report a figure.
export function parseNvidiaSmi(text) {
  const gpus = [];
  for (const line of String(text).split("\n")) {
    const fields = line.split(",").map((field) => field.trim());
    if (fields.length !== 4 || !fields[0]) continue;
    const [usage, used, total] = fields.slice(1).map((field) => /^\d+(\.\d+)?$/.test(field) ? Number(field) : null);
    gpus.push({ name: fields[0], usage, memoryUsed: used === null ? null : used * 1048576, memoryTotal: total === null ? null : total * 1048576, cores: null });
  }
  return gpus;
}

// macOS `ioreg -r -c IOAccelerator -d 1 -w0`: each GPU's current use. Its
// memory is the machine's own, so there is no total of its own to report.
export function parseAccelerators(text) {
  return String(text).split(/^\+-o /m).slice(1).flatMap((entry) => {
    const statistics = entry.match(/"PerformanceStatistics" = \{(.*)\}/)?.[1] || "";
    const figure = (source, pattern) => { const value = source.match(pattern)?.[1]; return value === undefined ? null : Number(value); };
    const usage = figure(statistics, /"Device Utilization %"=(\d+)/);
    if (usage === null) return [];
    return [{
      name: entry.match(/"model" = "([^"]+)"/)?.[1] || "GPU", usage,
      memoryUsed: figure(statistics, /"In use system memory"=(\d+)/), memoryTotal: null, cores: figure(entry, /"gpu-core-count" = (\d+)/),
    }];
  });
}

// macOS `vm_stat`, using Activity Monitor's definitions: used memory is app
// memory (anonymous minus purgeable) plus wired plus compressed; cached files
// are file-backed plus purgeable pages.
export function parseVmStat(text, total) {
  const pageSize = Number(String(text).match(/page size of (\d+) bytes/)?.[1]) || 4096;
  const pages = {};
  for (const line of String(text).split("\n")) {
    const match = line.match(/^"?([^:"]+)"?:\s+(\d+)\.?$/);
    if (match) pages[match[1]] = Number(match[2]) * pageSize;
  }
  const purgeable = pages["Pages purgeable"] || 0;
  const app = "Anonymous pages" in pages ? Math.max(0, pages["Anonymous pages"] - purgeable) : pages["Pages active"] || 0;
  const used = Math.min(total, app + (pages["Pages wired down"] || 0) + (pages["Pages occupied by compressor"] || 0));
  const fileBacked = pages["File-backed pages"] ?? (pages["Pages inactive"] || 0) + (pages["Pages speculative"] || 0);
  return { used, available: Math.max(0, total - used), cached: fileBacked + purgeable };
}

// macOS `sysctl -n vm.swapusage`: "total = 2048.00M  used = 1024.50M  free = ...".
export function parseSwapUsage(text) {
  const units = { K: 1024, M: 1024 ** 2, G: 1024 ** 3, T: 1024 ** 4 };
  const size = (key) => {
    const match = String(text).match(new RegExp(`${key} = ([\\d.]+)([KMGT])`));
    return match ? Math.round(Number(match[1]) * units[match[2]]) : 0;
  };
  return { swapTotal: size("total"), swapUsed: size("used") };
}

// macOS `netstat -ibn`: the link-level row of each interface carries its byte
// counters (counted from the right: the address column may be empty). A
// trailing "*" on the name marks an interface that is down.
export function parseNetstat(text) {
  const interfaces = [];
  for (const line of String(text).split("\n")) {
    const fields = line.trim().split(/\s+/);
    if (fields.length < 10 || !/^<Link#\d+>$/.test(fields[2])) continue;
    const rx = Number(fields[fields.length - 5]);
    const tx = Number(fields[fields.length - 2]);
    if (Number.isFinite(rx) && Number.isFinite(tx)) interfaces.push({ name: fields[0].replace(/\*$/, ""), up: !fields[0].endsWith("*"), rx, tx });
  }
  return interfaces;
}

// macOS `mount`: local volumes a person would recognize. The startup disk's
// system volumes share its container with "/", and nobrowse volumes
// (simulator runtimes, snapshots, recovery) are hidden in Finder too.
export function parseMacMounts(text) {
  const REAL = new Set(["apfs", "hfs", "exfat", "msdos", "ntfs", "ufs"]);
  const seen = new Set();
  const mounts = [];
  for (const line of String(text).split("\n")) {
    const match = line.match(/^(\/dev\/\S+) on (.+) \(([^()]*)\)$/);
    if (!match) continue;
    const [fsType, ...flags] = match[3].split(",").map((flag) => flag.trim());
    const mount = match[2];
    if (!REAL.has(fsType) || !flags.includes("local") || seen.has(match[1])) continue;
    if (mount !== "/" && (flags.includes("nobrowse") || mount.startsWith("/System/Volumes/"))) continue;
    seen.add(match[1]);
    mounts.push({ device: match[1], mount, fsType });
  }
  return mounts;
}

// macOS `ioreg -r -c IOBlockStorageDriver -w0 -l`: each physical disk's
// driver lists its cumulative byte counters, then every BSD device below it
// (partitions, APFS containers and volumes). Maps each BSD name to its
// physical disk's counters; `driver` tells disks on the same drive apart.
export function parseIoreg(text) {
  const devices = {};
  let driver = -1;
  let counters = null;
  let names = [];
  const flush = () => { if (counters) for (const name of names) devices[name] = counters; };
  for (const line of String(text).split("\n")) {
    if (/^\+-o /.test(line)) {
      flush();
      driver += 1;
      counters = null;
      names = [];
      continue;
    }
    if (!counters) {
      const statistics = line.match(/"Statistics" = \{(.*)\}/);
      const read = Number(statistics?.[1].match(/"Bytes \(Read\)"=(\d+)/)?.[1]);
      const write = Number(statistics?.[1].match(/"Bytes \(Write\)"=(\d+)/)?.[1]);
      if (statistics && Number.isFinite(read) && Number.isFinite(write)) {
        counters = { driver, read, write };
        continue;
      }
    }
    const name = line.match(/"BSD Name" = "([^"]+)"/);
    if (name) names.push(name[1]);
  }
  flush();
  return devices;
}

// `df -kP`, by mount point: the fallback size source for Node.js releases
// without fs.statfs.
export function parseDf(text) {
  const sizes = {};
  for (const line of String(text).split("\n").slice(1)) {
    const fields = line.trim().split(/\s+/);
    if (fields.length < 6) continue;
    const total = Number(fields[1]) * 1024;
    const used = Number(fields[2]) * 1024;
    if (Number.isFinite(total) && Number.isFinite(used)) sizes[fields.slice(5).join(" ")] = { total, used };
  }
  return sizes;
}

export const STATS_HELPERS = Object.freeze({
  parseProcStat, parseMeminfo, parseNetDev, parseDiskstats, parseMounts, parseCpuinfo, temperatureList,
  parseVmStat, parseSwapUsage, parseNetstat, parseMacMounts, parseIoreg, parseDf,
  parseLspci, radeonName, parseNvidiaSmi, parseAccelerators,
});

// The device-side probe: one raw sample. Read-only; it never reads process
// arguments, environments or file contents beyond /proc and /sys counters.
// `helpers` are the parsers above (and, in tests, a fake `run` and `read`).
export async function collectStatsSample(_options, helpers) {
  const os = await import("node:os");
  const fs = await import("node:fs/promises");
  const path = await import("node:path");
  const { execFile } = await import("node:child_process");
  const platform = helpers.platform || os.platform();
  if (platform !== "linux" && platform !== "darwin") throw new Error("Live stats are not available on this operating system.");
  const run = helpers.run || ((command, args) => new Promise((resolve) => {
    execFile(command, args, { timeout: 4000, maxBuffer: 8 * 1024 * 1024, env: { ...process.env, LC_ALL: "C" } },
      (error, stdout) => resolve(error ? "" : String(stdout)));
  }));
  const read = helpers.read || ((file) => fs.readFile(file, "utf8").catch(() => ""));
  const list = helpers.list || ((directory) => fs.readdir(directory).catch(() => []));
  const resolveLink = helpers.resolve || ((file) => fs.realpath(file).catch(() => ""));
  const number = (value) => {
    const trimmed = String(value).trim();
    return trimmed && Number.isFinite(Number(trimmed)) ? Number(trimmed) : null;
  };
  const at = Date.now();
  const addresses = new Map();
  for (const [name, entries] of Object.entries(helpers.interfaces || os.networkInterfaces())) {
    const ipv4 = (entries || []).find((entry) => !entry.internal && (entry.family === "IPv4" || entry.family === 4));
    if (ipv4) addresses.set(name, ipv4.address);
  }
  // Total and used bytes of each mount, or null when it cannot be measured.
  const sizes = async (mounts) => {
    if (helpers.sizes) return helpers.sizes(mounts);
    if (typeof fs.statfs !== "function") {
      const df = helpers.parseDf(await run("df", ["-kP"]));
      return mounts.map(({ mount }) => df[mount] || null);
    }
    return Promise.all(mounts.map(async ({ mount, fsType }) => {
      try {
        const stats = await fs.statfs(mount);
        const block = stats.frsize || stats.bsize;
        // APFS volumes share their container's free space, so a volume's use
        // is everything the container no longer has available.
        return { total: stats.blocks * block, used: (stats.blocks - (fsType === "apfs" ? stats.bavail : stats.bfree)) * block };
      } catch {
        return null;
      }
    }));
  };
  const cpus = helpers.cpus || os.cpus();
  let model = cpus[0]?.model || "";
  let frequency = cpus[0]?.speed > 0 ? cpus[0].speed : null;
  let times;
  let memory;
  let disks = [];
  let network = [];
  let temperatures = [];
  let gpus = [];
  let processCount = 0;

  if (platform === "linux") {
    const [stat, meminfo, netdev, diskstats, mountTable, cpuinfo, entries] = await Promise.all([
      read("/proc/stat"), read("/proc/meminfo"), read("/proc/net/dev"), read("/proc/diskstats"), read("/proc/mounts"), read("/proc/cpuinfo"), list("/proc"),
    ]);
    times = helpers.parseProcStat(stat);
    memory = helpers.parseMeminfo(meminfo);
    const cpu = helpers.parseCpuinfo(cpuinfo);
    model = cpu.model || model;
    frequency = cpu.frequency ?? frequency;
    processCount = entries.filter((entry) => /^\d+$/.test(entry)).length;

    const mounts = helpers.parseMounts(mountTable).slice(0, 16);
    // Filesystem labels by kernel device name; udev escapes "/" and spaces as \xNN.
    const labels = new Map();
    await Promise.all((await list("/dev/disk/by-label")).slice(0, 64).map(async (entry) => {
      const target = await resolveLink(path.join("/dev/disk/by-label", entry));
      if (target) labels.set(path.basename(target), entry.replace(/\\x([0-9a-fA-F]{2})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16))));
    }));
    const io = helpers.parseDiskstats(diskstats);
    const [measured, kernelNames] = await Promise.all([
      sizes(mounts),
      Promise.all(mounts.map(async ({ device }) => path.basename((await resolveLink(device)) || device))),
    ]);
    disks = mounts.flatMap((mount, index) => measured[index] ? [{
      ...mount, label: labels.get(kernelNames[index]) || "", total: measured[index].total, used: measured[index].used,
      read: io[kernelNames[index]]?.read ?? null, write: io[kernelNames[index]]?.write ?? null,
    }] : []);

    // Interfaces that are up, without loopback and container/VM plumbing.
    // Tunnels (WireGuard, Tailscale) report "unknown" and count when addressed.
    const interfaces = helpers.parseNetDev(netdev)
      .filter(({ name }) => name !== "lo" && !/^(veth|docker|br-|virbr|vnet|cni|flannel|cali|tap)/.test(name)).slice(0, 32);
    const states = await Promise.all(interfaces.map(({ name }) => read(`/sys/class/net/${name}/operstate`)));
    network = interfaces.filter(({ name }, index) => {
      const state = states[index].trim();
      return state === "up" || (state === "unknown" && addresses.has(name));
    }).map(({ name, rx, tx }) => ({ name, address: addresses.get(name) || "", rx, tx }));

    const readings = [];
    await Promise.all((await list("/sys/class/hwmon")).slice(0, 32).map(async (entry) => {
      const root = path.join("/sys/class/hwmon", entry);
      const [chip, files] = await Promise.all([read(path.join(root, "name")), list(root)]);
      const indexes = files.map((file) => file.match(/^temp(\d+)_input$/)?.[1]).filter(Boolean).slice(0, 16);
      const sensors = await Promise.all(indexes.map(async (index) => {
        const field = (kind) => files.includes(`temp${index}_${kind}`) ? read(path.join(root, `temp${index}_${kind}`)) : Promise.resolve("");
        const [input, label, crit, max] = await Promise.all([field("input"), field("label"), field("crit"), field("max")]);
        return { chip: chip.trim(), label: label.trim(), input: number(input), crit: number(crit), max: number(max), order: `${entry}/${index.padStart(3, "0")}` };
      }));
      readings.push(...sensors);
    }));
    // The directory scan finishes in any order; sort back to the device's own.
    readings.sort((a, b) => a.order.localeCompare(b.order, "en", { numeric: true }));
    temperatures = helpers.temperatureList(readings);

    // GPUs by the kernel driver that runs them. The AMD driver publishes its
    // figures as files, NVIDIA's only through its own tool. A card the system
    // powered down is idle, and is not woken up to be asked.
    const slots = async (driver) => (await list(`/sys/bus/pci/drivers/${driver}`)).filter((entry) => /^[0-9a-f]{4}:[0-9a-f]{2}:[0-9a-f]{2}\.[0-9a-f]$/i.test(entry)).sort().slice(0, 8);
    const [radeons, geforces] = await Promise.all([slots("amdgpu"), slots("nvidia")]);
    if (radeons.length || geforces.length) {
      const device = (slot, file) => read(`/sys/bus/pci/devices/${slot}/${file}`);
      const asleep = async (slot) => (await device(slot, "power/runtime_status")).trim() === "suspended";
      const idle = (name) => ({ name, usage: 0, memoryUsed: null, memoryTotal: null, cores: null });
      const names = helpers.parseLspci(await run("lspci", ["-Dmm"]));
      gpus = await Promise.all(radeons.map(async (slot) => {
        const name = helpers.radeonName(names[slot.toLowerCase()], model);
        if (await asleep(slot)) return idle(name);
        const [usage, used, total] = await Promise.all(["gpu_busy_percent", "mem_info_vram_used", "mem_info_vram_total"].map((file) => device(slot, file)));
        return { name, usage: number(usage), memoryUsed: number(used), memoryTotal: number(total), cores: null };
      }));
      const sleeping = await Promise.all(geforces.map(asleep));
      if (sleeping.includes(false)) gpus.push(...helpers.parseNvidiaSmi(await run("nvidia-smi", ["--query-gpu=name,utilization.gpu,memory.used,memory.total", "--format=csv,noheader,nounits"])));
      else gpus.push(...geforces.map((slot) => idle(names[slot.toLowerCase()]?.match(/\[([^\]]+)\]/)?.[1] || "NVIDIA GPU")));
    }
  } else {
    const [vmStat, swap, netstat, mountTable, ioreg, ps, accelerators] = await Promise.all([
      run("vm_stat", []), run("sysctl", ["-n", "vm.swapusage"]), run("netstat", ["-ibn"]), run("mount", []),
      run("ioreg", ["-r", "-c", "IOBlockStorageDriver", "-w0", "-l"]), run("ps", ["-A", "-o", "pid="]),
      run("ioreg", ["-r", "-c", "IOAccelerator", "-d", "1", "-w0"]),
    ]);
    gpus = helpers.parseAccelerators(accelerators);
    times = cpus.map(({ times: t }) => [t.idle, t.user + t.nice + t.sys + t.idle + t.irq]);
    const total = helpers.totalmem || os.totalmem();
    memory = { total, ...helpers.parseVmStat(vmStat, total), ...helpers.parseSwapUsage(swap) };
    processCount = ps.split("\n").filter((line) => /^\s*\d+\s*$/.test(line)).length;
    const mounts = helpers.parseMacMounts(mountTable).slice(0, 16);
    const measured = await sizes(mounts);
    const io = helpers.parseIoreg(ioreg);
    // A drive's counters go to the first volume on it only, so two volumes
    // on one drive never both show the drive's whole traffic.
    const claimed = new Set();
    disks = mounts.flatMap((mount, index) => {
      if (!measured[index]) return [];
      const counters = io[path.basename(mount.device)];
      const first = counters && !claimed.has(counters.driver);
      if (counters) claimed.add(counters.driver);
      return [{
        ...mount, label: mount.mount.startsWith("/Volumes/") ? path.basename(mount.mount) : "",
        total: measured[index].total, used: measured[index].used, read: first ? counters.read : null, write: first ? counters.write : null,
      }];
    });
    network = helpers.parseNetstat(netstat).filter(({ name, up }) => up && addresses.has(name))
      .map(({ name, rx, tx }) => ({ name, address: addresses.get(name), rx, tx }));
  }

  return {
    at, os: platform === "darwin" ? "macos" : "linux", hostname: helpers.hostname || os.hostname(), uptime: helpers.uptime ?? os.uptime(),
    cpu: { model, frequency, load: helpers.loadavg || os.loadavg(), times }, gpus, memory, disks, network, temperatures, processCount,
  };
}

// ---- Agent side: validation and deltas -----------------------------------

const text = (value, max = 256) => typeof value === "string" ? value.replace(/[\x00-\x1f\x7f]/g, "").slice(0, max) : "";
const amount = (value) => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
const counter = (value) => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;

// A raw sample from a device, with every string control-free and every
// number finite; null when its shape is not a sample at all.
export function normalizeSample(raw) {
  if (!raw || typeof raw !== "object" || !raw.cpu || !raw.memory || !Array.isArray(raw.cpu.times)) return null;
  if (typeof raw.at !== "number" || !Number.isFinite(raw.at)) return null;
  const list = (value, max) => Array.isArray(value) ? value.slice(0, max).filter((entry) => entry && typeof entry === "object") : [];
  const load = Array.isArray(raw.cpu.load) ? raw.cpu.load : [];
  return {
    at: raw.at,
    os: raw.os === "macos" ? "macos" : "linux",
    hostname: text(raw.hostname),
    uptime: amount(raw.uptime),
    cpu: {
      model: text(raw.cpu.model),
      frequency: counter(raw.cpu.frequency),
      load: [amount(load[0]), amount(load[1]), amount(load[2])],
      times: raw.cpu.times.slice(0, 1024).map((core) => Array.isArray(core) ? [amount(core[0]), amount(core[1])] : [0, 0]),
    },
    // One that reports neither its use nor its memory has nothing to show.
    gpus: list(raw.gpus, 16).map((gpu) => ({
      name: text(gpu.name) || "GPU", usage: counter(gpu.usage) === null ? null : Math.min(100, gpu.usage),
      memoryUsed: counter(gpu.memoryUsed), memoryTotal: counter(gpu.memoryTotal) || null, cores: counter(gpu.cores),
    })).filter((gpu) => gpu.usage !== null || gpu.memoryUsed !== null),
    memory: {
      total: amount(raw.memory.total), used: amount(raw.memory.used), available: amount(raw.memory.available),
      cached: amount(raw.memory.cached), swapTotal: amount(raw.memory.swapTotal), swapUsed: amount(raw.memory.swapUsed),
    },
    disks: list(raw.disks, 32).map((disk) => ({
      mount: text(disk.mount, 1024), device: text(disk.device, 1024), fsType: text(disk.fsType, 32), label: text(disk.label),
      total: amount(disk.total), used: amount(disk.used), read: counter(disk.read), write: counter(disk.write),
    })),
    network: list(raw.network, 32).map((link) => ({
      name: text(link.name, 64), address: text(link.address, 64), rx: amount(link.rx), tx: amount(link.tx),
    })),
    temperatures: list(raw.temperatures, 8).filter((sensor) => typeof sensor.celsius === "number" && Number.isFinite(sensor.celsius))
      .map((sensor) => ({ label: text(sensor.label, 64), celsius: sensor.celsius, high: counter(sensor.high) })),
    processCount: Math.round(amount(raw.processCount)),
  };
}

// A previous sample older than this is too stale to average over.
const MAX_INTERVAL_MS = 60_000;

const percent = (busy, total) => Math.round(Math.min(100, Math.max(0, (busy / total) * 100)) * 10) / 10;

// Whether `previous` can be averaged against `sample`: not stale, the clock
// did not go back, and the core count is the same.
const comparable = (sample, previous) => Boolean(previous && sample.at > previous.at
  && sample.at - previous.at <= MAX_INTERVAL_MS && previous.cpu.times.length === sample.cpu.times.length);

// Turns two normalized samples into DeviceStats. Without a usable previous
// sample (see comparable) every percentage and rate is null.
export function computeStats(sample, previous) {
  const usable = comparable(sample, previous);
  const interval = usable ? (sample.at - previous.at) / 1000 : null;
  const rate = (now, before) => interval !== null && now !== null && before !== null && before !== undefined && now >= before
    ? Math.round((now - before) / interval) : null;
  let busySum = 0;
  let totalSum = 0;
  const cores = sample.cpu.times.map(([idle, total], index) => {
    if (!usable) return null;
    const [idleBefore, totalBefore] = previous.cpu.times[index];
    const elapsed = total - totalBefore;
    const busy = elapsed - (idle - idleBefore);
    if (elapsed <= 0 || busy < 0) return null;
    busySum += busy;
    totalSum += elapsed;
    return percent(busy, elapsed);
  });
  const disksBefore = new Map((usable ? previous.disks : []).map((disk) => [`${disk.device}\n${disk.mount}`, disk]));
  const linksBefore = new Map((usable ? previous.network : []).map((link) => [link.name, link]));
  return {
    at: sample.at,
    interval: interval === null ? null : Math.round(interval * 1000) / 1000,
    os: sample.os,
    hostname: sample.hostname,
    uptime: sample.uptime,
    cpu: { model: sample.cpu.model, total: totalSum > 0 ? percent(busySum, totalSum) : null, cores, load: sample.cpu.load, frequency: sample.cpu.frequency },
    gpus: sample.gpus,
    memory: sample.memory,
    disks: sample.disks.map(({ read, write, ...disk }) => {
      const before = disksBefore.get(`${disk.device}\n${disk.mount}`);
      return { ...disk, readRate: rate(read, before?.read), writeRate: rate(write, before?.write) };
    }),
    network: sample.network.map(({ rx, tx, ...link }) => {
      const before = linksBefore.get(link.name);
      return { ...link, rxRate: rate(rx, before?.rx), txRate: rate(tx, before?.tx), rxTotal: rx, txTotal: tx };
    }),
    temperatures: sample.temperatures,
    processCount: sample.processCount,
  };
}

// How far apart the two samples of a cold poll are: long enough for the CPU
// counters to move (/proc/stat counts in 10 ms ticks), short enough to wait on.
export const BASELINE_MS = 500;

// Stats for one device ("" = this one). Concurrent calls for the same device
// share one probe; the previous raw sample per device stays in memory. With no
// usable previous sample (the first poll, or the view was closed a while) the
// poll takes a baseline sample and a second one BASELINE_MS later, so every
// answer carries CPU, disk and network figures, never empty ones.
export function createDeviceStats({ probe = runDeviceProbe, baselineMs = BASELINE_MS } = {}) {
  const previous = new Map();
  const pending = new Map();
  const read = async (host) => {
    const sample = normalizeSample(await probe(host, collectStatsSample, {}, STATS_HELPERS, { timeout: 10_000, maxBuffer: 4 * 1024 * 1024 }));
    if (!sample) throw new DeviceHubError(503, "The device returned invalid stats.");
    return sample;
  };
  return (host) => sharedRequest(pending, host, async () => {
    let sample = await read(host);
    let before = previous.get(host);
    if (!comparable(sample, before)) {
      before = sample;
      await new Promise((resolve) => setTimeout(resolve, baselineMs));
      sample = await read(host);
    }
    const stats = computeStats(sample, before);
    previous.delete(host);
    if (previous.size >= 256) previous.delete(previous.keys().next().value);
    previous.set(host, sample);
    return stats;
  });
}

const deviceStats = createDeviceStats();

export async function deviceStatsRouter(req, res, url, json) {
  if (url.pathname !== "/device/stats" || req.method !== "GET") return false;
  try {
    json(res, 200, await deviceStats(hubHost(url.searchParams.get("host") ?? "")));
  } catch (error) {
    hubFailure(json, res, error, "Live stats are unavailable from this device.");
  }
  return true;
}
