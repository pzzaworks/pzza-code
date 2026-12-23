import assert from "node:assert/strict";
import test from "node:test";
import { contextUsage, contextWindow } from "../lib/agent-usage/context-windows.js";
import {
  OUTPUT_IDLE_MS, SessionAgentsRequestError, agentState, compactRefusal, compactRequest, compactSessionAgent, parsePaneFacts,
  agentAccount, checkedSessionAgentsCost, claudeInput, createRemoteSessionAgents, createSessionAgentCostsRouter, sessionAgentCosts, sessionAgentsScope, sessionTotals,
} from "../lib/session-agent-costs.js";

const NOW = Date.parse("2026-12-18T12:00:00Z");
const seconds = (ms) => String(Math.floor(ms / 1000));

// One session with a Claude Code pane, a Codex pane beside it in window 0,
// an Aider pane in window 1 and a plain shell.
// Claude Code's input box as `tmux capture-pane -p -e` prints it: a rule, the
// prompt with its dim placeholder (or typed text), a rule, then its hints.
const RULE = "─".repeat(40);
const claudeScreen = (prompt = "\x1b[2mTry \"fix lint errors\"\x1b[0m") => ["⏺ Done.", "", RULE, `\x1b[39m❯ ${prompt}`, RULE, "  ⏵⏵ auto mode on (shift+tab to cycle)", "", ""].join("\n");

function fixture({ claudeStatus = "idle", codexActivity = NOW - 60_000, second = "codex", screen = claudeScreen() } = {}) {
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
    return args.includes("list-panes") ? facts : args.includes("capture-pane") ? screen : "";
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
  const result = await sessionAgentCosts({ session: "work" }, { now: NOW, probe, run, find, fresh: true, accounts: () => [] });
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
  const result = await sessionAgentCosts({ session: "work" }, { now: NOW, probe, run, find, fresh: true, accounts: () => [] });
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
  for (const model of ["claude-opus-5-6", "claude-opus-5-6[1m]", "claude-sonnet-5-6", "claude-fable-5-2", "claude-mythos-5-2"]) {
    assert.deepEqual(contextWindow("claude", model, { tokens: 150_000 }), { window: 400_000, windowBasis: "auto-compact" });
  }
  // A later release that is not listed yet is assumed to match, and says so.
  for (const model of ["claude-opus-6-20270101", "claude-sonnet-5-9", "claude-newfamily-7-1"]) {
    assert.deepEqual(contextWindow("claude", model, { tokens: 150_000 }), { window: 400_000, windowBasis: "assumed" });
    assert.deepEqual(contextWindow("claude", model, { tokens: 500_000 }), { window: 1_000_000, windowBasis: "assumed" });
  }
  // Sonnet 4.6 runs at 200K unless it is the [1m] variant, which only a
  // context past 200K proves.
  assert.deepEqual(contextWindow("claude", "claude-sonnet-4-6", { tokens: 150_000 }), { window: 200_000, windowBasis: "documented" });
  assert.deepEqual(contextWindow("claude", "claude-sonnet-4-6", { tokens: 250_000 }), { window: 1_000_000, windowBasis: "long-context" });
  // Unknown models and agents without a source show tokens only.
  for (const model of ["claude-unknown", "claude-opus-4-1", "claude-opus-4-20250514", "claude-3-5-sonnet-20241022"]) {
    assert.deepEqual(contextWindow("claude", model, { tokens: 10 }), { window: null, windowBasis: null });
  }
  assert.deepEqual(contextWindow("gemini", "gemini-2.5-pro", { tokens: 10 }), { window: null, windowBasis: null });
  assert.equal(contextUsage("claude", "claude-opus-4-7", null), null);
  assert.equal(contextUsage("claude", "claude-opus-4-7", { tokens: 0, at }), null);
});

// A route call against createSessionAgentCostsRouter: the request, its JSON body, and what it answered.
async function route(router, { method = "GET", path, body }) {
  const url = new URL(path, "http://127.0.0.1");
  const req = (async function* request() { if (body !== undefined) yield Buffer.from(JSON.stringify(body)); })();
  req.method = method;
  let answer = null;
  const handled = await router(req, {}, url, (_res, status, value) => { answer = { status, value }; });
  return { handled, ...answer };
}

const REMOTE_ANSWER = { session: "work", at: NOW, agents: [{ pane: "%3", window: 0, agent: "claude", active: true, state: "idle", inMode: false, usage: { found: true } }], totals: { agents: 1 } };

test("a session on another device is read and compacted there, never here", async () => {
  const calls = [];
  const remote = {
    async costs(host, scope, fresh) { calls.push(["costs", host, scope, fresh]); return REMOTE_ANSWER; },
    async compact(host, request) { calls.push(["compact", host, request]); return { sent: true, agent: "claude", command: "/compact" }; },
  };
  const local = async () => { throw new Error("read locally"); };
  const router = createSessionAgentCostsRouter({ costs: local, compact: local, remote, client: false });
  const read = await route(router, { path: "/session/agents/cost?host=devbox&session=work&window=1&fresh=1" });
  assert.deepEqual([read.status, read.value], [200, REMOTE_ANSWER]);
  const sent = await route(router, { method: "POST", path: "/session/agents/compact", body: { host: "devbox", session: "work", window: 1, pane: "%3" } });
  assert.equal(sent.status, 200);
  assert.deepEqual(calls, [["costs", "devbox", { session: "work", window: 1 }, true], ["compact", "devbox", { session: "work", window: 1, pane: "%3" }]]);
  for (const bad of [
    { path: "/session/agents/cost?host=-oProxyCommand%3Dx&session=work" },
    { method: "POST", path: "/session/agents/compact", body: { host: "-oProxyCommand=x", session: "work", pane: "%3" } },
    { method: "POST", path: "/session/agents/compact", body: { host: 7, session: "work", pane: "%3" } },
    { method: "POST", path: "/session/agents/compact", body: { host: "devbox", session: "work", pane: "%3; kill-server" } },
  ]) assert.equal((await route(router, bad)).status, 400, JSON.stringify(bad));
  assert.equal(calls.length, 2);
  assert.equal((await route(router, { method: "POST", path: "/session/agents/cost?session=work" })).status, 405);
  assert.equal((await route(router, { path: "/session/other" })).handled, false);
});

test("a device's failures become an update hint, its own refusal or an unreachable device", async () => {
  const failing = (error) => createSessionAgentCostsRouter({ client: false, remote: { costs: async () => { throw error; }, compact: async () => { throw error; } } });
  const outdated = await route(failing(Object.assign(new Error("x"), { status: 404 })), { path: "/session/agents/cost?host=devbox&session=work" });
  assert.equal(outdated.status, 404);
  assert.match(outdated.value.error, /Update the agent on this device/);
  const refused = await route(failing(Object.assign(new Error("x"), { status: 409, detail: "Claude Code is working. Compact once it is idle." })),
    { method: "POST", path: "/session/agents/compact", body: { host: "devbox", session: "work", pane: "%3" } });
  assert.deepEqual([refused.status, refused.value], [409, { sent: false, error: "Claude Code is working. Compact once it is idle." }]);
  const down = await route(failing(new Error("Device agent is unavailable.")), { path: "/session/agents/cost?host=devbox&session=work" });
  assert.deepEqual([down.status, down.value.error], [503, "Device agent is unavailable."]);
  const client = createSessionAgentCostsRouter({ client: true, remote: { costs: async () => REMOTE_ANSWER } });
  assert.equal((await route(client, { path: "/session/agents/cost?host=devbox&session=work" })).status, 400);
});

test("reads of one device's session share a round trip, are checked, and a compact makes the next read fresh", async () => {
  let clock = NOW;
  const requests = [];
  let release;
  const request = (host, endpoint, options) => {
    requests.push([host, endpoint, options]);
    if (endpoint === "/session/agents/compact") return Promise.resolve({ sent: true, agent: "claude", command: "/compact" });
    return new Promise((resolve) => { release = () => resolve(REMOTE_ANSWER); });
  };
  const remote = createRemoteSessionAgents({ request, now: () => clock });
  const first = remote.costs("devbox", { session: "work" });
  const second = remote.costs("devbox", { session: "work" });
  release();
  assert.deepEqual(await first, REMOTE_ANSWER);
  assert.equal(await second, await first);
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0], ["devbox", "/session/agents/cost?session=work", undefined]);
  assert.equal(await remote.costs("devbox", { session: "work" }), REMOTE_ANSWER);
  assert.equal(requests.length, 1);
  assert.deepEqual(await remote.compact("devbox", { session: "work", window: 0, pane: "%3" }), { sent: true, agent: "claude", command: "/compact" });
  assert.deepEqual(requests[1], ["devbox", "/session/agents/compact", { method: "POST", body: { session: "work", window: 0, pane: "%3" } }]);
  const after = remote.costs("devbox", { session: "work" });
  release();
  await after;
  assert.equal(requests.length, 3);
  clock += 1;
  const fresh = remote.costs("devbox", { session: "work", window: 2 }, true);
  release();
  await fresh;
  assert.equal(requests.at(-1)[1], "/session/agents/cost?session=work&window=2&fresh=1");
});

test("a device's answer must name the session and carry well-formed agents", () => {
  assert.equal(checkedSessionAgentsCost(REMOTE_ANSWER, { session: "work" }), REMOTE_ANSWER);
  for (const value of [null, [], { ...REMOTE_ANSWER, session: "other" }, { ...REMOTE_ANSWER, agents: "x" }, { ...REMOTE_ANSWER, totals: null },
    { ...REMOTE_ANSWER, agents: [{ pane: "3", agent: "claude" }] }, { ...REMOTE_ANSWER, agents: [{ pane: "%3", agent: "<script>" }] },
    { ...REMOTE_ANSWER, agents: Array.from({ length: 33 }, () => REMOTE_ANSWER.agents[0]) }]) {
    assert.throws(() => checkedSessionAgentsCost(value, { session: "work" }), /invalid answer/, JSON.stringify(value)?.slice(0, 80));
  }
});

test("Claude Code's input box is read from the screen: its dim placeholder is empty, typed text and questions are not", () => {
  assert.deepEqual(claudeInput(claudeScreen()), { found: true, text: "" });
  assert.deepEqual(claudeInput(claudeScreen("sda")), { found: true, text: "sda" });
  // Text typed over two lines, the second drawn under the first.
  assert.deepEqual(claudeInput(claudeScreen("first line\n  second line")), { found: true, text: "first line\n  second line" });
  // A question with numbered answers is not the input box.
  assert.equal(claudeInput(["Do you want to proceed?", "❯ 1. Yes", "  2. No", ""].join("\n")).found, false);
  assert.equal(claudeInput("").found, false);
});

test("compact never adds its command to text the user typed in Claude Code's input", async () => {
  const typed = fixture({ screen: claudeScreen("sda") });
  const result = await compactSessionAgent({ session: "work", pane: "%1" }, { now: NOW, probe: typed.probe, run: typed.run });
  assert.deepEqual(result, { sent: false, error: "There is text in Claude Code's input. Send or clear it first." });
  assert.ok(!typed.calls.some((call) => call.args?.includes("send-keys")));
  const asking = fixture({ screen: ["Do you want to proceed?", "❯ 1. Yes", "  2. No"].join("\n") });
  assert.match((await compactSessionAgent({ session: "work", pane: "%1" }, { now: NOW, probe: asking.probe, run: asking.run })).error, /not at its input box/);
  assert.ok(!asking.calls.some((call) => call.args?.includes("send-keys")));
});

test("a compact asked for while the agent works waits on the device, shows as queued, and can be cancelled", async () => {
  const busy = fixture({ claudeStatus: "busy" });
  const queued = await compactSessionAgent({ session: "work", pane: "%1", queue: true }, { now: NOW, probe: busy.probe, run: busy.run, tick: 60_000 });
  assert.deepEqual(queued, { sent: false, queued: true });
  assert.ok(!busy.calls.some((call) => call.args?.includes("send-keys")));
  const read = await sessionAgentCosts({ session: "work" }, { now: NOW, probe: busy.probe, run: busy.run, find: async ({ provider }) => ({ found: false, provider }), fresh: true, accounts: () => [] });
  assert.equal(read.agents.find((entry) => entry.pane === "%1").compactQueued, true);
  // The answer says what this device can do, so the app can offer an older one an update.
  assert.equal(read.protocol, 3);
  assert.equal(read.agents.find((entry) => entry.pane === "%2").compactQueued, undefined);
  // Only "it is working" waits: a pane that is not the active one is refused at once.
  const inactive = fixture({ claudeStatus: "busy" });
  assert.match((await compactSessionAgent({ session: "work", pane: "%2", queue: true }, { now: NOW, probe: inactive.probe, run: inactive.run, tick: 60_000 })).error, /active pane/);
  assert.deepEqual(await compactSessionAgent({ session: "work", pane: "%1", cancel: true }, { now: NOW }), { sent: false, cancelled: true });
  const after = await sessionAgentCosts({ session: "work" }, { now: NOW, probe: busy.probe, run: busy.run, find: async ({ provider }) => ({ found: false, provider }), fresh: true, accounts: () => [] });
  assert.equal(after.agents.find((entry) => entry.pane === "%1").compactQueued, undefined);
  assert.deepEqual(compactRequest({ session: "work", pane: "%1", queue: true }), { session: "work", pane: "%1", queue: true });
  for (const body of [{ session: "work", pane: "%1", queue: "yes" }, { session: "work", pane: "%1", queue: true, cancel: true }]) {
    assert.throws(() => compactRequest(body), SessionAgentsRequestError);
  }
});

test("a queued compact is sent once the agent is idle with an empty input", async () => {
  let status = "busy";
  const base = fixture();
  const sends = [];
  const probe = async () => {
    const value = await base.probe({}, null, { session: "work" });
    return { ...value, rows: value.rows.map((row, index) => (index === 0 ? { ...row, launch: { ...row.launch, status } } : row)) };
  };
  const run = async (file, args) => {
    if (args.includes("send-keys")) sends.push(args);
    return base.run(file, args);
  };
  assert.deepEqual(await compactSessionAgent({ session: "work", pane: "%1", queue: true }, { now: NOW, probe, run, tick: 20 }), { sent: false, queued: true });
  await new Promise((resolve) => setTimeout(resolve, 70));
  assert.equal(sends.length, 0);
  status = "idle";
  for (let wait = 0; wait < 50 && !sends.length; wait++) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(sends.length, 1);
  assert.deepEqual(sends[0].slice(sends[0].indexOf("send-keys")), ["send-keys", "-t", "%1", "-l", "/compact", ";", "send-keys", "-t", "%1", "Enter"]);
});

test("each agent names the account its config folder belongs to, and none when its launch is unknown", async () => {
  const accounts = [
    { provider: "claude", dir: "/home/dev/.claude", label: "Claude", email: "dev@example.com" },
    { provider: "claude", dir: "/home/dev/.claude-work", label: "claude-work", email: "work@example.com" },
    { provider: "codex", dir: "/home/dev/.codex", label: "Codex" },
  ];
  assert.deepEqual(agentAccount("claude", null, accounts, "/home/dev"), { label: "Claude", email: "dev@example.com" });
  assert.deepEqual(agentAccount("claude", "/home/dev/.claude-work", accounts, "/home/dev"), { label: "claude-work", email: "work@example.com" });
  assert.deepEqual(agentAccount("codex", null, accounts, "/home/dev"), { label: "Codex" });
  assert.equal(agentAccount("claude", "/home/dev/.claude-gone", accounts, "/home/dev"), null);
  assert.equal(agentAccount("aider", null, accounts, "/home/dev"), null);

  const { probe, run } = fixture();
  const find = async ({ provider }) => ({ found: false, provider });
  const home = `${process.env.HOME}`;
  const read = await sessionAgentCosts({ session: "work" }, { now: NOW, probe, run, find, fresh: true,
    accounts: () => [{ provider: "claude", dir: `${home}/.claude`, label: "Claude", email: "dev@example.com" }] });
  // The Claude Code pane's launch is known (its default folder); the Codex pane's is not.
  assert.deepEqual(read.agents.find((entry) => entry.pane === "%1").account, { label: "Claude", email: "dev@example.com" });
  assert.equal(read.agents.find((entry) => entry.pane === "%2").account, undefined);
  assert.ok(read.agents.every((entry) => !("accountFolder" in entry)));
});

// The fixture with its Claude Code pane under another id, so a test's
// compacts start from a pane no other test has compacted.
function claudePaneAs(pane, options) {
  const fx = fixture(options);
  const run = async (file, args) => {
    const output = await fx.run(file, args.map((arg) => (arg === pane ? "%1" : arg)));
    return args.includes("list-panes") ? output.replace("\t%1\t", `\t${pane}\t`) : output;
  };
  return { ...fx, run };
}

test("an auto compact names its reading and is skipped once the pane was compacted since", async () => {
  assert.deepEqual(compactRequest({ session: "work", pane: "%1", queue: true, after: 1_700_000_000_000 }), { session: "work", pane: "%1", queue: true, after: 1_700_000_000_000 });
  for (const after of ["1", -1, 0, 1.5, Number.MAX_VALUE]) {
    assert.throws(() => compactRequest({ session: "work", pane: "%1", after }), SessionAgentsRequestError);
  }
  assert.throws(() => compactRequest({ session: "work", pane: "%1", cancel: true, after: 5 }), SessionAgentsRequestError);

  const reading = Date.now() - 5000;
  const first = claudePaneAs("%41");
  assert.deepEqual(await compactSessionAgent({ session: "work", pane: "%41", after: reading }, { now: NOW, probe: first.probe, run: first.run }), { sent: true, agent: "claude", command: "/compact" });
  // A second tile, or the app on another Mac, asks again for the same reading:
  // nothing is read or typed, and nothing is queued.
  const again = claudePaneAs("%41", { claudeStatus: "busy" });
  assert.deepEqual(await compactSessionAgent({ session: "work", pane: "%41", queue: true, after: reading }, { now: NOW, probe: again.probe, run: again.run, tick: 60_000 }), { sent: false, alreadyCompacted: true });
  assert.equal(again.calls.length, 0);
  const read = await sessionAgentCosts({ session: "work" }, { now: NOW, probe: again.probe, run: again.run, find: async ({ provider }) => ({ found: false, provider }), fresh: true, accounts: () => [] });
  assert.equal(read.agents.find((entry) => entry.pane === "%41").compactQueued, undefined);
  // A reading made after that compact compacts again.
  const later = claudePaneAs("%41");
  assert.equal((await compactSessionAgent({ session: "work", pane: "%41", after: Date.now() + 1000 }, { now: NOW, probe: later.probe, run: later.run })).sent, true);
  // A manual compact (no reading) is never skipped.
  const manual = claudePaneAs("%41");
  assert.equal((await compactSessionAgent({ session: "work", pane: "%41" }, { now: NOW, probe: manual.probe, run: manual.run })).sent, true);
});

test("an already compacted answer passes through the route and another device's agent", async () => {
  const router = createSessionAgentCostsRouter({ client: false, compact: async () => ({ sent: false, alreadyCompacted: true }) });
  const local = await route(router, { method: "POST", path: "/session/agents/compact", body: { session: "work", pane: "%3", after: 5 } });
  assert.deepEqual([local.status, local.value], [200, { sent: false, alreadyCompacted: true }]);
  const requests = [];
  const remote = createRemoteSessionAgents({ request: async (host, endpoint, options) => { requests.push(options); return { sent: false, alreadyCompacted: true }; } });
  assert.deepEqual(await remote.compact("devbox", { session: "work", pane: "%3", queue: true, after: 5 }), { sent: false, alreadyCompacted: true });
  // The reading's time is part of the one body sent on.
  assert.deepEqual(requests[0].body, { session: "work", pane: "%3", queue: true, after: 5 });
});
