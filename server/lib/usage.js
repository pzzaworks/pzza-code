// Agent usage (Claude / Codex accounts on this device). Reads the same OAuth
// usage the official apps show, from locally-stored creds, and caches it so the
// panel is instant and the provider endpoints are not polled too hard.
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { CLI_LIMITS, limitBinaries, runCliLimit } from "./agent-usage/cli-limits.js";
import { codexRolloutLimits, codexRolloutUsage } from "./agent-usage/codex.js";
import { discoverAccounts, readClaudeOAuth, readClaudeIdentity, readCodexCreds, readOpencodeKeys, maskApiKey } from "./accounts.js";

export const USAGE_FRESH_MS = 5 * 60 * 1000; // the endpoints 429 if polled harder
// A failed entry (expired token, provider hiccup) is retried much sooner, so the
// panel recovers right after the CLI refreshes its token instead of showing the
// stale failure for the whole cache window.
const USAGE_RETRY_MS = 30 * 1000;
let usageCache = { at: 0, data: null, failed: false };

export function usageResponseError(res, now = Date.now()) {
  const error = new Error(res.status === 429 ? "Usage rate limited; retrying automatically after cooldown." : `usage ${res.status}`);
  error.status = res.status;
  const retry = res.headers.get("retry-after");
  const seconds = retry === null ? NaN : Number(retry);
  error.retryAfterMs = Number.isFinite(seconds)
    ? Math.max(0, seconds * 1000)
    : Math.max(0, (Date.parse(retry || "") || now) - now);
  return error;
}

// What an old sample still tells: a window that has reset since says nothing
// about the one that runs now.
export function stillCounting(usage, now = Date.now()) {
  const counts = (w) => !(Date.parse(w?.resets_at ?? "") <= now);
  return {
    ...usage,
    ...("five_hour" in usage ? { five_hour: counts(usage.five_hour) ? usage.five_hour : null } : {}),
    ...("seven_day" in usage ? { seven_day: counts(usage.seven_day) ? usage.seven_day : null } : {}),
    ...(Array.isArray(usage.scoped) ? { scoped: usage.scoped.filter(counts) } : {}),
  };
}

// Share calls across duplicate account directories and enforce provider cooldowns
// even when the UI requests a refresh. Keep the last successful sample on outages.
export function createUsageLimiter(now = Date.now) {
  const entries = new Map();
  return function limitedUsage(key, fetchUsage, { fresh = false } = {}) {
    let entry = entries.get(key);
    if (!entry) {
      entry = { value: null, error: null, nextAt: 0, failures: 0, pending: null };
      entries.set(key, entry);
    }
    const cached = () => entry.value
      ? { ...(entry.error ? stillCounting(entry.value, now()) : entry.value), stale: !!entry.error, retryAt: entry.error ? entry.nextAt : null }
      : Promise.reject(entry.error);
    if (entry.pending) return entry.pending;
    if (now() < entry.nextAt && (!fresh || entry.error)) return Promise.resolve(cached());
    entry.pending = Promise.resolve().then(fetchUsage).then((value) => {
      entry.value = { ...value, updatedAt: now() };
      entry.error = null;
      entry.failures = 0;
      entry.nextAt = now() + USAGE_FRESH_MS;
      return cached();
    }).catch((error) => {
      entry.error = error;
      entry.failures++;
      const backoff = error.status === 429
        ? Math.max(error.retryAfterMs || 0, Math.min(60 * 60 * 1000, USAGE_FRESH_MS * 2 ** Math.min(entry.failures - 1, 4)))
        : USAGE_RETRY_MS;
      entry.nextAt = now() + backoff;
      // Rejected credentials must not appear signed in using an old sample.
      if (error.status === 401 || error.status === 403) entry.value = null;
      return cached();
    }).finally(() => { entry.pending = null; });
    return entry.pending;
  };
}

const limitedUsage = createUsageLimiter();
const credentialKey = (provider, token, accountId = "") =>
  crypto.createHash("sha256").update(`${provider}\0${token}\0${accountId}`).digest("hex");

const winShape = (w) =>
  w && (w.utilization != null || w.used_percent != null)
    ? { utilization: Number(w.utilization ?? w.used_percent), resets_at: w.resets_at ?? null }
    : null;

async function fetchClaudeUsage(accessToken) {
  const res = await fetch("https://api.anthropic.com/api/oauth/usage", {
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "anthropic-beta": "oauth-2025-04-20",
      "User-Agent": "pzza-code/1.0",
    },
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) throw usageResponseError(res);
  const j = await res.json();
  const scoped = (j.limits || [])
    .filter((l) => l.kind === "weekly_scoped")
    .map((l) => ({
      name: l.scope?.model?.display_name || "weekly",
      percent: Number(l.percent ?? l.utilization ?? 0),
      resets_at: l.resets_at ?? null,
    }));
  return { five_hour: winShape(j.five_hour), seven_day: winShape(j.seven_day), scoped };
}

async function fetchCodexUsage(creds) {
  const headers = { Authorization: `Bearer ${creds.accessToken}`, "User-Agent": "pzza-code/1.0" };
  if (creds.accountId) headers["ChatGPT-Account-Id"] = creds.accountId;
  const res = await fetch("https://chatgpt.com/backend-api/wham/usage", {
    headers,
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) throw usageResponseError(res);
  const j = await res.json();
  const rl = j.rate_limit || j;
  const iso = (unix) => (unix ? new Date(unix * 1000).toISOString() : null);
  let five_hour = null;
  let seven_day = null;
  for (const w of [rl.primary_window, rl.secondary_window].filter(Boolean)) {
    const entry = { utilization: Number(w.used_percent ?? 0), resets_at: iso(w.reset_at) };
    if ((w.limit_window_seconds || 0) <= 6 * 3600) five_hour = entry;
    else seven_day = entry;
  }
  const scoped = (rl.additional_rate_limits || []).map((w) => ({
    name: w.name || "limit",
    percent: Number(w.used_percent ?? 0),
    resets_at: iso(w.reset_at),
  }));
  return { five_hour, seven_day, scoped };
}

const OPENCODE_SIGNIN_HINT = "reconnect OpenCode Go with /connect in opencode";

// Free-plan accounts stay out of the usage panel entirely: their quota rows
// are noise next to paid usage, matching the hidden treatment above.
const isFreePlan = (plan) => String(plan ?? "").trim().toLowerCase() === "free";

// Last successful usage per Claude account, so an account whose CLI token has
// lapsed (the CLI only refreshes it while it runs) keeps its card with the
// last sample marked stale instead of vanishing until the CLI runs again.
const lastClaudeUsage = new Map();

// Usage for one Claude account. Claude Code refreshes the OAuth token itself
// whenever it runs and the agent never refreshes on its behalf (a refresh
// rotates the token and could sign the CLI out), so an expired or rejected
// token falls back to the last known sample, or hides the card without one.
// Such a card is `lapsed`: running the CLI for that account brings it back.
// Exported for unit tests.
export async function claudeAccountUsage(acc, fresh) {
  const oauth = await readClaudeOAuth(acc.dir);
  const identity = readClaudeIdentity(acc.dir);
  const cacheKey = identity.email?.toLowerCase() || acc.dir;
  // No usable creds on this device (e.g. a devbox-only account seen from the
  // Mac): hide it rather than showing a "not signed in" row.
  if (!oauth?.accessToken) {
    lastClaudeUsage.delete(cacheKey);
    return null;
  }
  if (isFreePlan(identity.plan)) return null;
  const entry = { provider: "claude", label: acc.label, ...identity, usage: null, error: null };
  const lastKnown = () => {
    const last = lastClaudeUsage.get(cacheKey);
    return last ? { ...entry, lapsed: true, usage: { ...stillCounting(last), stale: true, retryAt: null } } : null;
  };
  const withUsage = async (token) => {
    const usage = await limitedUsage(credentialKey("claude", token), () => fetchClaudeUsage(token), { fresh });
    if (!usage.stale) lastClaudeUsage.set(cacheKey, usage);
    return { ...entry, usage };
  };
  if (oauth.expiresAt && Number(oauth.expiresAt) <= Date.now()) return lastKnown();
  const rejected = (e) => e?.status === 401 || e?.status === 403 || /\b401\b/.test(String(e?.message));
  try {
    return await withUsage(oauth.accessToken);
  } catch (e) {
    if (!rejected(e)) throw e;
    // The CLI may have rotated the token between our read and the call: re-read
    // once and retry with the new one before giving up.
    const again = await readClaudeOAuth(acc.dir);
    if (again?.accessToken && again.accessToken !== oauth.accessToken) {
      try {
        return await withUsage(again.accessToken);
      } catch (retryErr) {
        if (!rejected(retryErr)) throw retryErr;
      }
    }
    return lastKnown();
  }
}

// OpenCode Go usage. Two endpoints cover the two account kinds, and neither
// is universal: the credits API answers quota accounts but returns 200 with a
// non-JSON body otherwise, while the Go usage API reports rolling, weekly
// and monthly windows. Each side degrades to null on its own; only when both
// come back empty does the account stay hidden instead of erroring.
// Exported for unit tests.
export async function fetchOpencodeUsage(apiKey) {
  const get = async (url) => {
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${apiKey}`, "User-Agent": "pzza-code/1.0" },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) throw usageResponseError(res);
    if (!(res.headers.get("content-type") || "").includes("json")) return null;
    return res.json();
  };
  const credits = await (async () => {
    const j = await get("https://api.opencode.ai/v1/credits");
    if (!j) return null;
    const total = Number(j?.data?.total_credits);
    const used = Number(j?.data?.used_credits);
    if (!Number.isFinite(total) || !Number.isFinite(used) || total <= 0) return null;
    return { name: "Credits", percent: Math.min(100, Math.max(0, (used / total) * 100)), resets_at: null };
  })();
  const windows = await (async () => {
    const j = await get("https://opencode.ai/zen/go/v1/usage");
    return j && typeof j === "object" && j.usage && typeof j.usage === "object" ? j.usage : null;
  })();
  const win = (w) => w && Number.isFinite(Number(w?.percent))
    ? { percent: Math.min(100, Math.max(0, Number(w.percent))), resets_at: w.resetsAt ?? null }
    : null;
  // The Go API's rolling window is the 5-hour window the CLI shows, so it
  // feeds the shared five_hour slot and renders as the familiar "5h" bar.
  const rolling = windows ? win(windows.rolling) : null;
  const weekly = windows ? win(windows.weekly) : null;
  const monthly = windows ? win(windows.monthly) : null;
  const scoped = [
    ...(credits ? [credits] : []),
    ...(monthly ? [{ name: "Monthly", ...monthly }] : []),
  ];
  if (!rolling && !weekly && scoped.length === 0) {
    throw Object.assign(new Error("Go usage is unavailable for this account."), { unsupported: true });
  }
  // five_hour/seven_day follow the UsageWindow shape (utilization); scoped
  // entries keep the UsageScoped shape (percent) the panel reads.
  const asWindow = (w) => w ? { utilization: w.percent, resets_at: w.resets_at } : null;
  return { five_hour: asWindow(rolling), seven_day: asWindow(weekly), scoped };
}

// OpenCode Go usage for EVERY local key: the connected auth.json key plus the
// shell key file, so each subscription gets its own card distinguished by its
// masked fingerprint. Returns an array (possibly empty); refreshUsage flattens.
// Exported for unit tests.
export async function opencodeAccountUsage(acc, fresh, keysFile) {
  const keys = readOpencodeKeys(keysFile);
  if (!keys.length) return null;
  const seen = new Set();
  const entries = [];
  for (const apiKey of keys) {
    const keyHint = maskApiKey(apiKey);
    if (seen.has(keyHint)) continue;
    seen.add(keyHint);
    const entry = { provider: "opencode", label: acc.label, plan: "Go", keyHint, usage: null, error: null };
    try {
      entries.push({ ...entry, usage: await limitedUsage(credentialKey("opencode", apiKey), () => fetchOpencodeUsage(apiKey), { fresh }) });
    } catch (e) {
      if (e?.unsupported) continue;
      if (e?.status === 401 || e?.status === 403) {
        entries.push({ ...entry, error: `Go API key rejected - ${OPENCODE_SIGNIN_HINT}` });
        continue;
      }
      entries.push({ ...entry, error: String(e?.message || e) });
    }
  }
  return entries;
}

// Codex usage. A 401/403 from the usage endpoint means the token is expired
// or the account has no usable Codex entitlement (e.g. no Pro plan) - either
// way there is nothing useful to render, so hide the card instead of showing
// a bare "usage 401" row (mirrors the no-creds behavior above). When the
// endpoint is down or rate limited, the rate-limit windows Codex itself wrote
// to its newest session rollout stand in, if they are newer than the last
// sample from the endpoint. Exported for unit tests.
export async function codexAccountUsage(acc, fresh, { fetchUsage = fetchCodexUsage, now = Date.now } = {}) {
  if (!fs.existsSync(path.join(acc.dir, "auth.json"))) return null;
  let creds;
  try {
    creds = readCodexCreds(acc.dir);
  } catch {
    return null;
  }
  if (!creds?.accessToken) return null;
  if (isFreePlan(creds.plan)) return null;
  const entry = { provider: "codex", label: acc.label, email: creds.email, plan: creds.plan, usage: null, error: null };
  const fromRollouts = async (newerThan) => {
    const local = await codexRolloutLimits(acc.dir, now()).then((sample) => codexRolloutUsage(sample, now()), () => null);
    if (!local || local.usage.updatedAt <= newerThan) return null;
    const plan = entry.plan ?? local.plan ?? undefined;
    if (isFreePlan(plan)) return null;
    return { ...entry, plan, usage: { ...local.usage, stale: true, retryAt: null, source: "session" } };
  };
  try {
    const usage = await limitedUsage(credentialKey("codex", creds.accessToken, creds.accountId), () => fetchUsage(creds), { fresh });
    if (usage.stale) return (await fromRollouts(usage.updatedAt ?? 0)) ?? { ...entry, usage };
    return { ...entry, usage };
  } catch (e) {
    if (e?.status === 401 || e?.status === 403) return null;
    const local = await fromRollouts(0);
    if (local) return local;
    throw e;
  }
}

// Balances of agents that print them from a CLI subcommand (Kilo, Auggie),
// for each one installed here. A command that fails or reports nothing usable
// (signed out, no plan) leaves no card. Exported for unit tests.
export async function cliLimitUsage(fresh, { binaries = limitBinaries, run } = {}) {
  const found = await binaries();
  const entries = [];
  for (const item of CLI_LIMITS) {
    const binary = found.get(item.id);
    if (!binary) continue;
    try {
      const sample = await limitedUsage(`cli:${item.id}:${binary}`, () => runCliLimit(item, binary, run).then(({ plan, usage }) => ({ ...usage, accountPlan: plan })), { fresh });
      const { accountPlan, ...usage } = sample;
      entries.push({ provider: item.id, label: item.label, ...(accountPlan ? { plan: accountPlan } : {}), usage, error: null });
    } catch {
      /* not signed in, no plan, or not reporting: nothing to show */
    }
  }
  return entries;
}

// Fetch every account's usage from the provider APIs (in parallel) and cache it.
async function refreshUsage(fresh) {
  const accounts = discoverAccounts();
  const data = (
    await Promise.all([
      ...accounts.map(async (acc) => {
        try {
          if (acc.provider === "claude") return await claudeAccountUsage(acc, fresh);
          if (acc.provider === "opencode") return await opencodeAccountUsage(acc, fresh);
          if (acc.provider === "codex") return await codexAccountUsage(acc, fresh);
          return null;
        } catch (e) {
          return { provider: acc.provider, label: acc.label, usage: null, error: String(e.message || e) };
        }
      }),
      cliLimitUsage(fresh),
    ])
  ).flat().filter(Boolean);
  usageCache = { at: Date.now(), data, failed: data.some((a) => a.error || a.usage?.stale) };
  return data;
}

let usageScan = null;
function startScan(fresh = false) {
  usageScan = refreshUsage(fresh).finally(() => {
    usageScan = null;
  });
  return usageScan;
}

// Serve usage without ever blocking on the network once warm: a fresh cache is
// returned as-is, a stale one is returned immediately and refreshed in the
// background, and only a cold start (or a cache left far past its window) waits for the first fetch (sharing one
// in-flight scan). The cache is warmed at boot, so the menu is instant. `fresh`
// (the panel's refresh button) re-reads credentials, respecting provider cooldowns.
export function collectUsage({ fresh = false } = {}) {
  if (fresh || !usageCache.data) {
    return (usageScan ?? startScan(fresh)).catch(() => usageCache.data ?? Promise.reject(new Error("usage unavailable")));
  }
  const ttl = usageCache.failed ? USAGE_RETRY_MS : USAGE_FRESH_MS;
  const age = Date.now() - usageCache.at;
  if (age >= ttl && !usageScan) startScan().catch(() => undefined);
  // Far past its window (the agent pauses its background warm-up while nobody
  // reads usage): wait for the new reading rather than show a long-stale one.
  if (age >= USAGE_FRESH_MS * 2 && usageScan) return usageScan.catch(() => usageCache.data);
  return Promise.resolve(usageCache.data);
}

// One-shot Claude token repair behind an explicit Fix action. Running the CLI
// itself is the only safe refresh: minting tokens here would rotate the CLI's
// credentials out from under it. A minimal non-interactive prompt keeps the
// cost negligible, and the caller re-reads usage afterwards. `label` is the
// account's, as its card has it; only folders found here are ever used.
export async function fixClaudeToken(label, { run = execFile, accounts = discoverAccounts } = {}) {
  const account = accounts().find((acc) => acc.provider === "claude" && acc.label === label);
  if (!account) return { ok: false, error: "This account is no longer on this device." };
  // The CLI's own folder is the one it takes without being told.
  const { CLAUDE_CONFIG_DIR: _other, ...env } = process.env;
  if (path.resolve(account.dir) !== path.join(os.homedir(), ".claude")) env.CLAUDE_CONFIG_DIR = account.dir;
  return new Promise((resolve) => {
    run("claude", ["--print", "Reply with exactly: ok"], { timeout: 90000, maxBuffer: 1024 * 1024, env }, (error) => {
      if (error) return resolve({ ok: false, error: "Claude could not refresh the token. Run claude once in a terminal." });
      resolve({ ok: true });
    });
  });
}
