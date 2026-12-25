import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { build } from "esbuild";
import { SESSION_AGENT_IDS } from "../lib/session-agents.js";

// The handoff choices as the app bundles them, on an empty in-memory localStorage.
async function loadHandoff(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "pzza-handoff-test-"));
  const globals = new Map(["navigator", "localStorage", "window", "document", "self"].map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  t.after(async () => {
    for (const [key, descriptor] of globals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
    await rm(dir, { recursive: true, force: true });
  });
  const storage = new Map();
  Object.defineProperty(globalThis, "window", { configurable: true, value: new EventTarget() });
  Object.defineProperty(globalThis, "self", { configurable: true, value: globalThis });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { platform: "MacIntel", userAgent: "" } });
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    getItem: (key) => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value), removeItem: (key) => storage.delete(key),
  } });
  const outfile = path.join(dir, "handoff.mjs");
  await build({ entryPoints: ["src/sessionMove.ts"], outfile, bundle: true, format: "esm", platform: "node", logLevel: "silent", loader: { ".css": "empty", ".svg": "empty", ".png": "empty" } });
  return import(pathToFileURL(outfile).href);
}

const UUID = "7f3c2a10-4b5d-4e6f-8a9b-0c1d2e3f4a5b";
const here = { id: "this-mac", name: "MacBook", host: "" };
const mini = { id: "mini", name: "Mac mini", host: "mini" };
const account = (provider, dir, email) => ({ provider, label: dir.split("/").pop().slice(1), dir, ...(email ? { email } : {}) });

const plan = (agent, extra = {}) => ({
  tileId: "t", session: "api", host: "", folder: "/Users/dev/app", agent, mode: agent ? "default" : null,
  conversation: agent ? { id: UUID, title: "", lastAt: 0, account: null } : null, conversations: [], reported: agent === "claude",
  carryBlocked: agent === "claude" || agent === "codex" ? null : "no carry", readable: !!agent, statusSince: null, wait: null, idleKnown: agent === "claude",
  ...extra,
});

test("the same agent continues the same conversation under another account or on another device", async (t) => {
  const { carryChoices, defaultCarry } = await loadHandoff(t);
  const work = account("claude", "/Users/dev/.claude-work", "dev@example.com");
  const sameAgentOtherAccount = { device: here, agent: "claude", mode: "default", account: work };
  assert.equal(carryChoices(plan("claude"), sameAgentOtherAccount).conversation, null);
  assert.equal(defaultCarry(plan("claude"), sameAgentOtherAccount), "conversation");
  assert.equal(defaultCarry(plan("codex"), { device: mini, agent: "codex", mode: "readOnly", account: null }), "conversation", "another device, same account");
  // Nothing would change: only a fresh start from a brief is left.
  const nothing = { device: here, agent: "claude", mode: "default", account: null };
  assert.match(carryChoices(plan("claude"), nothing).conversation, /another account or device/);
  assert.equal(defaultCarry(plan("claude"), nothing), "brief");
  // A conversation that cannot be copied in its own format goes as a brief.
  assert.equal(defaultCarry(plan("gemini"), { device: mini, agent: "gemini", mode: "default", account: null }), "brief");
});

test("every catalog agent can take over another agent's session from a brief", async (t) => {
  const { carryChoices, defaultCarry } = await loadHandoff(t);
  for (const source of ["claude", "codex", "opencode", "aider", "amp", null]) {
    for (const agent of SESSION_AGENT_IDS) {
      if (agent === source) continue;
      const target = { device: here, agent, mode: null, account: null };
      assert.equal(carryChoices(plan(source), target).brief, null, `${source} -> ${agent}`);
      assert.match(carryChoices(plan(source), target).conversation, /same agent/, `${source} -> ${agent}`);
      assert.equal(defaultCarry(plan(source), target), "brief", `${source} -> ${agent}`);
    }
  }
});

test("the original is given up only for an agent seen in the right conversation", async (t) => {
  const { takenOver } = await loadHandoff(t);
  const row = (command, launch) => ({ session: "api-2", window: 0, command, active: true, ...(launch ? { launch: { mode: null, account: null, ...launch } } : {}) });
  assert.equal(takenOver(undefined, "claude", UUID), false, "no session");
  assert.equal(takenOver(row("zsh"), "claude", UUID), false, "still a shell: the command failed");
  assert.equal(takenOver(row("claude"), "claude", UUID), false, "at a startup question it reports no conversation");
  assert.equal(takenOver(row("claude", { conversation: "00000000-0000-4000-8000-000000000000" }), "claude", UUID), false, "another conversation");
  assert.equal(takenOver(row("claude", { conversation: UUID }), "claude", UUID), true);
  assert.equal(takenOver(row("claude", { conversation: UUID }), "claude", null), true, "a brief starts a new conversation");
  assert.equal(takenOver(row("codex"), "codex", null), true, "other agents report nothing more");
});

test("a handoff runs with the session as it is when it starts", async (t) => {
  const { refreshPlan } = await loadHandoff(t);
  const other = "1f3c2a10-4b5d-4e6f-8a9b-0c1d2e3f4a5b";
  const talk = (id) => ({ id, title: "", lastAt: 0, account: null });
  // Claude Code moved on to another conversation while the handoff waited.
  assert.equal(refreshPlan(plan("claude"), plan("claude", { conversation: talk(other), statusSince: 5 })).conversation.id, other);
  // For an agent that does not report one, the user's pick stays.
  const seen = plan("codex", { conversation: talk(other), conversations: [talk(UUID), talk(other)] });
  assert.equal(refreshPlan(seen, plan("codex", { conversations: [talk(UUID), talk(other)] })).conversation.id, other);
  assert.throws(() => refreshPlan(plan("claude"), plan(null)), /Something else runs/);
});

test("a shell moves with only its work, and only to another device", async (t) => {
  const { carryChoices, defaultCarry } = await loadHandoff(t);
  assert.equal(defaultCarry(plan(null), { device: mini, agent: null, mode: null, account: null }), "none");
  assert.equal(defaultCarry(plan(null), { device: here, agent: null, mode: null, account: null }), null);
  assert.match(carryChoices(plan("claude"), { device: mini, agent: null, mode: null, account: null }).none, /conversation or a handoff brief/);
});

test("the target keeps the account folder of the same name when the target device has it", async (t) => {
  const { defaultTargetAccount } = await loadHandoff(t);
  const source = plan("claude", { conversation: { id: UUID, title: "", lastAt: 0, account: "/Users/dev/.claude-work" } });
  const there = [account("claude", "/home/dev/.claude"), account("claude", "/home/dev/.claude-work", "work@example.com"), account("codex", "/home/dev/.codex-work")];
  assert.equal(defaultTargetAccount(source, "claude", there)?.dir, "/home/dev/.claude-work");
  assert.equal(defaultTargetAccount(source, "claude", there.slice(0, 1)), null, "the default account when it lacks one");
  assert.equal(defaultTargetAccount(source, "codex", there), null, "another agent starts on its default account");
  assert.equal(defaultTargetAccount(plan("claude"), "claude", there), null, "a session on the default account stays there");
});
