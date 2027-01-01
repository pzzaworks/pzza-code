import assert from "node:assert/strict";
import { readdirSync, readlinkSync } from "node:fs";
import { execFileSync } from "node:child_process";
import test from "node:test";
import pty from "node-pty";

// The terminal devices this process holds. A system has a few hundred of them
// for every program together, so one kept per closed terminal uses them all up.
function openTerminals() {
  if (process.platform === "linux") {
    return readdirSync("/proc/self/fd").filter((fd) => {
      try { return readlinkSync(`/proc/self/fd/${fd}`).includes("ptmx"); } catch { return false; }
    }).length;
  }
  const out = execFileSync("lsof", ["-a", "-p", String(process.pid), "-d", "0-1024"], { encoding: "utf8" });
  return out.split("\n").filter((line) => line.includes("ptmx")).length;
}

const ended = (term) => new Promise((resolve) => term.onExit(resolve));

test("a closed terminal gives its device back to the system", async () => {
  const before = openTerminals();
  await Promise.all(Array.from({ length: 5 }, async (_, i) => {
    const term = pty.spawn("/bin/sh", ["-c", i % 2 ? "exit 0" : "cat"], { cols: 80, rows: 24 });
    term.onData(() => {});
    const exit = ended(term);
    if (!(i % 2)) term.kill();
    await exit;
  }));
  for (let i = 0; i < 40 && openTerminals() > before; i++) await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(openTerminals(), before);
});
