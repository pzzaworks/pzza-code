// Docker for the Devices hub: GET /device/docker, POST /device/docker/container
// and GET /device/docker/logs, on this device or over SSH.
//
// Everything runs the device's own docker CLI through fixed shell scripts;
// the container id and action reach them only as quoted positional
// arguments, validated strictly first. Out of scope on purpose: exec, image
// removal and any prune.
import { DeviceHubError, hubFailure, hubHost, runDeviceShell, sharedRequest } from "./device-remote.js";
import { isJsonObject, readBody } from "./http.js";
import { plainOutput } from "./plain-output.js";
import { redactTerminalOutput } from "./terminal-redaction.js";

export const CONTAINER_ACTIONS = Object.freeze(["start", "stop", "restart", "pause", "unpause", "remove"]);
const CONTAINER_ID = /^[a-f0-9]{12,64}$/;
const CONTAINER_STATES = ["running", "paused", "exited", "created", "restarting", "removing", "dead"];
const PERMISSION_DETAIL = "Add your user to the docker group, then sign in again.";
const RECONNECT_DETAIL = "Docker access was granted after this connection opened. Reconnect to apply it.";

// One round trip for the whole overview. `docker stats --no-stream` samples
// for about two seconds, so it runs in the background while the listings are
// read and is cut off after three seconds at most. The usage section lists
// each container's image id and named volumes, which decides "in use".
export const OVERVIEW_SCRIPT = `command -v docker >/dev/null 2>&1 || { echo '@@missing'; exit 0; }
version=$(docker version --format '{{.Server.Version}}' 2>&1) || {
  echo '@@unavailable'; printf '%s\\n' "$version"
  # Access denied: report this login's groups next to the docker group's
  # members, so a connection opened before the user joined can be told apart.
  case "$version" in *ermission*denied*)
    echo '@@groups'
    printf 'user %s\\n' "$(id -un 2>/dev/null)"
    printf 'active %s\\n' "$(id -nG 2>/dev/null)"
    printf 'docker %s\\n' "$( (getent group docker || grep '^docker:' /etc/group) 2>/dev/null | head -n 1)" ;;
  esac
  exit 0
}
stats=$(mktemp 2>/dev/null) || stats=
if [ -n "$stats" ]; then
  trap 'rm -f "$stats"' EXIT
  docker stats --no-stream --no-trunc --format '{{json .}}' >"$stats" 2>/dev/null &
  sampler=$!
fi
echo '@@version'; printf '%s\\n' "$version"
echo '@@containers'; docker ps -a --no-trunc --format '{{json .}}' 2>/dev/null
echo '@@usage'
ids=$(docker ps -aq --no-trunc 2>/dev/null)
if [ -n "$ids" ]; then docker inspect --type container --format '{{.Image}}{{range .Mounts}}{{if eq .Type "volume"}} {{.Name}}{{end}}{{end}}' $ids 2>/dev/null; fi
echo '@@images'; docker images --no-trunc --format '{{json .}}' 2>/dev/null
echo '@@volumes'; docker volume ls --format '{{json .}}' 2>/dev/null
echo '@@networks'; docker network ls --no-trunc --format '{{json .}}' 2>/dev/null
if [ -n "$stats" ]; then
  waited=0
  while kill -0 "$sampler" 2>/dev/null && [ "$waited" -lt 30 ]; do sleep 0.1; waited=$((waited + 1)); done
  kill "$sampler" 2>/dev/null
  echo '@@stats'; cat "$stats"
fi
`;

// $1 action, $2 container id. A running container is never removed: there
// is no force flag, and the state is checked first so the answer is clear.
export const ACTION_SCRIPT = `command -v docker >/dev/null 2>&1 || { echo 'docker: command not found' >&2; exit 127; }
case "$1" in
  remove)
    state=$(docker inspect --type container --format '{{.State.Status}}' "$2") || exit 1
    case "$state" in running|paused|restarting) exit 75 ;; esac
    docker rm "$2" >/dev/null ;;
  start|stop|restart|pause|unpause) docker "$1" "$2" >/dev/null ;;
  *) exit 64 ;;
esac
`;

// $1 line count, $2 container id. Lines are cut on the device so one huge
// line cannot blow the transfer limit, by bytes: in a UTF-8 locale a Mac's cut
// stops at the first broken character.
export const LOGS_SCRIPT = `command -v docker >/dev/null 2>&1 || { echo 'docker: command not found' >&2; exit 127; }
docker inspect --type container --format '{{.Id}}' "$2" >/dev/null || exit 1
docker logs --tail "$1" --timestamps "$2" 2>&1 | LC_ALL=C cut -b1-8000
`;

const text = (value, max = 512) => typeof value === "string" ? value.replace(/[\x00-\x1f\x7f]/g, "").slice(0, max) : "";

// "1.5GB" (decimal) or "512MiB" (binary) to bytes; null when unreadable.
export function parseDockerSize(value) {
  const match = String(value ?? "").trim().match(/^([\d.]+)\s*([kKMGTP]?)(i?)B$/);
  if (!match) return null;
  const power = ["", "K", "M", "G", "T", "P"].indexOf(match[2].toUpperCase());
  const size = Number(match[1]) * (match[3] ? 1024 : 1000) ** power;
  return Number.isFinite(size) ? Math.round(size) : null;
}

// Whether the overview's groups report shows a user who is a member of the
// docker group in /etc/group while this login does not have that group: the
// login (typically a shared SSH connection) started before the user was
// added, and only a new login picks the membership up.
export function joinedDockerAfterLogin(lines) {
  const field = (key) => lines.find((line) => line.startsWith(`${key} `))?.slice(key.length + 1).trim() ?? "";
  const user = field("user");
  // getent/etc/group format: docker:x:<gid>:member,member
  const [name, , , members = ""] = field("docker").split(":");
  return Boolean(user) && name === "docker" && members.split(",").map((member) => member.trim()).includes(user)
    && !field("active").split(/\s+/).includes("docker");
}

// Why the daemon did not answer, from the CLI's own error output and, when
// access was denied, the groups report.
export function dockerAvailability(output, groups = []) {
  const message = String(output);
  if (/permission denied/i.test(message)) {
    return joinedDockerAfterLogin(groups) ? { state: "permission", detail: RECONNECT_DETAIL, reconnect: true } : { state: "permission", detail: PERMISSION_DETAIL };
  }
  if (/cannot connect|daemon running|failed to connect|no such file or directory|connection refused|dial unix/i.test(message)) {
    return { state: "stopped", detail: "The Docker daemon is not running." };
  }
  return { state: "stopped", detail: "Docker did not respond." };
}

export function containerState(state, status) {
  const normalized = String(state ?? "").toLowerCase();
  if (CONTAINER_STATES.includes(normalized)) return normalized;
  // Older engines have no State field; their Status text still says it.
  const summary = String(status ?? "");
  if (/^Up\b/.test(summary)) return /\(Paused\)/i.test(summary) ? "paused" : "running";
  if (/^Restarting/i.test(summary)) return "restarting";
  if (/^Created/i.test(summary)) return "created";
  if (/^Removal/i.test(summary)) return "removing";
  if (/^Dead/i.test(summary)) return "dead";
  return "exited";
}

const jsonLines = (lines, max) => lines.slice(0, max).flatMap((line) => {
  try {
    const value = JSON.parse(line);
    return value && typeof value === "object" && !Array.isArray(value) ? [value] : [];
  } catch {
    return [];
  }
});

const EMPTY = Object.freeze({ containers: [], images: [], volumes: [], networks: [] });

// The overview script's sectioned output to a DockerOverview.
export function parseDockerOverview(stdout) {
  const sections = new Map();
  let current = null;
  for (const line of String(stdout).split("\n")) {
    const marker = line.match(/^@@(\w+)$/);
    if (marker) {
      current = marker[1];
      sections.set(current, []);
    } else if (current && line.trim()) {
      sections.get(current).push(line);
    }
  }
  const section = (name) => sections.get(name) || [];
  if (sections.has("missing")) return { availability: { state: "missing" }, ...EMPTY };
  if (sections.has("unavailable")) return { availability: dockerAvailability(section("unavailable").join("\n"), section("groups")), ...EMPTY };
  if (!sections.has("version")) return { availability: { state: "stopped", detail: "Docker did not respond." }, ...EMPTY };
  const version = text(section("version").find((line) => /^\d[\w.+~-]*$/.test(line.trim()))?.trim() || section("version")[0]?.trim() || "", 64);

  const imagesInUse = new Set();
  const volumesInUse = new Set();
  for (const line of section("usage").slice(0, 4096)) {
    const [image, ...volumes] = line.trim().split(/\s+/);
    if (image) imagesInUse.add(image);
    for (const volume of volumes) volumesInUse.add(volume);
  }

  const stats = jsonLines(section("stats"), 4096).filter((row) => typeof row.ID === "string" && row.ID);
  const usageOf = (id) => {
    const row = stats.find((entry) => entry.ID === id || id.startsWith(entry.ID));
    if (!row) return { cpu: null, memoryUsed: null, memoryLimit: null };
    const cpu = Number.parseFloat(String(row.CPUPerc ?? ""));
    const [used, limit] = String(row.MemUsage ?? "").split("/").map(parseDockerSize);
    return { cpu: Number.isFinite(cpu) && cpu >= 0 ? Math.round(cpu * 100) / 100 : null, memoryUsed: used ?? null, memoryLimit: limit ?? null };
  };

  const containers = jsonLines(section("containers"), 2048).flatMap((row) => {
    const id = typeof row.ID === "string" ? row.ID.toLowerCase() : "";
    if (!CONTAINER_ID.test(id)) return [];
    const state = containerState(row.State, row.Status);
    const labels = typeof row.Labels === "string" ? row.Labels : "";
    return [{
      id, name: text(String(row.Names ?? "").split(",")[0], 256), image: text(row.Image), state, status: text(row.Status, 256),
      ports: text(row.Ports, 1024), createdAt: text(row.CreatedAt, 64),
      composeProject: text(labels.match(/(?:^|,)com\.docker\.compose\.project=([^,]*)/)?.[1] ?? "", 128),
      ...(state === "running" ? usageOf(id) : { cpu: null, memoryUsed: null, memoryLimit: null }),
    }];
  });
  const images = jsonLines(section("images"), 4096).flatMap((row) => {
    const id = text(row.ID, 128);
    if (!id) return [];
    return [{ id, repository: text(row.Repository), tag: text(row.Tag, 256), size: parseDockerSize(row.Size) ?? 0, createdAt: text(row.CreatedAt, 64), inUse: imagesInUse.has(id) }];
  });
  const volumes = jsonLines(section("volumes"), 4096).flatMap((row) => {
    const name = text(row.Name, 256);
    return name ? [{ name, driver: text(row.Driver, 64), mountpoint: text(row.Mountpoint, 1024), inUse: volumesInUse.has(name) }] : [];
  });
  const networks = jsonLines(section("networks"), 1024).flatMap((row) => {
    const id = text(row.ID, 128);
    return id ? [{ id, name: text(row.Name, 256), driver: text(row.Driver, 64), scope: text(row.Scope, 32) }] : [];
  });
  return { availability: { state: "ready", version }, containers, images, volumes, networks };
}

// A failed action or log read to the error the route answers with.
export function dockerFailure({ code, stderr }, fallback) {
  if (code === 127) return new DeviceHubError(503, "Docker is not installed on this device.");
  const message = String(stderr);
  if (/No such (container|object)/i.test(message)) return new DeviceHubError(409, "The container no longer exists.");
  const availability = dockerAvailability(message);
  if (availability.state === "permission") return new DeviceHubError(503, `Docker refused access. ${PERMISSION_DETAIL}`);
  if (availability.detail === "The Docker daemon is not running.") return new DeviceHubError(503, availability.detail);
  const line = text(message.split("\n").find((entry) => entry.trim()) || "", 240).replace(/^Error response from daemon:\s*/i, "");
  // The daemon's own wording for a container in the wrong state.
  if (/is not running|is already|is not paused|is paused|is restarting|conflict/i.test(line)) return new DeviceHubError(409, line);
  return new DeviceHubError(503, line ? `${fallback} ${line}` : fallback);
}

// Log output to display lines: escape sequences and control characters
// removed, each line capped, then secrets redacted across the whole text (a
// private key block spans lines).
export function cleanLogLines(output, max = 2000) {
  const lines = String(output).split("\n");
  if (lines.at(-1) === "") lines.pop();
  const cleaned = lines.slice(-max).map((line) => plainOutput(line).replace(/\t/g, "  ").slice(0, 2000));
  return cleaned.length ? redactTerminalOutput(cleaned.join("\n")).text.split("\n") : [];
}

export function validContainerId(value) {
  if (typeof value !== "string" || !CONTAINER_ID.test(value)) throw new DeviceHubError(400, "Container ID is invalid.");
  return value;
}

// lines: 1..2000, 300 when absent.
export function parseLines(value) {
  if (value === null || value === undefined || value === "") return 300;
  if (!/^\d{1,4}$/.test(String(value)) || Number(value) < 1 || Number(value) > 2000) throw new DeviceHubError(400, "lines must be between 1 and 2000.");
  return Number(value);
}

export function createDeviceDocker({ shell = runDeviceShell } = {}) {
  const pending = new Map();
  const overview = (host) => sharedRequest(pending, `overview\n${host}`, async () => {
    const { stdout } = await shell(host, OVERVIEW_SCRIPT, [], { timeout: 10_000, maxBuffer: 8 * 1024 * 1024 });
    return parseDockerOverview(stdout);
  });
  const act = (host, id, action) => {
    validContainerId(id);
    if (!CONTAINER_ACTIONS.includes(action)) throw new DeviceHubError(400, "Invalid container action.");
    return sharedRequest(pending, `action\n${host}\n${id}\n${action}`, async () => {
      // `docker stop` waits up to ten seconds for a clean exit before killing.
      const outcome = await shell(host, ACTION_SCRIPT, [action, id], { timeout: 25_000, maxBuffer: 256 * 1024 });
      if (outcome.code === 75) throw new DeviceHubError(409, "Stop the container first.");
      if (outcome.code === 64) throw new DeviceHubError(400, "Invalid container action.");
      if (outcome.code !== 0) throw dockerFailure(outcome, `Could not ${action} the container.`);
      return { id, action };
    });
  };
  const logs = (host, id, lines) => {
    validContainerId(id);
    return sharedRequest(pending, `logs\n${host}\n${id}\n${lines}`, async () => {
      const outcome = await shell(host, LOGS_SCRIPT, [String(lines), id], { timeout: 10_000, maxBuffer: 16 * 1024 * 1024 });
      if (outcome.code !== 0) throw dockerFailure(outcome, "Could not read the container's logs.");
      return { lines: cleanLogLines(outcome.stdout, lines) };
    });
  };
  return { overview, act, logs };
}

const deviceDocker = createDeviceDocker();

export async function deviceDockerRouter(req, res, url, json) {
  if (url.pathname === "/device/docker" && req.method === "GET") {
    try { json(res, 200, await deviceDocker.overview(hubHost(url.searchParams.get("host") ?? ""))); }
    catch (error) { hubFailure(json, res, error, "Docker is unavailable on this device."); }
    return true;
  }
  if (url.pathname === "/device/docker/container" && req.method === "POST") {
    const body = await readBody(req);
    try {
      if (!isJsonObject(body)) throw new DeviceHubError(400, "invalid request");
      json(res, 200, await deviceDocker.act(hubHost(body.host), body.id, body.action));
    } catch (error) {
      hubFailure(json, res, error, "Could not change the container.");
    }
    return true;
  }
  if (url.pathname === "/device/docker/logs" && req.method === "GET") {
    try {
      const host = hubHost(url.searchParams.get("host") ?? "");
      json(res, 200, await deviceDocker.logs(host, url.searchParams.get("id"), parseLines(url.searchParams.get("lines"))));
    } catch (error) {
      hubFailure(json, res, error, "Container logs are unavailable.");
    }
    return true;
  }
  return false;
}
