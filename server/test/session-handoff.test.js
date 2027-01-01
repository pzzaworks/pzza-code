import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { handoffPrompt, handoffSession, renderBrief, renderTurns, validateHandoffRequest } from "../lib/session-handoff.js";
import { claudeProjectSlug } from "../lib/session-carry.js";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { SessionMoveError, pipeScripts, senderFailed } from "../lib/session-scripts.js";
import {
  ID, UUID, assertConversationAt, checkoutState, exists, makeLocalRepo, pzzaRefs, rejectsMove, setup, writeConversation,
} from "./fixtures/devices.js";

const CODEX_ID = "0199a3b2-1c4d-7e8f-9a0b-1c2d3e4f5a6b";
const handoffs = (home) => path.join(home, ".local", "state", "pzzacode", "handoffs");

// A conversation as a device's own agent would read it back.
const readBack = {
  turns: [
    { role: "user", text: "Add rate limiting to the API", tools: [] },
    { role: "agent", text: "Added a token bucket in middleware.", tools: ["Edited src/limit.ts", "Ran: npm test"] },
  ],
  plan: [{ step: "Add middleware", status: "completed" }, { step: "Document it", status: "pending" }],
  summary: null,
  request: "Add rate limiting to the API",
  gap: false,
};

// ------------------------------------------------------------------ request

test("validateHandoffRequest checks devices, agents, accounts and what travels", () => {
  const base = { from: "alpha", to: "alpha", folder: "/home/dev/app/", session: "api", carry: "conversation" };
  const claude = (account) => ({ agent: "claude", conversation: UUID.toUpperCase(), ...(account ? { account } : {}) });
  assert.deepEqual(validateHandoffRequest({ ...base, source: claude(), target: { agent: "claude", account: "/home/dev/.claude-work" } }), {
    from: "alpha", to: "alpha", folder: "/home/dev/app", session: "api", carry: "conversation",
    source: { agent: "claude", conversation: UUID, account: null },
    target: { agent: "claude", account: "/home/dev/.claude-work" },
  });
  // Every agent can be handed to with a brief, from any agent or a shell.
  for (const agent of ["gemini", "opencode", "aider", "amp", "crush", "warp"]) {
    assert.equal(validateHandoffRequest({ ...base, carry: "brief", source: { agent: "claude", conversation: UUID }, target: { agent } }).target.agent, agent);
  }
  assert.equal(validateHandoffRequest({ ...base, carry: "brief", source: { agent: null }, target: { agent: "codex" } }).source.agent, null);
  assert.equal(validateHandoffRequest({ ...base, carry: "brief", source: { agent: "opencode", conversation: "ses_0123456789abAbCdEfGhIjKlMn" }, target: { agent: "claude" } }).source.conversation, "ses_0123456789abAbCdEfGhIjKlMn");
  assert.equal(validateHandoffRequest({ ...base, to: "beta", carry: "none", source: { agent: null }, target: { agent: null } }).carry, "none");

  const bad = [
    [{ ...base, source: claude(), target: { agent: "claude" } }, /already there/],
    [{ ...base, source: claude(), target: { agent: "codex" } }, /same agent/],
    [{ ...base, source: { agent: "gemini", conversation: UUID }, target: { agent: "gemini" } }, /cannot be carried/],
    [{ ...base, source: { agent: "claude" }, target: { agent: "claude", account: "/home/dev/.claude-work" } }, /Choose the conversation/],
    [{ ...base, carry: "brief", source: claude(), target: { agent: null } }, /picks up the handoff/],
    [{ ...base, carry: "none", source: { agent: null }, target: { agent: null } }, /another device/],
    [{ ...base, to: "beta", carry: "none", source: claude(), target: { agent: "claude" } }, /conversation or a handoff brief/],
    [{ ...base, carry: "teleport", source: claude(), target: { agent: "claude" } }, /what to carry/],
    [{ ...base, source: { agent: "amp", conversation: "x1" }, target: { agent: "amp" } }, /cannot be read back/],
    [{ ...base, source: { agent: "claude", conversation: "-rf" }, target: { agent: "claude" } }, /Invalid conversation id/],
    [{ ...base, source: { agent: "codex", conversation: "ses_x" }, target: { agent: "codex" } }, /Invalid conversation id/],
    [{ ...base, source: claude("/home/dev/.codex-work"), target: { agent: "claude" } }, /Invalid source account/],
    [{ ...base, source: { agent: "claude", account: "/home/dev/.claude-x" }, target: { agent: "claude" } }, /only goes with a conversation/],
    [{ ...base, source: claude(), target: { agent: "gemini", account: "/home/dev/.gemini" } }, /Invalid target account/],
    [{ ...base, source: claude(), target: { agent: "nope" } }, /supported target agent/],
    [{ ...base, session: "a:b", source: claude(), target: { agent: "claude" } }, /Invalid session name/],
    [{ ...base, folder: "relative", source: claude(), target: { agent: "claude" } }, /absolute session folder/],
    [{ ...base, from: "-oProxyCommand=x", source: claude(), target: { agent: "claude" } }, /Invalid source device/],
    [{ ...base, extra: 1, source: claude(), target: { agent: "claude" } }, /Unknown handoff request field extra/],
    [{ ...base, source: { ...claude(), mode: "plan" }, target: { agent: "claude" } }, /Unknown source field mode/],
  ];
  for (const [body, pattern] of bad) {
    assert.throws(() => validateHandoffRequest(body), (error) => error instanceof SessionMoveError && error.status === 400 && pattern.test(error.message), JSON.stringify(body));
  }
});

// ------------------------------------------------------------------ brief

test("the brief keeps the newest turns whole, condenses older ones and counts what it left out", () => {
  const turns = Array.from({ length: 300 }, (_, index) => ({
    role: index % 2 ? "agent" : "user",
    text: `${index % 2 ? "answer" : "question"} ${index} ${"lorem ".repeat(200)}`,
    tools: index % 2 ? ["Edited src/a.ts", "Ran: npm test"] : [],
  }));
  const text = renderTurns(turns, 40_000);
  assert.ok(text.length <= 42_000, `within the budget (${text.length})`);
  assert.match(text, /### Agent\n\nanswer 299/, "the newest turn is whole");
  assert.match(text, /Earlier turns, condensed:/);
  assert.match(text, /changed src\/a\.ts; ran 1 command/);
  assert.match(text, /^_\d+ earlier turns are left out\._/);
});

test("the brief has the request, working tree, plan and conversation, with secrets masked and paths kept", () => {
  // Assembled here, so no key-shaped text sits in the repository.
  const fakeKey = ["sk", "live", "not-a-real-key".repeat(3)].join("-");
  const brief = renderBrief({
    sourceLabel: "Claude Code", conversationId: UUID, folder: "/Users/dev/Projects/Personal/example-app/packages/api",
    git: { top: "/Users/dev/Projects/Personal/example-app", branch: "feature/limits", upstream: "origin/feature/limits", last: "abc1234 Add limiter", ahead: "abc1234 Add limiter\n", status: " M src/limit.ts\n?? src/new.ts", diffstat: " 2 files changed, 40 insertions(+)" },
    conversation: { ...readBack, turns: [...readBack.turns, { role: "user", text: `Use API_KEY=${fakeKey} for staging`, tools: [] }] },
    screen: "", writtenAt: "2026-12-21T10:00:00.000Z",
  });
  assert.match(brief, /^# Session handoff/);
  assert.match(brief, /ran in Claude Code in `\/Users\/dev\/Projects\/Personal\/example-app\/packages\/api`/, "long paths stay readable");
  assert.match(brief, new RegExp(`Previous conversation id: \`${UUID}\``), "ids stay readable");
  assert.match(brief, /## Original request\n\nAdd rate limiting to the API/);
  assert.match(brief, /## Latest request\n\n\[REDACTED\]/, "where the session had got to, with its secrets masked");
  assert.match(brief, /Branch: `feature\/limits` \(tracking `origin\/feature\/limits`\)/);
  assert.match(brief, /Uncommitted changes \(2 files\)/);
  assert.match(brief, /- \[x\] Add middleware\n- \[ \] Document it/);
  assert.match(brief, /- Edited src\/limit\.ts\n- Ran: npm test/);
  assert.ok(!brief.includes(fakeKey) && !brief.includes("not-a-real-key"), "secrets are masked");
  assert.match(brief, /\[REDACTED\]/);

  const screenOnly = renderBrief({ sourceLabel: "Amp", conversationId: null, folder: "/w", git: { top: "", branch: "", upstream: "", last: "", ahead: "", status: "", diffstat: "" }, conversation: null, screen: "$ amp\n> refactor done\n```\n", writtenAt: "now" });
  assert.match(screenOnly, /not a Git repository/);
  assert.match(screenOnly, /## End of the terminal's history[\s\S]*> refactor done/);
  assert.equal(screenOnly.split("```text")[1].match(/```/g).length, 1, "a fence in the screen cannot close the block early");
});

test("the handoff prompt is one line the agent can be started with", () => {
  const prompt = handoffPrompt("Codex", "/home/dev/.local/state/pzzacode/handoffs/0123456789abcdef.md");
  assert.match(prompt, /handed over from Codex/);
  assert.ok(!prompt.includes("\n"));
  assert.throws(() => handoffPrompt("Codex", "/home/dev/a\u0007b.md"), /cannot be passed/);
});

// ------------------------------------------------------------------ same device

test("a Claude Code conversation switches account on the same device and the source keeps its copy", { timeout: 30000 }, async (t) => {
  const { alpha, net } = await setup(t);
  const repo = await makeLocalRepo(alpha, path.join(alpha.home, "app"));
  const work = path.join(alpha.home, ".claude-work");
  await mkdir(work);
  await writeConversation(path.join(alpha.home, ".claude"), claudeProjectSlug(repo), UUID);
  const before = await checkoutState(alpha, repo);

  const result = await handoffSession({
    from: "alpha", to: "alpha", folder: repo, session: "app", carry: "conversation",
    source: { agent: "claude", conversation: UUID }, target: { agent: "claude", account: work },
  }, net.options);

  assert.deepEqual(result, { folder: repo, work: null, conversation: { id: UUID, account: work }, brief: null });
  await assertConversationAt(work, claudeProjectSlug(repo), UUID);
  await assertConversationAt(path.join(alpha.home, ".claude"), claudeProjectSlug(repo), UUID);
  assert.deepEqual(await checkoutState(alpha, repo), before, "the checkout is not touched");
  assert.equal(await pzzaRefs(alpha, repo), "");

  // And back to the default account, which needs no folder of its own.
  const back = await handoffSession({
    from: "alpha", to: "alpha", folder: repo, carry: "conversation",
    source: { agent: "claude", conversation: UUID, account: work }, target: { agent: "claude" },
  }, net.options);
  assert.deepEqual(back.conversation, { id: UUID, account: null });
});

test("a Codex conversation switches account with its rollout and thread name", { timeout: 30000 }, async (t) => {
  const { alpha, net } = await setup(t);
  const repo = await makeLocalRepo(alpha, path.join(alpha.home, "app"));
  const rollout = `sessions/2026/12/21/rollout-2026-12-21T10-00-00-${CODEX_ID}.jsonl`;
  const source = path.join(alpha.home, ".codex");
  await mkdir(path.dirname(path.join(source, rollout)), { recursive: true });
  await writeFile(path.join(source, rollout), `{"type":"session_meta","payload":{"id":"${CODEX_ID}"}}\n`);
  await writeFile(path.join(source, "session_index.jsonl"), `{"id":"other","thread_name":"x"}\n{"id":"${CODEX_ID}","thread_name":"Login fix"}\n`);
  const work = path.join(alpha.home, ".codex-work");
  await mkdir(work);

  const result = await handoffSession({
    from: "alpha", to: "alpha", folder: repo, carry: "conversation",
    source: { agent: "codex", conversation: CODEX_ID }, target: { agent: "codex", account: work },
  }, net.options);

  assert.deepEqual(result.conversation, { id: CODEX_ID, account: work });
  assert.equal(await readFile(path.join(work, rollout), "utf8"), `{"type":"session_meta","payload":{"id":"${CODEX_ID}"}}\n`);
  assert.equal(await readFile(path.join(work, "session_index.jsonl"), "utf8"), `{"id":"${CODEX_ID}","thread_name":"Login fix"}\n`, "only its own thread name comes along");
  assert.deepEqual((await readdir(work)).filter((name) => name.startsWith(".pzza")), [], "no private unpack folder is left");
});

test("a chosen account folder the target lacks is refused and nothing is written", { timeout: 30000 }, async (t) => {
  const { alpha, net } = await setup(t);
  const repo = await makeLocalRepo(alpha, path.join(alpha.home, "app"));
  await writeConversation(path.join(alpha.home, ".claude"), claudeProjectSlug(repo), UUID);
  await rejectsMove(handoffSession({
    from: "alpha", to: "alpha", folder: repo, carry: "conversation",
    source: { agent: "claude", conversation: UUID }, target: { agent: "claude", account: path.join(alpha.home, ".claude-missing") },
  }, net.options), /not on the target device/);
  assert.equal(await exists(path.join(alpha.home, ".claude-missing")), false);
  await rejectsMove(handoffSession({
    from: "alpha", to: "alpha", folder: repo, carry: "conversation",
    source: { agent: "claude", conversation: "11111111-2222-4333-8444-555555555555" }, target: { agent: "claude", account: path.join(alpha.home, ".claude-x") },
  }, net.options), /was not found/);
});

test("any agent picks a session up from a brief on the same device, also when no conversation can be read", { timeout: 30000 }, async (t) => {
  const { alpha, net } = await setup(t);
  const repo = await makeLocalRepo(alpha, path.join(alpha.home, "app"));
  await writeFile(path.join(repo, "a.txt"), "a\nchanged\n");
  const asked = [];
  const conversations = async (host, query) => { asked.push({ host, query }); return query.agent === "claude" ? readBack : null; };

  const result = await handoffSession({
    from: "alpha", to: "alpha", folder: repo, carry: "brief",
    source: { agent: "claude", conversation: UUID, account: path.join(alpha.home, ".claude-work") }, target: { agent: "gemini" },
  }, { ...net.options, conversations });

  assert.equal(result.conversation, null);
  assert.equal(result.brief.path, path.join(handoffs(alpha.home), `${ID}.md`));
  assert.equal(result.brief.transcript, true);
  assert.equal(result.brief.turns, 2);
  assert.match(result.brief.prompt, new RegExp(`from Claude Code\\. Read the handoff file ${result.brief.path.replace(/[.]/g, "\\.")} first`));
  assert.deepEqual(asked, [{ host: "alpha", query: { agent: "claude", id: UUID, cwd: repo, account: path.join(alpha.home, ".claude-work") } }]);
  const brief = await readFile(result.brief.path, "utf8");
  assert.match(brief, /## Original request\n\nAdd rate limiting to the API/);
  assert.match(brief, /Branch: `main` \(not pushed\)/);
  assert.match(brief, /M a\.txt/);
  assert.equal((await stat(result.brief.path)).mode & 0o077, 0, "the brief is private to its user");

  // An agent whose store cannot be read hands off with the working tree alone.
  const amp = await handoffSession({
    from: "alpha", to: "alpha", folder: repo, carry: "brief", source: { agent: "amp" }, target: { agent: "codex" },
  }, { ...net.options, conversations, id: "fedcba9876543210" });
  assert.equal(amp.brief.transcript, false);
  assert.match(await readFile(amp.brief.path, "utf8"), /ran in Amp/);
  assert.equal(asked.length, 1, "nothing is asked for an agent without a readable store");
});

test("only the newest handoff files are kept", { timeout: 60000 }, async (t) => {
  const { alpha, net } = await setup(t);
  const repo = await makeLocalRepo(alpha, path.join(alpha.home, "app"));
  const dir = handoffs(alpha.home);
  await mkdir(dir, { recursive: true });
  for (let index = 0; index < 35; index += 1) await writeFile(path.join(dir, `${index.toString(16).padStart(16, "0")}.md`), "old\n");
  await writeFile(path.join(dir, "notes.txt"), "not a handoff\n");
  await handoffSession({ from: "alpha", to: "alpha", folder: repo, carry: "brief", source: { agent: null }, target: { agent: "claude" } }, { ...net.options, id: "ffffffffffffffff" });
  const left = await readdir(dir);
  assert.equal(left.filter((name) => name.endsWith(".md")).length, 30);
  assert.ok(left.includes("ffffffffffffffff.md"), "the new one stays");
  assert.ok(left.includes("notes.txt"), "other files are left alone");
});

// ------------------------------------------------------------------ another device

test("a Claude Code session moves device and account at once, and its work comes along", { timeout: 45000 }, async (t) => {
  const { alpha, beta, net } = await setup(t);
  const repo = await makeLocalRepo(alpha, path.join(alpha.home, "app"));
  await writeFile(path.join(repo, "a.txt"), "a\nwork in progress\n");
  await writeConversation(path.join(alpha.home, ".claude"), claudeProjectSlug(repo), UUID);
  const work = path.join(beta.home, ".claude-work");
  await mkdir(work);

  const result = await handoffSession({
    from: "alpha", to: "beta", folder: repo, carry: "conversation",
    source: { agent: "claude", conversation: UUID }, target: { agent: "claude", account: work },
  }, net.options);

  const dest = path.join(beta.home, "app");
  assert.equal(result.folder, dest);
  assert.equal(result.work.folder, dest);
  assert.deepEqual(result.conversation, { id: UUID, account: work });
  await assertConversationAt(work, claudeProjectSlug(dest), UUID);
  assert.equal(await readFile(path.join(dest, "a.txt"), "utf8"), "a\nwork in progress\n");
});

test("Claude Code hands over to Codex on another device with a brief written there", { timeout: 45000 }, async (t) => {
  const { alpha, beta, net } = await setup(t);
  const repo = await makeLocalRepo(alpha, path.join(alpha.home, "app"));
  await writeFile(path.join(repo, "new.txt"), "untracked\n");
  const conversations = async () => readBack;

  const result = await handoffSession({
    from: "alpha", to: "beta", folder: repo, session: "app", carry: "brief",
    source: { agent: "claude", conversation: UUID }, target: { agent: "codex", account: path.join(beta.home, ".codex-work") },
  }, { ...net.options, conversations });

  assert.equal(result.brief.path, path.join(handoffs(beta.home), `${ID}.md`));
  assert.equal(await exists(handoffs(alpha.home)), false, "nothing is written on the source");
  const brief = await readFile(result.brief.path, "utf8");
  assert.match(brief, /\?\? new\.txt/, "the brief describes the source's working tree");
  assert.match(brief, /- \[ \] Document it/);
  assert.equal(await readFile(path.join(result.folder, "new.txt"), "utf8"), "untracked\n");
});

test("a failing brief write stops the move before the target's checkout changes", { timeout: 45000 }, async (t) => {
  const { alpha, beta, net } = await setup(t);
  const repo = await makeLocalRepo(alpha, path.join(alpha.home, "app"));
  await writeFile(path.join(repo, "a.txt"), "from alpha\n");
  const dest = await makeLocalRepo(beta, path.join(beta.home, "app"), { "a.txt": "beta\n" });
  await writeFile(path.join(dest, "a.txt"), "beta's own edit\n");
  const before = await checkoutState(beta, dest);
  // The target's state folder is a file, so the brief cannot be written.
  await mkdir(path.join(beta.home, ".local"), { recursive: true });
  await writeFile(path.join(beta.home, ".local", "state"), "not a folder\n");

  await rejectsMove(handoffSession({
    from: "alpha", to: "beta", folder: repo, carry: "brief", source: { agent: null }, target: { agent: "opencode" },
  }, net.options), /handoff file/);
  assert.deepEqual(await checkoutState(beta, dest), before);
  assert.equal(await pzzaRefs(alpha, repo), "", "the source's move ref is removed");
});

test("a transfer ends as soon as the receiving side refuses it, however much is still on its way", { timeout: 20000 }, async () => {
  const sender = { host: "", script: "head -c 50000000 /dev/zero", args: [] };
  for (const script of ["exit 65", "sleep 0.2; exit 65", "head -c 300000 >/dev/null; exit 65"]) {
    const piped = await pipeScripts(sender, { host: "", script, args: [] }, { limit: 1024 ** 3 });
    assert.equal(piped.targetCode, 65);
    assert.equal(piped.failure, null);
    assert.equal(senderFailed(piped), false);
  }
});

test("the reason a receiving device gives keeps its letters however it arrives", async () => {
  const reason = "Değişiklikler alınamadı";
  const spawnImpl = (command, args) => {
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough().resume(), stdout: new PassThrough(), stderr: new PassThrough(), kill() {} });
    const bytes = args.includes("receive") ? Buffer.from(reason) : Buffer.alloc(0);
    setImmediate(async () => {
      for (const byte of bytes) { child.stderr.write(Buffer.from([byte])); await new Promise(setImmediate); }
      child.emit("close", 0);
    });
    return child;
  };
  const side = (name) => ({ host: "", script: "", args: [name] });
  assert.equal((await pipeScripts(side("send"), side("receive"), { limit: 1024, spawnImpl })).stderr, reason);
});
