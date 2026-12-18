import assert from "node:assert/strict";
import test from "node:test";
import { contextUsage, contextWindow } from "../lib/agent-usage/context-windows.js";
import {
  OUTPUT_IDLE_MS, SessionAgentsRequestError, agentState, compactRefusal, compactRequest, compactSessionAgent, parsePaneFacts,
  sessionAgentCosts, sessionAgentsScope, sessionTotals,
} from "../lib/session-agent-costs.js";

const NOW = Date.parse("2026-12-18T12:00:00Z");
const seconds = (ms) => String(Math.floor(ms / 1000));

// One session with a Claude Code pane, a Codex pane beside it in window 0,
// an Aider pane in window 1 and a plain shell.
function fixture({ claudeStatus = "idle", codexActivity = NOW - 60_000, second = "codex" } = {}) {
  const panes = [
    { session: "work", window: 0, pid: 101, cwd: "/Users/dev/app", created: NOW / 1000 - 3600, paneActive: true },
    { session: "work", window: 0, pid: 102, cwd: "/Users/dev/app", created: NOW / 1000 - 3600, paneActive: true },
    { session: "work", window: 1, pid: 103, cwd: "/Users/dev/other", created: NOW / 1000 - 3600, paneActive: true },
    { session: "work", window: 1, pid: 104, cwd: "/Users/dev/other", created: NOW / 1000 - 3600, paneActive: true },
  ];
  const rows = [
    { session: "work", window: 0, command: "claude", launch: { mode: null, account: null, conversation: "0b9c4a51-7d0e-4a8e-9d6b-1f2e3a4b5c6d", status: claudeStatus } },
    { session: "work", window: 0, command: second },
    { session: "work", window: 1, command: "aider" },
    { session: "work", window: 1, command: "zsh" },
  ];
  const facts = [
    `101\t%1\t${seconds(NOW - 1000)}\t1\t1\t0`,
    `102\t%2\t${seconds(codexActivity)}\t1\t0\t0`,
    `103\t%3\t${seconds(NOW - 60_000)}\t1\t1\t0`,
    `104\t%4\t${seconds(NOW - 60_000)}\t1\t0\t0`,
  ].join("\n");
  const calls = [];
  const probe = async (options, cache, scope) => {
    calls.push({ probe: scope });
    return { rows, panes };
  };
  const run = async (file, args) => {
    calls.push({ file, args });
    return args.includes("list-panes") ? facts : "";
  };
  return { probe, run, calls };
}

test("validates the session scope and compact requests before reading anything", () => {
  assert.deepEqual(sessionAgentsScope("work", null), { session: "work" });
  assert.deepEqual(sessionAgentsScope("work", "2"), { session: "work", window: 2 });
  for (const bad of ["", "a:b", "a.b", "a\nb", "x".repeat(300), undefined]) {
    assert.throws(() => sessionAgentsScope(bad, null), SessionAgentsRequestError);
  }
  assert.throws(() => sessionAgentsScope("work", "-1"), SessionAgentsRequestError);
  assert.throws(() => sessionAgentsScope("work", "1e3"), SessionAgentsRequestError);
  assert.deepEqual(compactRequest({ session: "work", pane: "%12" }), { session: "work", pane: "%12" });
  assert.deepEqual(compactRequest({ session: "work", window: 1, pane: "%3" }), { session: "work", window: 1, pane: "%3" });
  for (const body of [null, [], { session: "work" }, { session: "work", pane: "3" }, { session: "work", pane: "%3; kill-server" }, { session: "work", pane: "%3", host: "devbox" }]) {
    assert.throws(() => compactRequest(body), SessionAgentsRequestError);
  }
});

test("reads pane facts and tells a working agent from an idle one", () => {
  const facts = parsePaneFacts(`10\t%1\t1700000000\t1\t1\t0\n11\t%2\t1700000000\t0\t0\t1\nbad line\n12\tx\t1\t1\t1\t0`);
  assert.deepEqual([...facts.keys()], [10, 11]);
  assert.deepEqual(facts.get(10), { id: "%1", activityAt: 1_700_000_000_000, active: true, inMode: false });
  // Without activity monitoring the timestamp says nothing.
  assert.deepEqual(facts.get(11), { id: "%2", activityAt: null, active: false, inMode: true });
  const at = (ms) => ({ activityAt: ms });
  assert.equal(agentState({ launch: { status: "busy" } }, at(NOW - 60_000), NOW), "busy");
  assert.equal(agentState({ launch: { status: "idle" } }, at(NOW), NOW), "idle");
  assert.equal(agentState({}, at(NOW - OUTPUT_IDLE_MS + 1000), NOW), "busy");
  assert.equal(agentState({}, at(NOW - OUTPUT_IDLE_MS - 1000), NOW), "idle");
  assert.equal(agentState({}, { activityAt: null }, NOW), "unknown");
});

test("lists every agent pane of the session with its own usage and the session totals", async () => {
  const { probe, run, calls } = fixture();
  const looked = [];
  const find = async (query) => {
    looked.push(query);
    return { found: true, provider: query.provider, startedAt: 1, lastAt: 2, tokens: { input: 10, output: 5, cacheRead: 100, cacheWrite: 20 }, cost: 1.5, pricedCost: 1.5, context: null };
  };
  const result = await sessionAgentCosts({ session: "work" }, { now: NOW, probe, run, find, fresh: true });
  assert.deepEqual(calls[0], { probe: { session: "work" } });
  assert.deepEqual(calls[1].args.slice(-6, -2), ["list-panes", "-s", "-t", "=work"]);
  assert.deepEqual(result.agents.map((entry) => [entry.pane, entry.window, entry.agent, entry.active, entry.state]), [
    ["%1", 0, "claude", true, "idle"],
    ["%2", 0, "codex", false, "idle"],
    ["%3", 1, "aider", true, "idle"],
  ]);
  // Folder, start time and conversation go to the lookup, never to the client.
  assert.deepEqual(looked.map(({ provider, cwd, since, conversation }) => [provider, cwd, since, conversation]), [
    ["claude", "/Users/dev/app", NOW - 3_600_000, "0b9c4a51-7d0e-4a8e-9d6b-1f2e3a4b5c6d"],
    ["codex", "/Users/dev/app", NOW - 3_600_000, undefined],
  ]);
  assert.ok(result.agents.every((entry) => !("cwd" in entry) && !("conversation" in entry)));
  assert.deepEqual(result.agents[2].usage, { tracked: false });
  assert.equal(result.agents[1].shared, undefined);
  assert.deepEqual(result.totals, { agents: 3, priced: 2, tokens: { input: 20, output: 10, cacheRead: 200, cacheWrite: 40 }, cost: 3, pricedCost: 3 });
});

test("two panes of one agent that resolve to the same conversation count once", async () => {
  const { probe, run } = fixture({ second: "claude" });
  const find = async ({ provider }) => ({ found: true, provider, startedAt: 1, lastAt: 2, tokens: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 }, cost: 1, pricedCost: 1 });
  const result = await sessionAgentCosts({ session: "work" }, { now: NOW, probe, run, find, fresh: true });
  assert.deepEqual(result.agents.map((entry) => entry.shared ?? false), [false, true, false]);
  assert.deepEqual(result.totals, { agents: 3, priced: 2, tokens: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 }, cost: 1, pricedCost: 1 });
});

test("totals stay a lower bound when any conversation is only partly priced", () => {
  const usage = (cost, pricedCost, startedAt) => ({ usage: { found: true, startedAt, lastAt: startedAt, tokens: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }, cost, pricedCost } });
  assert.deepEqual(sessionTotals([usage(2, 2, 1), usage(null, 0.5, 2)]), { agents: 2, priced: 2, tokens: { input: 2, output: 2, cacheRead: 0, cacheWrite: 0 }, cost: null, pricedCost: 2.5 });
  assert.deepEqual(sessionTotals([{ usage: { tracked: false } }]), { agents: 1, priced: 0, tokens: null, cost: 0, pricedCost: 0 });
});

test("compact types only the catalog command into an idle agent's active pane", async () => {
  const { probe, run, calls } = fixture();
  const sent = await compactSessionAgent({ session: "work", pane: "%1" }, { now: NOW, probe, run });
  assert.deepEqual(sent, { sent: true, agent: "claude", command: "/compact" });
  const keys = calls.find((call) => call.args?.includes("send-keys"));
  assert.equal(keys.file, "tmux");
  assert.deepEqual(keys.args.slice(keys.args.indexOf("send-keys")), ["send-keys", "-t", "%1", "-l", "/compact", ";", "send-keys", "-t", "%1", "Enter"]);
});

test("compact refuses a busy, hidden, scrolled or commandless agent and types nothing", async () => {
  const typed = (calls) => calls.some((call) => call.args?.includes("send-keys"));
  const busy = fixture({ claudeStatus: "busy" });
  assert.deepEqual(await compactSessionAgent({ session: "work", pane: "%1" }, { now: NOW, probe: busy.probe, run: busy.run }), { sent: false, error: "Claude Code is working. Compact once it is idle." });
  assert.equal(typed(busy.calls), false);
  const inactive = fixture();
  assert.match((await compactSessionAgent({ session: "work", pane: "%2" }, { now: NOW, probe: inactive.probe, run: inactive.run })).error, /active pane/);
  const none = fixture();
  assert.deepEqual(await compactSessionAgent({ session: "work", pane: "%3" }, { now: NOW, probe: none.probe, run: none.run }), { sent: false, error: "Aider has no compact command." });
  const gone = fixture();
  assert.match((await compactSessionAgent({ session: "work", pane: "%9" }, { now: NOW, probe: gone.probe, run: gone.run })).error, /no longer running/);
  for (const calls of [inactive.calls, none.calls, gone.calls]) assert.equal(typed(calls), false);
  assert.match(compactRefusal({ agent: "codex", active: true, inMode: true, state: "idle" }), /copy mode/);
  assert.match(compactRefusal({ agent: "gemini", active: true, inMode: false, state: "unknown" }), /Not sure/);
  assert.equal(compactRefusal({ agent: "gemini", active: true, inMode: false, state: "idle" }), null);
});

test("context windows come only from the agent's record or the documented model windows", () => {
  const at = NOW;
  // Codex records its window with every token count.
  assert.deepEqual(contextUsage("codex", "gpt-5.5", { tokens: 120_000, window: 272_000, at }), { tokens: 120_000, window: 272_000, windowBasis: "agent-recorded", at });
  assert.deepEqual(contextWindow("codex", "gpt-5.5", { tokens: 1, window: null }), { window: null, windowBasis: null });
  // A 1M Claude model compacts at Claude Code's default 400K window, unless
  // the context already passed it.
  assert.deepEqual(contextWindow("claude", "claude-opus-4-7", { tokens: 150_000 }), { window: 400_000, windowBasis: "auto-compact" });
  assert.deepEqual(contextWindow("claude", "claude-opus-4-7", { tokens: 500_000 }), { window: 1_000_000, windowBasis: "documented" });
  assert.deepEqual(contextWindow("claude", "claude-haiku-4-5-20251001", { tokens: 50_000 }), { window: 200_000, windowBasis: "documented" });
  // Sonnet 4.6 runs at 200K unless it is the [1m] variant, which only a
  // context past 200K proves.
  assert.deepEqual(contextWindow("claude", "claude-sonnet-4-6", { tokens: 150_000 }), { window: 200_000, windowBasis: "documented" });
  assert.deepEqual(contextWindow("claude", "claude-sonnet-4-6", { tokens: 250_000 }), { window: 1_000_000, windowBasis: "long-context" });
  // Unknown models and agents without a source show tokens only.
  assert.deepEqual(contextWindow("claude", "claude-unknown-9", { tokens: 10 }), { window: null, windowBasis: null });
  assert.deepEqual(contextWindow("gemini", "gemini-2.5-pro", { tokens: 10 }), { window: null, windowBasis: null });
  assert.equal(contextUsage("claude", "claude-opus-4-7", null), null);
  assert.equal(contextUsage("claude", "claude-opus-4-7", { tokens: 0, at }), null);
});
