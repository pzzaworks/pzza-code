// Devices hub Docker: output parsing, availability classification, strict
// validation, and the real shell scripts run against a stand-in docker CLI.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  LOGS_SCRIPT,
  cleanLogLines, containerState, createDeviceDocker, dockerAvailability, dockerFailure, parseDockerOverview, parseDockerSize, parseLines, validContainerId,
} from "../lib/device-docker.js";
import { DeviceHubError } from "../lib/device-remote.js";

const RUNNING = "a".repeat(64);
const STOPPED = "b".repeat(64);
const container = (id, name, state, status, labels = "") => JSON.stringify({
  Command: "\"secret-arg\"", CreatedAt: "2026-01-01 10:00:00 +0000 UTC", ID: id, Image: "nginx:latest", Labels: labels, Names: name,
  Ports: "0.0.0.0:8080->80/tcp", State: state, Status: status,
});

const OVERVIEW = [
  "@@version", "WARNING: something", "27.3.1",
  "@@containers",
  container(RUNNING, "web", "running", "Up 2 hours", "com.docker.compose.project=shop,com.docker.compose.service=web"),
  container(STOPPED, "old\u001b]0;x", "", "Exited (0) 3 days ago"),
  container("not-an-id", "bad", "running", "Up"),
  "{broken",
  "@@usage", "sha256:1111 shop_data", "sha256:2222",
  "@@images",
  JSON.stringify({ ID: "sha256:1111", Repository: "nginx", Tag: "latest", Size: "187MB", CreatedAt: "2026-01-01" }),
  JSON.stringify({ ID: "sha256:3333", Repository: "<none>", Tag: "<none>", Size: "1.5GB", CreatedAt: "2025-01-01" }),
  "@@volumes",
  JSON.stringify({ Driver: "local", Mountpoint: "/var/lib/docker/volumes/shop_data/_data", Name: "shop_data" }),
  JSON.stringify({ Driver: "local", Mountpoint: "/var/lib/docker/volumes/orphan/_data", Name: "orphan" }),
  "@@networks", JSON.stringify({ ID: "c".repeat(64), Name: "bridge", Driver: "bridge", Scope: "local" }),
  "@@stats", JSON.stringify({ ID: RUNNING, CPUPerc: "1.53%", MemUsage: "10.5MiB / 1GiB" }),
].join("\n");

test("the overview output becomes normalized containers, images, volumes and networks", () => {
  const overview = parseDockerOverview(OVERVIEW);
  assert.deepEqual(overview.availability, { state: "ready", version: "27.3.1" });
  assert.equal(overview.containers.length, 2);
  assert.deepEqual(overview.containers[0], {
    id: RUNNING, name: "web", image: "nginx:latest", state: "running", status: "Up 2 hours", ports: "0.0.0.0:8080->80/tcp",
    createdAt: "2026-01-01 10:00:00 +0000 UTC", composeProject: "shop", cpu: 1.53, memoryUsed: Math.round(10.5 * 1024 ** 2), memoryLimit: 1024 ** 3,
  });
  assert.equal(overview.containers[1].state, "exited");
  assert.equal(overview.containers[1].name, "old]0;x");
  assert.equal(overview.containers[1].cpu, null);
  assert.ok(!JSON.stringify(overview).includes("secret-arg"));
  assert.deepEqual(overview.images.map(({ id, size, inUse }) => [id, size, inUse]), [["sha256:1111", 187_000_000, true], ["sha256:3333", 1_500_000_000, false]]);
  assert.deepEqual(overview.volumes.map(({ name, inUse }) => [name, inUse]), [["shop_data", true], ["orphan", false]]);
  assert.deepEqual(overview.networks, [{ id: "c".repeat(64), name: "bridge", driver: "bridge", scope: "local" }]);
});

test("availability is classified from the CLI's own errors", () => {
  assert.deepEqual(parseDockerOverview("@@missing\n").availability, { state: "missing" });
  assert.deepEqual(dockerAvailability("permission denied while trying to connect to the docker API at unix:///var/run/docker.sock"),
    { state: "permission", detail: "Add your user to the docker group, then sign in again." });
  assert.deepEqual(dockerAvailability("Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?"),
    { state: "stopped", detail: "The Docker daemon is not running." });
  assert.equal(parseDockerOverview("@@unavailable\nfailed to connect to the docker API at unix:///x.sock\n").availability.state, "stopped");
  assert.deepEqual(parseDockerOverview("").availability, { state: "stopped", detail: "Docker did not respond." });
});

test("sizes, states and failures are normalized", () => {
  assert.equal(parseDockerSize("0B"), 0);
  assert.equal(parseDockerSize("5.59kB"), 5590);
  assert.equal(parseDockerSize("512MiB"), 512 * 1024 ** 2);
  assert.equal(parseDockerSize("N/A"), null);
  assert.equal(containerState(undefined, "Up 3 minutes (Paused)"), "paused");
  assert.equal(containerState("", "Restarting (1) 5 seconds ago"), "restarting");
  assert.equal(containerState("Running", ""), "running");
  assert.deepEqual([dockerFailure({ code: 127, stderr: "" }, "x").status, dockerFailure({ code: 1, stderr: "Error: No such container: abc" }, "x").status], [503, 409]);
  const conflict = dockerFailure({ code: 1, stderr: "Error response from daemon: container abc is not running\n" }, "x");
  assert.equal(conflict.status, 409);
  assert.equal(conflict.message, "container abc is not running");
  assert.match(dockerFailure({ code: 1, stderr: "permission denied while trying to connect" }, "x").message, /docker group/);
});

test("ids, actions and log line counts are validated strictly", async () => {
  assert.equal(validContainerId("abcdef012345"), "abcdef012345");
  for (const id of ["ABCDEF012345", "abc", "a".repeat(65), "web", "abcdef012345; rm -rf /", 12, undefined]) {
    assert.throws(() => validContainerId(id), (error) => error instanceof DeviceHubError && error.status === 400, String(id));
  }
  assert.equal(parseLines(null), 300);
  assert.equal(parseLines("2000"), 2000);
  for (const value of ["0", "2001", "-5", "1.5", "x"]) assert.throws(() => parseLines(value), { status: 400 });
  const docker = createDeviceDocker({ shell: async () => assert.fail("nothing runs for an invalid request") });
  assert.throws(() => docker.act("", RUNNING, "exec"), { status: 400 });
  assert.throws(() => docker.act("", "../x", "stop"), { status: 400 });
  assert.throws(() => docker.logs("", "x", 10), { status: 400 });
});

test("log lines lose escape sequences and control characters, are capped and redacted", () => {
  // Fake secrets, assembled at run time so the source holds nothing a secret
  // scanner (rightly) refuses to commit.
  const keyType = ["OPENSSH", "PRIVATE", "KEY"].join(" ");
  const lines = cleanLogLines([
    "2026-01-01T00:00:00Z \u001b[31mred\u001b[0m text\r", `2026-01-01T00:00:01Z ${"pass" + "word"}=${"not-a-real-" + "secret"}`, "x".repeat(5000),
    `-----BEGIN ${keyType}-----`, Buffer.from("fake key body for the test").toString("base64"), `-----END ${keyType}-----`, "",
  ].join("\n"));
  assert.equal(lines[0], "2026-01-01T00:00:00Z red text");
  assert.equal(lines[1], "[REDACTED]");
  assert.equal(lines[2].length, 2000);
  assert.deepEqual(lines.slice(3), ["[REDACTED]", "[REDACTED]", "[REDACTED]"]);
  assert.deepEqual(cleanLogLines(""), []);
});

// A stand-in docker CLI on PATH: answers like a real engine with one running
// and one stopped container and records every invocation.
async function fakeDocker(t) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "pzza-fake-docker-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const calls = path.join(directory, "calls");
  const fixture = path.join(directory, "overview");
  await writeFile(fixture, OVERVIEW);
  const section = (name) => `awk '/^@@/{s=$0; next} s=="@@${name}"' "${fixture}"`;
  await writeFile(path.join(directory, "docker"), `#!/bin/sh
echo "$*" >> "${calls}"
case "$1" in
  version) echo 27.3.1 ;;
  stats) sleep 0.2; ${section("stats")} ;;
  ps) if [ "$2" = "-aq" ]; then echo ${RUNNING}; echo ${STOPPED}; else ${section("containers")}; fi ;;
  inspect)
    for last; do :; done
    case "$*" in
      *State.Status*) case "$last" in ${RUNNING}) echo running ;; ${STOPPED}) echo exited ;; *) echo "Error: No such object: $last" >&2; exit 1 ;; esac ;;
      *Mounts*) ${section("usage")} ;;
      *) case "$last" in ${RUNNING}|${STOPPED}) echo "$last" ;; *) echo "Error: No such container: $last" >&2; exit 1 ;; esac ;;
    esac ;;
  images) ${section("images")} ;;
  volume) ${section("volumes")} ;;
  network) ${section("networks")} ;;
  logs) printf '2026-01-01T00:00:00Z \\033[32mready\\033[0m\\n2026-01-01T00:00:01Z token=abc123\\n'; echo "2026-01-01T00:00:02Z warn" >&2 ;;
  stop|start|restart|pause|unpause|rm) echo "$2" ;;
  *) exit 1 ;;
esac
`);
  await chmod(path.join(directory, "docker"), 0o755);
  const env = { ...process.env, PATH: `${directory}:${process.env.PATH}` };
  const shell = (_host, script, args, options) => new Promise((resolve) => {
    execFile("sh", ["-c", script, "sh", ...args], { ...options, env }, (error, stdout, stderr) => resolve({ code: error ? error.code : 0, stdout, stderr }));
  });
  return { docker: createDeviceDocker({ shell }), calls: async () => (await readFile(calls, "utf8").catch(() => "")).trim().split("\n").filter(Boolean) };
}

test("the real overview, action and log scripts work against a docker CLI", { skip: os.platform() === "win32" }, async (t) => {
  const { docker, calls } = await fakeDocker(t);
  const overview = await docker.overview("");
  assert.equal(overview.availability.state, "ready");
  assert.equal(overview.containers.length, 2);
  assert.equal(overview.containers[0].cpu, 1.53);
  assert.equal(overview.images[0].inUse, true);

  assert.deepEqual(await docker.act("", STOPPED, "start"), { id: STOPPED, action: "start" });
  assert.ok((await calls()).includes(`start ${STOPPED}`));
  // A running container is refused before docker rm ever runs; a stopped one is removed without force.
  await assert.rejects(docker.act("", RUNNING, "remove"), { status: 409, message: "Stop the container first." });
  assert.ok(!(await calls()).some((call) => call.startsWith("rm")));
  assert.deepEqual(await docker.act("", STOPPED, "remove"), { id: STOPPED, action: "remove" });
  assert.ok((await calls()).includes(`rm ${STOPPED}`));
  await assert.rejects(docker.act("", "d".repeat(12), "remove"), { status: 409, message: "The container no longer exists." });
  assert.ok(!(await calls()).some((call) => /\b(-f|--force|exec|prune|rmi)\b/.test(call)));

  const { lines } = await docker.logs("", RUNNING, 50);
  assert.deepEqual(lines, ["2026-01-01T00:00:00Z ready", "[REDACTED]", "2026-01-01T00:00:02Z warn"]);
  assert.ok((await calls()).includes(`logs --tail 50 --timestamps ${RUNNING}`));
  await assert.rejects(docker.logs("", "e".repeat(12), 50), { status: 409 });
});

test("a broken character in a log does not hide the lines after it", { skip: os.platform() === "win32" }, () => new Promise((resolve, reject) => {
  const stub = "docker() { case $1 in logs) printf 'one\\nbad \\377 x\\nthree\\n' ;; esac; }\n";
  execFile("/bin/sh", ["-c", stub + LOGS_SCRIPT, "sh", "50", RUNNING], { env: { PATH: process.env.PATH, LC_ALL: "en_US.UTF-8" }, encoding: "utf8" }, (error, stdout) => {
    try { assert.equal(error, null); assert.deepEqual(stdout.trim().split("\n").map((line) => line.replace("\ufffd", "?")), ["one", "bad ? x", "three"]); resolve(); } catch (failure) { reject(failure); }
  });
}));

test("without a docker binary the overview says missing", { skip: os.platform() === "win32" }, async () => {
  const shell = (_host, script, args, options) => new Promise((resolve) => {
    execFile("/bin/sh", ["-c", script, "sh", ...args], { ...options, env: { PATH: "/nonexistent" } }, (error, stdout, stderr) => resolve({ code: error ? error.code : 0, stdout, stderr }));
  });
  const docker = createDeviceDocker({ shell });
  assert.deepEqual((await docker.overview("")).availability, { state: "missing" });
  await assert.rejects(docker.logs("", RUNNING, 5), { status: 503, message: "Docker is not installed on this device." });
});

test("a login opened before the user joined the docker group asks for a reconnect", () => {
  const denied = "permission denied while trying to connect to the docker API at unix:///var/run/docker.sock";
  const report = (active, members) => `@@unavailable\n${denied}\n@@groups\nuser dev\nactive ${active}\ndocker docker:x:108:${members}\n`;
  assert.deepEqual(parseDockerOverview(report("dev adm sudo", "other,dev")).availability,
    { state: "permission", detail: "Docker access was granted after this connection opened. Reconnect to apply it.", reconnect: true });
  // Already active in this login, or never a member: a reconnect would not help.
  for (const [active, members] of [["dev docker", "dev"], ["dev sudo", "other"], ["dev sudo", ""]]) {
    assert.deepEqual(parseDockerOverview(report(active, members)).availability, { state: "permission", detail: "Add your user to the docker group, then sign in again." });
  }
  assert.equal(parseDockerOverview(`@@unavailable\n${denied}\n@@groups\nuser \nactive \ndocker \n`).availability.reconnect, undefined);
});

test("the overview script reports this login's groups only when access is denied", { skip: os.platform() === "win32" }, async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "pzza-fake-groups-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const tool = async (name, body) => {
    await writeFile(path.join(directory, name), `#!/bin/sh\n${body}\n`);
    await chmod(path.join(directory, name), 0o755);
  };
  await tool("docker", 'echo "permission denied while trying to connect to the docker API at unix:///var/run/docker.sock" >&2; exit 1');
  await tool("id", 'case "$1" in -un) echo dev ;; -nG) echo "dev adm sudo" ;; esac');
  await tool("getent", '[ "$1 $2" = "group docker" ] && echo "docker:x:108:dev"');
  const shell = (_host, script, args, options) => new Promise((resolve) => {
    execFile("/bin/sh", ["-c", script, "sh", ...args], { ...options, env: { PATH: `${directory}:/usr/bin:/bin` } }, (error, stdout, stderr) => resolve({ code: error ? error.code : 0, stdout, stderr }));
  });
  const overview = await createDeviceDocker({ shell }).overview("dev@fixture");
  assert.deepEqual(overview.availability, { state: "permission", detail: "Docker access was granted after this connection opened. Reconnect to apply it.", reconnect: true });
});
