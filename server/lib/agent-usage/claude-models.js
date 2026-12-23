// Reads the family and version out of a Claude model id, so a release the
// local tables do not list yet can fall back to what is known.

const RELEASE = /^claude-([a-z]+)-(\d{1,2})(?:-(\d{1,2}))?$/;

/** { family, version } of a bare id such as "claude-opus-5-6", or null. */
export function claudeRelease(id) {
  const match = RELEASE.exec(id);
  return match ? { family: match[1], version: Number(match[2]) * 100 + Number(match[3] ?? 0) } : null;
}

/** The newest of `listed` ids that is an older release of `id`'s family, or null. */
export function previousClaudeRelease(id, listed) {
  const release = claudeRelease(id);
  if (!release) return null;
  let best = null;
  for (const name of listed) {
    const other = claudeRelease(name);
    if (!other || other.family !== release.family || other.version >= release.version) continue;
    if (!best || other.version > best.version) best = { name, version: other.version };
  }
  return best?.name ?? null;
}
