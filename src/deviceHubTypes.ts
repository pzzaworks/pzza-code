// Data shapes for the Devices hub: live system stats, processes and Docker on
// one device. The agent (server/lib/device-stats.js, device-docker.js) returns
// exactly these; every number is finite and every string is control-free.

/** One live sample of a device. Rates and percentages compare it with the previous sample. */
export interface DeviceStats {
  /** Milliseconds since the epoch when the sample was taken on the device. */
  at: number;
  /** Seconds between this sample and the previous one; null on the first sample, when rates are unknown. */
  interval: number | null;
  os: "linux" | "macos";
  hostname: string;
  uptime: number;
  cpu: {
    model: string;
    /** 0..100 across all cores; null on the first sample. */
    total: number | null;
    /** 0..100 per logical core, in core order; null entries on the first sample. */
    cores: (number | null)[];
    load: [number, number, number];
    /** MHz, when the device reports it. */
    frequency: number | null;
  };
  /** In the device's own order; empty when it has none that reports its use. */
  gpus: DeviceGpu[];
  memory: { total: number; used: number; available: number; cached: number; swapTotal: number; swapUsed: number };
  disks: DeviceDisk[];
  network: DeviceNetwork[];
  temperatures: DeviceTemperature[];
  /** Number of processes on the device (the process list itself is fetched separately). */
  processCount: number;
}

export interface DeviceGpu {
  name: string;
  /** 0..100; null when the driver does not say. */
  usage: number | null;
  /** Bytes; null when unknown. */
  memoryUsed: number | null;
  /** Bytes of the GPU's own memory; null when it shares the device's (a Mac) or it is unknown. */
  memoryTotal: number | null;
  cores: number | null;
}

export interface DeviceDisk {
  mount: string;
  /** Filesystem source, e.g. /dev/nvme0n1p2. */
  device: string;
  fsType: string;
  /** A filesystem label when the device has one (e.g. pz-devbox-backup), else "". */
  label: string;
  total: number;
  used: number;
  /** Bytes per second; null when unknown or on the first sample. */
  readRate: number | null;
  writeRate: number | null;
}

export interface DeviceNetwork {
  name: string;
  /** IPv4 address when the interface has one, else "". */
  address: string;
  rxRate: number | null;
  txRate: number | null;
  rxTotal: number;
  txTotal: number;
}

export interface DeviceTemperature {
  /** A readable sensor name, e.g. "CPU (Tctl)" or "NVMe". */
  label: string;
  celsius: number;
  /** The sensor's own high or critical mark, when it reports one. */
  high: number | null;
}

export interface DeviceProcess {
  pid: number;
  ppid: number;
  user: string;
  /** Executable name only; arguments and environment are never read. */
  name: string;
  /** Current usage, 100 = one full core (like top); null until a second reading exists (Linux, first poll). */
  cpu: number | null;
  memory: number;
  /** Resident memory in bytes. */
  rss: number;
  /** Seconds since the process started. */
  elapsed: number;
  threads: number | null;
  /** The agent and PID 1 cannot be signalled. */
  protected: boolean;
}

export interface DeviceProcessList {
  at: number;
  processes: DeviceProcess[];
  /** How many processes exist in total (the list may be capped). */
  total: number;
}

export type ProcessSignal = "TERM" | "INT" | "HUP" | "KILL" | "STOP" | "CONT";

export type DockerAvailability =
  | { state: "ready"; version: string }
  | { state: "missing" }
  /** `reconnect`: access was granted after the shared SSH connection opened; POST /device/reconnect applies it. */
  | { state: "permission"; detail: string; reconnect?: boolean }
  | { state: "stopped"; detail: string };

export interface DockerContainer {
  id: string;
  name: string;
  image: string;
  state: "running" | "paused" | "exited" | "created" | "restarting" | "removing" | "dead";
  status: string;
  ports: string;
  createdAt: string;
  composeProject: string;
  /** Live usage for running containers; null when not running or unavailable. */
  cpu: number | null;
  memoryUsed: number | null;
  memoryLimit: number | null;
}

export interface DockerImage { id: string; repository: string; tag: string; size: number; createdAt: string; inUse: boolean }
export interface DockerVolume { name: string; driver: string; mountpoint: string; inUse: boolean }
export interface DockerNetwork { id: string; name: string; driver: string; scope: string }

export interface DockerOverview {
  availability: DockerAvailability;
  containers: DockerContainer[];
  images: DockerImage[];
  volumes: DockerVolume[];
  networks: DockerNetwork[];
}

export type DockerContainerAction = "start" | "stop" | "restart" | "pause" | "unpause" | "remove";
