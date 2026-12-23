// The context window a conversation fills, for the session status bar's
// context meter. Only windows with a source are known; any other agent or
// model shows its context tokens without a window.
//
// - Codex records the window with every token count
//   (token_count info.model_context_window, codex-rs/protocol/src/protocol.rs).
// - Claude Code runs Claude models, whose windows are documented at
//   https://platform.claude.com/docs/en/build-with-claude/context-windows and
//   https://platform.claude.com/docs/en/models/overview (verified 2026-12-23).
//   Claude Code compacts a 1M model at its "auto" window of 400K tokens by
//   default; Opus 4.6 and Sonnet 4.6 run at 200K unless started as their [1m]
//   variant (https://code.claude.com/docs/en/model-config). The transcript
//   does not name the variant or a changed /autocompact window, so a context
//   already past the default window proves the larger one.

import { claudeRelease } from "./claude-models.js";

const K = 1000;
const M = 1000 * K;
// Claude Code's default auto-compact window for a model with a 1M window.
const CLAUDE_CODE_AUTO_WINDOW = 400 * K;

// model id -> [window in Claude Code by default, the largest window it can run].
const CLAUDE_WINDOWS = {
  "claude-fable-5-2": [M, M],
  "claude-mythos-5-2": [M, M],
  "claude-fable-5-1": [M, M],
  "claude-mythos-5-1": [M, M],
  "claude-fable-5": [M, M],
  "claude-mythos-5": [M, M],
  "claude-opus-5-6": [M, M],
  "claude-opus-5-5": [M, M],
  "claude-opus-5": [M, M],
  "claude-opus-4-8": [M, M],
  "claude-opus-4-7": [M, M],
  "claude-sonnet-5-6": [M, M],
  "claude-sonnet-5-5": [M, M],
  "claude-sonnet-5": [M, M],
  "claude-haiku-5-5": [M, M],
  // 1M only as the [1m] variant in Claude Code.
  "claude-opus-4-6": [200 * K, M],
  "claude-sonnet-4-6": [200 * K, M],
  "claude-opus-4-5": [200 * K, 200 * K],
  "claude-sonnet-4-5": [200 * K, 200 * K],
  "claude-haiku-4-5": [200 * K, 200 * K],
};
// A release not listed yet: every Claude model since 4.7 has a 1M window, so a
// newer one is assumed to as well, and says so (windowBasis "assumed").
const ASSUMED_1M_SINCE = claudeRelease("claude-opus-4-7").version;

// A transcript's model id, with an optional release date suffix
// ("claude-haiku-4-5-20251001") and long-context marker: its windows, and
// whether they are assumed rather than listed.
function claudeWindows(model) {
  if (typeof model !== "string") return null;
  const id = model.trim().toLowerCase().replace(/\[1m\]$/, "").replace(/-\d{8}$/, "");
  if (Object.hasOwn(CLAUDE_WINDOWS, id)) return { windows: CLAUDE_WINDOWS[id], assumed: false };
  const release = claudeRelease(id);
  return release && release.version >= ASSUMED_1M_SINCE ? { windows: [M, M], assumed: true } : null;
}

/**
 * { window, windowBasis } of a conversation's context: the window it fills
 * and where that number comes from ("agent-recorded", "auto-compact" for
 * Claude Code's default 400K compaction window, "documented", "long-context"
 * for a [1m] variant the context proved, or "assumed" for a release not listed
 * yet), or nulls.
 */
export function contextWindow(provider, model, context) {
  const tokens = context?.tokens ?? 0;
  if (provider === "codex") {
    return context?.window ? { window: context.window, windowBasis: "agent-recorded" } : { window: null, windowBasis: null };
  }
  if (provider !== "claude") return { window: null, windowBasis: null };
  const known = claudeWindows(model);
  if (!known) return { window: null, windowBasis: null };
  const [standard, largest] = known.windows;
  if (known.assumed) return { window: tokens <= CLAUDE_CODE_AUTO_WINDOW ? CLAUDE_CODE_AUTO_WINDOW : standard, windowBasis: "assumed" };
  if (standard === M) {
    return tokens <= CLAUDE_CODE_AUTO_WINDOW ? { window: CLAUDE_CODE_AUTO_WINDOW, windowBasis: "auto-compact" } : { window: M, windowBasis: "documented" };
  }
  if (tokens > standard && largest > standard) return { window: largest, windowBasis: "long-context" };
  return { window: standard, windowBasis: "documented" };
}

/** The context entry a session cost carries, or null when none was recorded. */
export function contextUsage(provider, model, context) {
  if (!context || !Number.isFinite(context.tokens) || context.tokens <= 0) return null;
  return { tokens: context.tokens, ...contextWindow(provider, model, context), at: context.at };
}
