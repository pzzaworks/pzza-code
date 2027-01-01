import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { claudeAccountUsage, createUsageLimiter, fetchOpencodeUsage, fixClaudeToken, opencodeAccountUsage, usageResponseError, USAGE_FRESH_MS } from "../lib/usage.js";
import { maskApiKey } from "../lib/accounts.js";

test("duplicate accounts and refresh requests share calls and respect freshness", async () => {
  let now = 0;
  let calls = 0;
  const limited = createUsageLimiter(() => now);
  const fetchUsage = async () => { calls++; return { five_hour: { utilization: 12 } }; };
  const values = await Promise.all([limited("account", fetchUsage), limited("account", fetchUsage)]);
  assert.deepEqual(values[0], values[1]);
  await limited("account", fetchUsage);
  assert.equal(calls, 1);
  now += USAGE_FRESH_MS;
  await limited("account", fetchUsage);
  assert.equal(calls, 2);
});

test("429 preserves last successful usage and honors Retry-After despite refreshes", async () => {
  let now = 0;
  let calls = 0;
  const limited = createUsageLimiter(() => now);
  const fetchUsage = async () => {
    calls++;
    if (calls === 2) throw usageResponseError(new Response(null, { status: 429, headers: { "Retry-After": "900" } }), now);
    return { five_hour: { utilization: calls } };
  };
  await limited("account", fetchUsage);
  now = USAGE_FRESH_MS;
  const stale = await limited("account", fetchUsage);
  assert.equal(stale.stale, true);
  assert.equal(stale.five_hour.utilization, 1);
  assert.equal(stale.retryAt, now + 900_000);
  now += 899_999;
  await limited("account", fetchUsage);
  assert.equal(calls, 2);
  now++;
  assert.equal((await limited("account", fetchUsage)).stale, false);
  assert.equal(calls, 3);
});

test("cold rate limits back off exponentially and HTTP-date Retry-After is parsed", async () => {
  let now = Date.parse("2026-01-01T00:00:00Z");
  let calls = 0;
  const limited = createUsageLimiter(() => now);
  const fetchUsage = async () => { calls++; throw usageResponseError(new Response(null, { status: 429 }), now); };
  await assert.rejects(limited("account", fetchUsage), /rate limited/);
  await assert.rejects(limited("account", fetchUsage), /rate limited/);
  assert.equal(calls, 1);
  now += USAGE_FRESH_MS;
  await assert.rejects(limited("account", fetchUsage), /rate limited/);
  now += USAGE_FRESH_MS;
  await assert.rejects(limited("account", fetchUsage), /rate limited/);
  assert.equal(calls, 2);
  const error = usageResponseError(new Response(null, { status: 429, headers: { "Retry-After": new Date(now + 600_000).toUTCString() } }), now);
  assert.equal(error.retryAfterMs, 600_000);
});

test("rejected credentials do not keep displaying a previous successful sample", async () => {
  let now = 0;
  const limited = createUsageLimiter(() => now);
  await limited("account", async () => ({ five_hour: { utilization: 1 } }));
  now += USAGE_FRESH_MS;
  await assert.rejects(limited("account", async () => { throw usageResponseError(new Response(null, { status: 401 })); }), /401/);
});

test("manual refresh bypasses successful cache and deduplicates concurrent requests", async () => {
  let calls = 0;
  const limited = createUsageLimiter(() => 0);
  const fetchUsage = async () => ({ five_hour: { utilization: ++calls } });
  await limited("account", fetchUsage);
  const results = await Promise.all([
    limited("account", fetchUsage, { fresh: true }),
    limited("account", fetchUsage, { fresh: true }),
  ]);
  assert.equal(calls, 2);
  assert.equal(results[0].five_hour.utilization, 2);
  assert.deepEqual(results[0], results[1]);
  await limited("account", fetchUsage);
  assert.equal(calls, 2);
});

test("manual refresh still honors provider error cooldown", async () => {
  let calls = 0;
  const limited = createUsageLimiter(() => 0);
  const fetchUsage = async () => {
    calls++;
    throw usageResponseError(new Response(null, { status: 429, headers: { "Retry-After": "900" } }), 0);
  };
  await assert.rejects(limited("account", fetchUsage), /rate limited/);
  await assert.rejects(limited("account", fetchUsage, { fresh: true }), /rate limited/);
  assert.equal(calls, 1);
});

test("opencode credits map to a quota window while unsupported accounts stay hidden", async () => {
  const realFetch = globalThis.fetch;
  try {
    globalThis.fetch = async (url, init) => {
      if (String(url).includes("zen/go")) {
        return new Response(JSON.stringify({}), { headers: { "Content-Type": "application/json" } });
      }
      assert.equal(url, "https://api.opencode.ai/v1/credits");
      assert.equal(init.headers.Authorization, "Bearer sk-test");
      return new Response(JSON.stringify({ data: { total_credits: 100, used_credits: 25, remaining_credits: 75 } }), {
        headers: { "Content-Type": "application/json" },
      });
    };
    assert.deepEqual(await fetchOpencodeUsage("sk-test"), {
      five_hour: null,
      seven_day: null,
      scoped: [{ name: "Credits", percent: 25, resets_at: null }],
    });
    globalThis.fetch = async () => new Response("Not Found", { headers: { "Content-Type": "text/html" } });
    await assert.rejects(fetchOpencodeUsage("sk-test"), /unavailable for this account/);
    globalThis.fetch = async () => new Response("{}", { status: 401 });
    await assert.rejects(fetchOpencodeUsage("sk-test"), /401/);
    globalThis.fetch = async () => new Response(JSON.stringify({ data: {} }), { headers: { "Content-Type": "application/json" } });
    await assert.rejects(fetchOpencodeUsage("sk-test"), /unavailable for this account/);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("opencode usage entries carry a masked key fingerprint, never the key", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pzza-keyhint-"));
  const dataHome = path.join(root, "data");
  await mkdir(path.join(dataHome, "opencode"), { recursive: true });
  const apiKey = "zen-test-key-AAAABBBBCCCCDDDD";
  await writeFile(path.join(dataHome, "opencode", "auth.json"), JSON.stringify({ opencode: { key: apiKey } }));
  const realFetch = globalThis.fetch;
  const previousXdg = process.env.XDG_DATA_HOME;
  process.env.XDG_DATA_HOME = dataHome;
  globalThis.fetch = async () => new Response(JSON.stringify({ usage: {
    rolling: { status: "ok", percent: 7, resetsAt: null },
  } }), { headers: { "Content-Type": "application/json" } });
  try {
    // Point at a missing keys file so the real ~/.opencode-keys on a dev
    // machine can never leak into (or hit the network from) this test.
    const entries = await opencodeAccountUsage({ label: "OpenCode" }, true, path.join(root, "no-such-keys"));
    assert.equal(entries.length, 1);
    const entry = entries[0];
    assert.equal(entry.provider, "opencode");
    assert.equal(entry.keyHint, "zen-…DDDD");
    assert.equal(entry.keyHint, maskApiKey(apiKey));
    assert.ok(!JSON.stringify(entries).includes(apiKey), "entries must not contain the full key");
  } finally {
    globalThis.fetch = realFetch;
    if (previousXdg === undefined) delete process.env.XDG_DATA_HOME;
    else process.env.XDG_DATA_HOME = previousXdg;
  }
});

test("every local opencode key gets its own usage card", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pzza-multikey-"));
  const dataHome = path.join(root, "data");
  await mkdir(path.join(dataHome, "opencode"), { recursive: true });
  const authKey = "auth-test-key-AAAAAAAAAAAAAAAAAAAAAAAA";
  await writeFile(path.join(dataHome, "opencode", "auth.json"), JSON.stringify({ opencode: { key: authKey } }));
  const keysFile = path.join(root, ".opencode-keys");
  await writeFile(keysFile, [
    "# shell key file",
    `export OP_KEY_A="${authKey}"`,
    `export OP_KEY_B='file-test-key-BBBBBBBBBBBBBBBBBBBBBBBB'`,
    'export OP_KEY_C=file-test-key-CCCCCCCCCCCCCCCCCCCCCCCC',
    "export SHORT=abc",
    "not an export line",
    "",
  ].join("\n"));
  const realFetch = globalThis.fetch;
  const previousXdg = process.env.XDG_DATA_HOME;
  process.env.XDG_DATA_HOME = dataHome;
  globalThis.fetch = async () => new Response(JSON.stringify({ usage: {
    rolling: { status: "ok", percent: 7, resetsAt: null },
  } }), { headers: { "Content-Type": "application/json" } });
  try {
    const entries = await opencodeAccountUsage({ label: "OpenCode" }, true, keysFile);
    // Auth key first, then the two distinct file keys; the auth duplicate and
    // the short non-key value are skipped.
    assert.equal(entries.length, 3);
    assert.equal(entries[0].keyHint, maskApiKey(authKey));
    const hints = entries.map((entry) => entry.keyHint);
    assert.equal(new Set(hints).size, 3);
    const blob = JSON.stringify(entries);
    for (const secret of [authKey, "file-test-key-BBBBBBBBBBBBBBBBBBBBBBBB", "file-test-key-CCCCCCCCCCCCCCCCCCCCCCCC"]) {
      assert.ok(!blob.includes(secret), "entries must not contain full keys");
    }
  } finally {
    globalThis.fetch = realFetch;
    if (previousXdg === undefined) delete process.env.XDG_DATA_HOME;
    else process.env.XDG_DATA_HOME = previousXdg;
  }
});

test("opencode go windows map without a credits quota", async () => {
  const realFetch = globalThis.fetch;
  try {
    globalThis.fetch = async (url) => {
      if (String(url).includes("/v1/credits")) return new Response("Not Found", { headers: { "Content-Type": "text/html" } });
      return new Response(JSON.stringify({ usage: {
        rolling: { status: "ok", percent: 12, resetsAt: "2026-09-11T10:00:00Z" },
        weekly: { status: "ok", percent: 34, resetsAt: "2026-09-16T10:00:00Z" },
        monthly: { status: "ok", percent: 56, resetsAt: "2026-10-01T10:00:00Z" },
      } }), { headers: { "Content-Type": "application/json" } });
    };
    assert.deepEqual(await fetchOpencodeUsage("sk-test"), {
      five_hour: { utilization: 12, resets_at: "2026-09-11T10:00:00Z" },
      seven_day: { utilization: 34, resets_at: "2026-09-16T10:00:00Z" },
      scoped: [
        { name: "Monthly", percent: 56, resets_at: "2026-10-01T10:00:00Z" },
      ],
    });
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("claude token repair runs the CLI once and reports the outcome", async () => {
  const calls = [];
  const run = (cmd, args, options, callback) => {
    calls.push([cmd, args, options.timeout, options.env.CLAUDE_CONFIG_DIR]);
    queueMicrotask(() => callback(null, "ok\n"));
  };
  const accounts = () => [
    { provider: "claude", dir: path.join(os.homedir(), ".claude"), label: "Claude" },
    { provider: "claude", dir: "/Users/dev/.claude-work", label: "claude-work" },
  ];
  assert.deepEqual(await fixClaudeToken("claude-work", { run, accounts }), { ok: true });
  assert.deepEqual(await fixClaudeToken("Claude", { run, accounts }), { ok: true });
  const prompt = ["--print", "Reply with exactly: ok"];
  assert.deepEqual(calls, [["claude", prompt, 90000, "/Users/dev/.claude-work"], ["claude", prompt, 90000, undefined]], "each account is renewed in its own folder");
  assert.match((await fixClaudeToken("gone", { run, accounts })).error, /no longer on this device/);
  assert.equal(calls.length, 2);
  const failing = (_cmd, _args, _options, callback) => queueMicrotask(() => callback(new Error("no auth")));
  const result = await fixClaudeToken("Claude", { run: failing, accounts });
  assert.equal(result.ok, false);
  assert.match(result.error, /Run claude once in a terminal/);
});

test("a lapsed claude token keeps the account's last usage as a stale card", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pzza-claude-usage-"));
  const dir = path.join(root, ".claude-work");
  await mkdir(dir);
  await writeFile(`${dir}.json`, JSON.stringify({ oauthAccount: { emailAddress: "work@example.test", organizationType: "claude_max" } }));
  const writeCreds = (accessToken, expiresAt) =>
    writeFile(path.join(dir, ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken, expiresAt } }));
  const original = globalThis.fetch;
  const over = new Date(Date.now() + 40).toISOString();
  globalThis.fetch = async () => Response.json({ five_hour: { utilization: 6, resets_at: null }, seven_day: { utilization: 91, resets_at: over }, limits: [] });
  try {
    const acc = { provider: "claude", dir, label: "claude-work" };
    await writeCreds("lapsed-token-test", Date.now() + 60_000);
    const live = await claudeAccountUsage(acc, true);
    assert.equal(live.usage.five_hour.utilization, 6);
    assert.ok(!live.usage.stale);
    assert.ok(!live.lapsed);
    assert.equal(live.usage.seven_day.utilization, 91);
    await new Promise((resolve) => setTimeout(resolve, 60));

    await writeCreds("lapsed-token-test", Date.now() - 1);
    const lapsed = await claudeAccountUsage(acc, false);
    assert.equal(lapsed.email, "work@example.test");
    assert.equal(lapsed.usage.five_hour.utilization, 6);
    assert.equal(lapsed.usage.stale, true);
    assert.equal(lapsed.lapsed, true);
    assert.equal(lapsed.usage.seven_day, null, "a week that is over is not shown as used up");

    await writeFile(path.join(dir, ".credentials.json"), "{}");
    assert.equal(await claudeAccountUsage(acc, false), null);
  } finally {
    globalThis.fetch = original;
  }
});
