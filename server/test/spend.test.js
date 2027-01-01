import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import test from "node:test";

const execute = promisify(execFile);

async function checkSpend(t, source) {
  const root = await mkdtemp(path.join(os.tmpdir(), "pzza-spend-pricing-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = path.join(root, ".codex");
  await mkdir(path.join(dir, "sessions"), { recursive: true });
  // Account discovery only needs the file to exist; no login data is used.
  await writeFile(path.join(dir, "auth.json"), "{}");
  const script = path.join(root, "check.mjs");
  await writeFile(script, `
    import assert from 'node:assert/strict';
    import fs from 'node:fs/promises';
    import path from 'node:path';
    import { scanSpend } from ${JSON.stringify(new URL("../lib/spend-scan.js", import.meta.url).href)};
    const root = ${JSON.stringify(root)};
    const dir = ${JSON.stringify(dir)};
    const file = path.join(dir, 'sessions', 'session.jsonl');
    const now = new Date('2026-09-10T12:00:00Z').getTime();
    const context = (model, day = '2026-09-10') => JSON.stringify({
      timestamp: day + 'T10:00:00Z', type: 'turn_context', payload: { model }
    });
    const usage = (input, cached, output, day = '2026-09-10') => JSON.stringify({
      timestamp: day + 'T10:00:00Z', type: 'event_msg', payload: {
        type: 'token_count', info: { total_token_usage: {
          input_tokens: input, cached_input_tokens: cached, output_tokens: output,
          reasoning_output_tokens: output, total_tokens: input + output
        } }
      }
    });
    const scan = async () => {
      const accounts = await scanSpend(now);
      assert.equal(accounts.length, 1);
      return accounts[0];
    };
    ${source}
    process.stdout.write('ok');
  `);
  const { stdout } = await execute(process.execPath, [script], {
    env: { ...process.env, HOME: root, XDG_CONFIG_HOME: root, TZ: "UTC" }, timeout: 10_000,
  });
  assert.equal(stdout, "ok");
}

test("prices the reported model with official input, cache-read and output rates without double-counting totals", async (t) => {
  await checkSpend(t, `
    const yesterday = [13740370 + 848479360, 848479360, 2328635];
    const today = [4163051 + 149584256, 149584256, 631103];
    const totals = today.map((n, i) => n + yesterday[i]);
    await fs.writeFile(file, [context('gpt-6-astra'), usage(...yesterday, '2026-09-09'), usage(...totals), usage(...totals)].join('\\n') + '\\n');
    const result = await scan();
    assert.equal(result.pricingBasis, 'standard-api-short-context');
    assert.equal(result.today.tokens, 154378410);
    assert.equal(result.yesterday.tokens, 864548365);
    assert.ok(Math.abs(result.today.cost - 222.769916) < 1e-9);
    assert.ok(Math.abs(result.yesterday.cost - 1102.314810) < 1e-9);
    assert.ok(Math.abs(result.window.cost - 1325.084726) < 1e-9);
    assert.equal(result.today.pricedCost, result.today.cost);
    assert.equal(result.today.unpricedTokens, 0);
    assert.deepEqual(result.today.unpricedModels, []);
    assert.deepEqual(result.days.at(-1), { day: '2026-09-10', ...result.today });
    assert.deepEqual(result.days.at(-2), { day: '2026-09-09', ...result.yesterday });
    assert.deepEqual(await scan(), result);
    await fs.appendFile(file, context('gpt-6-astra-20260910[1m]') + '\\n' + usage(totals[0] + 1000000, totals[1] + 750000, totals[2] + 100000) + '\\n');
    const next = await scan();
    assert.equal(next.today.tokens, 155478410);
    assert.ok(Math.abs(next.today.cost - (222.769916 + 8.25)) < 1e-9);
  `);
});

test("unknown model pricing remains unavailable across cold, incremental and archived mixed-model totals", async (t) => {
  await checkSpend(t, `
    await fs.writeFile(file, [context('unlisted-model'), usage(1000000, 750000, 100000)].join('\\n') + '\\n');
    let result = await scan();
    assert.equal(result.today.cost, null);
    assert.equal(result.today.pricedCost, 0);
    assert.equal(result.today.tokens, 1100000);
    assert.equal(result.today.unpricedTokens, 1100000);
    assert.deepEqual(result.today.unpricedModels, ['unlisted-model']);
    assert.equal(result.days.at(-1).cost, null);
    assert.equal(result.yesterday.cost, 0);
    assert.equal(result.yesterday.unpricedTokens, 0);
    assert.deepEqual(await scan(), result);
    await fs.appendFile(file, context('gpt-6-astra') + '\\n' + usage(2000000, 1500000, 200000) + '\\n');
    result = await scan();
    assert.equal(result.today.cost, null);
    assert.equal(result.today.pricedCost, 8.25);
    assert.equal(result.today.tokens, 2200000);
    assert.equal(result.today.unpricedTokens, 1100000);
    assert.equal(result.days.at(-1).pricedCost, 8.25);
    const archived = path.join(dir, 'archived_sessions');
    await fs.mkdir(archived);
    await fs.writeFile(path.join(archived, 'other.jsonl'), [context('gpt-6-astra-unpublished-variant'), usage(1000000, 0, 0)].join('\\n') + '\\n');
    result = await scan();
    assert.equal(result.window.cost, null);
    assert.equal(result.window.pricedCost, 8.25);
    assert.equal(result.window.unpricedTokens, 2100000);
    assert.deepEqual(result.window.unpricedModels, ['gpt-6-astra-unpublished-variant', 'unlisted-model']);
  `);
});

test("existing parse caches are repriced without discarding their token buckets or resuming transcripts", async (t) => {
  await checkSpend(t, `
    await fs.writeFile(file, '\\n');
    const stat = await fs.stat(file);
    await fs.writeFile(path.join(root, 'pzzacode', 'spend-cache.json'), JSON.stringify({
      version: 3,
      files: { [file]: { mtimeMs: stat.mtimeMs, size: stat.size, parsedBytes: stat.size,
        days: { '2026-09-10': { 'gpt-6-astra': [250000, 100000, 750000, 0, 0] } },
        state: { model: 'gpt-6-astra', previous: [1000000, 750000, 100000] }
      } }
    }));
    const result = await scan();
    assert.equal(result.today.cost, 8.25);
    assert.equal(result.today.tokens, 1100000);
    assert.deepEqual(result.today.unpricedModels, []);
  `);
});

test("current Claude model ids are priced with their published cache-read rates", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pzza-spend-claude-pricing-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = path.join(root, ".claude", "projects", "fixture");
  await mkdir(dir, { recursive: true });
  const script = path.join(root, "check.mjs");
  await writeFile(script, `
    import assert from 'node:assert/strict';
    import fs from 'node:fs/promises';
    import { scanSpend } from ${JSON.stringify(new URL("../lib/spend-scan.js", import.meta.url).href)};
    const now = new Date('2026-10-26T12:00:00Z').getTime();
    const record = (id, model, usage) => JSON.stringify({ timestamp: '2026-10-26T10:00:00Z', requestId: id,
      message: { id, model, usage } });
    await fs.writeFile(${JSON.stringify(path.join(dir, "session.jsonl"))}, [
      record('fable', 'claude-fable-5-1', { input_tokens: 1000000, output_tokens: 100000, cache_read_input_tokens: 2000000,
        cache_creation: { ephemeral_5m_input_tokens: 100000 } }),
      record('opus', 'claude-opus-5-5', { input_tokens: 1000000, output_tokens: 100000, cache_read_input_tokens: 2000000 }),
      record('sonnet', 'claude-sonnet-5-5', { input_tokens: 1000000, output_tokens: 100000, cache_read_input_tokens: 1000000 }),
      record('haiku', 'claude-haiku-5-5', { input_tokens: 1000000, output_tokens: 1000000, cache_read_input_tokens: 1000000 }),
      record('legacy', 'claude-opus-5', { input_tokens: 1000000, cache_read_input_tokens: 1000000 }),
    ].join('\\n') + '\\n');
    const accounts = await scanSpend(now);
    assert.equal(accounts.length, 1);
    const result = accounts[0];
    assert.deepEqual(result.today.unpricedModels, []);
    assert.equal(result.today.unpricedTokens, 0);
    assert.equal(result.today.tokens, 13400000);
    // Fable 5.1: 10 + 5 + 2M * $0.25 + 100K * $10 * 1.25 = 16.75
    // Opus 5.5: 4 + 2 + 2M * $0.20 = 6.4
    // Sonnet 5.5: 2 + 1 + 1M * $0.10 = 3.1
    // Haiku 5.5: 0.1 + 0.5 + 1M * $0.01 = 0.61
    // Opus 5 (no published override): 5 + 1M * $0.50 = 5.5
    assert.ok(Math.abs(result.today.cost - 32.36) < 1e-9, String(result.today.cost));
    assert.equal(result.today.pricedCost, result.today.cost);
    process.stdout.write('ok');
  `);
  const { stdout } = await execute(process.execPath, [script], {
    env: { ...process.env, HOME: root, XDG_CONFIG_HOME: root, TZ: "UTC" }, timeout: 10_000,
  });
  assert.equal(stdout, "ok");
});

test("worker scans preserve fresh requests, incremental totals, large UTF-8 records and event-loop responsiveness", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pzza-spend-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = path.join(root, ".claude", "projects", "fixture");
  await mkdir(dir, { recursive: true });
  const transcript = path.join(dir, "session.jsonl");
  const script = path.join(root, "check.mjs");
  await writeFile(script, `
    import assert from 'node:assert/strict';
    import fs from 'node:fs/promises';
    import { computeSpend } from ${JSON.stringify(new URL("../lib/spend.js", import.meta.url).href)};
    const file = ${JSON.stringify(transcript)};
    const record = (id, tokens) => JSON.stringify({ timestamp: new Date().toISOString(), requestId: id,
      message: { id, model: 'claude-sonnet-4-6', usage: { input_tokens: tokens } } });
    await fs.writeFile(file, JSON.stringify({ content: 'ı'.repeat(4 * 1024 * 1024) }) + '\\n' + record('one', 100) + '\\n');
    let ticks = 0;
    const timer = setInterval(() => ticks++, 1);
    const first = computeSpend({ fresh: true });
    assert.equal(first, computeSpend({ fresh: true }));
    const initial = await first;
    clearInterval(timer);
    assert.ok(ticks > 0, 'worker scan must allow event-loop work');
    assert.equal(initial[0].today.tokens, 100);
    await fs.appendFile(file, record('two', 200) + '\\n' + record('three', 300).slice(0, -1));
    assert.equal((await computeSpend())[0].today.tokens, 100);
    assert.equal((await computeSpend({ fresh: true }))[0].today.tokens, 300);
    await fs.appendFile(file, '}');
    assert.equal((await computeSpend({ fresh: true }))[0].today.tokens, 600);
    await fs.appendFile(file, '\\n' + record('four', 400) + '\\n');
    assert.equal((await computeSpend({ fresh: true }))[0].today.tokens, 1000);
    process.stdout.write('ok');
  `);
  const { stdout } = await execute(process.execPath, [script], {
    env: { ...process.env, HOME: root, XDG_CONFIG_HOME: root }, timeout: 10_000,
  });
  assert.equal(stdout, "ok");
});

test("opencode spend reads billed cost and tokens from the local session database", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pzza-spend-opencode-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataDir = path.join(root, "data", "opencode");
  await mkdir(dataDir, { recursive: true });
  await mkdir(path.join(root, "opencode"), { recursive: true });
  // Discovery needs the config dir plus a connected key, like a real install.
  await writeFile(path.join(root, "opencode", "placeholder"), "");
  await writeFile(path.join(dataDir, "auth.json"), JSON.stringify({ opencode: { key: "sk-test" } }));
  const dbPath = path.join(dataDir, "opencode.db");
  const script = path.join(root, "check.mjs");
  await writeFile(script, `
    import assert from 'node:assert/strict';
    import { DatabaseSync } from 'node:sqlite';
    import { scanSpend } from ${JSON.stringify(new URL("../lib/spend-scan.js", import.meta.url).href)};
    const db = new DatabaseSync(${JSON.stringify(dbPath)});
    db.exec("CREATE TABLE session (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, cost REAL DEFAULT 0 NOT NULL, tokens_input INTEGER DEFAULT 0 NOT NULL, tokens_output INTEGER DEFAULT 0 NOT NULL, tokens_reasoning INTEGER DEFAULT 0 NOT NULL, time_created INTEGER NOT NULL)");
    const insert = db.prepare("INSERT INTO session (id, project_id, cost, tokens_input, tokens_output, tokens_reasoning, time_created) VALUES (?, 'p', ?, ?, ?, ?, ?)");
    const day = (iso) => new Date(iso).getTime();
    insert.run('a', 1.5, 1000, 500, 100, day('2026-09-10T10:00:00Z'));
    insert.run('b', 2.5, 2000, 1000, 0, day('2026-09-09T10:00:00Z'));
    insert.run('c', 0, 0, 0, 0, day('2026-09-10T11:00:00Z'));
    db.close();
    const now = new Date('2026-09-10T12:00:00Z').getTime();
    const accounts = await scanSpend(now);
    assert.equal(accounts.length, 1);
    const result = accounts[0];
    assert.equal(result.provider, 'opencode');
    assert.equal(result.pricingBasis, 'agent-recorded');
    assert.deepEqual([result.today.cost, result.today.tokens], [1.5, 1600]);
    assert.deepEqual([result.yesterday.cost, result.yesterday.tokens], [2.5, 3000]);
    assert.deepEqual([result.window.cost, result.window.tokens], [4.0, 4600]);
    assert.equal(result.days.at(-1).day, '2026-09-10');
    assert.equal(result.days.at(-1).cost, 1.5);
    assert.equal(result.days.at(-2).cost, 2.5);
    process.stdout.write('ok');
  `);
  const { stdout } = await execute(process.execPath, [script], {
    env: { ...process.env, HOME: root, XDG_CONFIG_HOME: root, XDG_DATA_HOME: path.join(root, "data"), TZ: "UTC" }, timeout: 10_000,
  });
  assert.equal(stdout, "ok");
});

test("incremental transcript scans equal full scans across appends, partial lines, truncation and replacement", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pzza-spend-incremental-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { parseTranscript } = await import("../lib/spend-scan.js");
  const { appendFile, stat, truncate, rename, utimes } = await import("node:fs/promises");
  const claude = (n, model = "claude-opus-4-7", day = "2026-09-10") => JSON.stringify({
    timestamp: `${day}T12:${String(n).padStart(2, "0")}:00Z`, cwd: "/Users/dev/app", requestId: `r${n}`,
    message: { id: `m${n}`, model, usage: { input_tokens: 100 * n, output_tokens: 10 * n, cache_read_input_tokens: n, cache_creation_input_tokens: 2 * n } },
  });
  const codexContext = (model) => JSON.stringify({ timestamp: "2026-09-10T08:00:00Z", type: "turn_context", payload: { model, cwd: "/Users/dev/api" } });
  const codex = (input, cached, output) => JSON.stringify({ timestamp: "2026-09-10T09:00:00Z", type: "event_msg",
    payload: { type: "token_count", info: { total_token_usage: { input_tokens: input, cached_input_tokens: cached, output_tokens: output } } } });
  const files = { claude: path.join(root, "claude.jsonl"), codex: path.join(root, "codex.jsonl") };
  const entries = {};
  let clock = Date.parse("2026-09-10T10:00:00Z");
  // Each step moves the file's mtime forward, as a real write would.
  const tick = async (file) => { clock += 1000; await utimes(file, clock / 1000, clock / 1000); };
  const check = async (provider, label) => {
    const file = files[provider];
    const st = await stat(file);
    const incremental = await parseTranscript(provider, file, st, entries[provider]);
    const full = await parseTranscript(provider, file, st, undefined);
    assert.deepEqual(incremental.days, full.days, `${provider} ${label}: buckets`);
    assert.deepEqual(incremental.state.session, full.state.session, `${provider} ${label}: session`);
    assert.equal(incremental.parsedBytes, full.parsedBytes, `${provider} ${label}: offset`);
    entries[provider] = incremental;
    return incremental;
  };

  await writeFile(files.claude, [claude(1), claude(2)].join("\n") + "\n");
  await tick(files.claude);
  await check("claude", "first scan");
  // Appended records, a retry logged twice, and a record still being written.
  await appendFile(files.claude, [claude(3), claude(3), claude(4, "claude-sonnet-4-6")].join("\n") + "\n" + claude(5).slice(0, 40));
  await tick(files.claude);
  const partial = await check("claude", "append with a partial line");
  assert.ok(partial.parsedBytes < (await stat(files.claude)).size, "the unfinished line waits for the next scan");
  await appendFile(files.claude, claude(5).slice(40) + "\n");
  await tick(files.claude);
  await check("claude", "partial line completed");
  // Truncated: the file shrank, so everything is read again.
  await truncate(files.claude, claude(1).length + 1);
  await tick(files.claude);
  const truncated = await check("claude", "truncated");
  assert.deepEqual(Object.keys(truncated.days["2026-09-10"]), ["claude-opus-4-7"]);
  // Rewritten in place with different, longer content: same inode, larger size.
  await writeFile(files.claude, [claude(7), claude(8), claude(9)].join("\n") + "\n");
  await tick(files.claude);
  const rewritten = await check("claude", "rewritten in place");
  assert.equal(rewritten.days["2026-09-10"]["claude-opus-4-7"][0], 2400, "only the new records count");
  // Rotated: a new file moved over the old path, larger than the old offset.
  const rotated = `${files.claude}.next`;
  await writeFile(rotated, [claude(10), claude(11), claude(12), claude(13)].join("\n") + "\n");
  await rename(rotated, files.claude);
  await tick(files.claude);
  const replaced = await check("claude", "rotated");
  assert.equal(replaced.days["2026-09-10"]["claude-opus-4-7"][0], 4600);

  // Codex counters are running totals; resumes keep the last totals.
  await writeFile(files.codex, [codexContext("gpt-5.2"), codex(1000, 100, 10)].join("\n") + "\n");
  await tick(files.codex);
  await check("codex", "first scan");
  await appendFile(files.codex, [codex(3000, 500, 40), codexContext("gpt-5.4"), codex(4000, 600, 50)].join("\n") + "\n");
  await tick(files.codex);
  await check("codex", "append");
  await truncate(files.codex, codexContext("gpt-5.2").length + 1);
  await appendFile(files.codex, codex(500, 0, 5) + "\n" + codex(900, 0, 9) + "\n" + codex(1200, 0, 12) + "\n");
  await tick(files.codex);
  const restarted = await check("codex", "truncated and regrown");
  assert.deepEqual(restarted.days["2026-09-10"]["gpt-5.2"], [1200, 12, 0, 0, 0]);
});

test("yesterday and the daily series follow the calendar across a clock change", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pzza-spend-dst-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = path.join(root, ".codex", "sessions");
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(root, ".codex", "auth.json"), "{}");
  const at = "2026-03-08T16:00:00Z";
  await writeFile(path.join(dir, "session.jsonl"), [
    { timestamp: at, type: "turn_context", payload: { model: "gpt-6-astra" } },
    { timestamp: at, type: "event_msg", payload: { type: "token_count", info: { total_token_usage: { input_tokens: 100, cached_input_tokens: 0, output_tokens: 10, reasoning_output_tokens: 0, total_tokens: 110 } } } },
  ].map((line) => JSON.stringify(line)).join("\n") + "\n");
  const script = path.join(root, "check.mjs");
  await writeFile(script, `
    import { scanSpend } from ${JSON.stringify(new URL("../lib/spend-scan.js", import.meta.url).href)};
    // Clocks went forward on 2026-03-08; it is 00:30 on the 9th.
    const [account] = await scanSpend(new Date(2026, 2, 9, 0, 30).getTime());
    process.stdout.write(JSON.stringify({ yesterday: account.yesterday.tokens, days: account.days.map((entry) => entry.day) }));
  `);
  const { stdout } = await execute(process.execPath, [script], {
    env: { ...process.env, HOME: root, XDG_CONFIG_HOME: root, TZ: "America/New_York" }, timeout: 10_000,
  });
  const { yesterday, days } = JSON.parse(stdout);
  assert.equal(yesterday, 110);
  assert.deepEqual(days.slice(-3), ["2026-03-07", "2026-03-08", "2026-03-09"]);
  assert.equal(new Set(days).size, days.length);
});

test("a forked Codex session counts only what it used itself", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pzza-spend-fork-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { parseTranscript } = await import("../lib/spend-scan.js");
  const { appendFile, stat, utimes } = await import("node:fs/promises");
  const FORKED = Date.parse("2026-09-10T09:00:00Z");
  // Codex names a turn with a UUIDv7, which starts with its time, and writes copied records with new times.
  const turn = (at) => { const hex = at.toString(16).padStart(12, "0"); return `${hex.slice(0, 8)}-${hex.slice(8)}-7000-8000-000000000001`; };
  const line = (type, payload) => JSON.stringify({ timestamp: "2026-09-10T09:00:01Z", type, payload });
  const meta = (extra) => line("session_meta", { id: "child", timestamp: new Date(FORKED).toISOString(), ...extra });
  const context = (at) => line("turn_context", { model: "gpt-5.4", cwd: "/Users/dev/api", turn_id: turn(at) });
  const usage = ([input, cached, output]) => ({ input_tokens: input, cached_input_tokens: cached, output_tokens: output, total_tokens: input + output });
  const tokens = (total, last) => line("event_msg", { type: "token_count", info: { total_token_usage: usage(total), last_token_usage: usage(last), model_context_window: 200_000 } });
  const own = [context(FORKED + 5000), tokens([1300, 0, 130], [300, 0, 30]), tokens([1700, 0, 170], [400, 0, 40])];
  const copied = [meta({ id: "parent" }), context(FORKED - 60_000), tokens([600, 0, 60], [600, 0, 60]), tokens([1000, 0, 100], [400, 0, 40])];
  const cases = {
    copied: { lines: [meta({ forked_from_id: "parent" }), ...copied, ...own], used: [700, 70, 0, 0, 0] },
    referenced: { lines: [meta({ forked_from_id: "parent", history_base: { thread_id: "parent" } }), ...own], used: [700, 70, 0, 0, 0] },
    unused: { lines: [meta({ forked_from_id: "parent" }), ...copied], used: undefined },
    // Not a fork: a first total counts in full.
    plain: { lines: [meta({}), ...own], used: [1700, 170, 0, 0, 0] },
  };
  for (const [name, { lines, used }] of Object.entries(cases)) {
    const file = path.join(root, `${name}.jsonl`);
    await writeFile(file, "");
    // Read in one go, and as it grows line by line.
    let entry, clock = FORKED / 1000;
    for (const text of lines) {
      await appendFile(file, `${text}\n`);
      await utimes(file, ++clock, clock);
      entry = await parseTranscript("codex", file, await stat(file), entry && JSON.parse(JSON.stringify(entry)));
    }
    const full = await parseTranscript("codex", file, await stat(file), undefined);
    assert.deepEqual(full.days["2026-09-10"]?.["gpt-5.4"], used, name);
    assert.deepEqual(entry.days, full.days, `${name}: as it grows`);
  }
});
