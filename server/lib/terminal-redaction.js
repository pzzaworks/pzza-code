// A path or a dotted, dashed name is many short parts, never one long random
// run: /Users/dev/project/src/session-handoff.js or a UUID. A long hex run
// (a key) still counts as one part.
const IDENTIFIER_PART_MAX = 24;
const identifierLike = value => value.split(/[\/_.-]+/).filter(Boolean).every(part => part.length <= IDENTIFIER_PART_MAX);

// More lines than the largest private key in use takes. A block whose end is
// not there (a cut off print, or just its first line in some code) hides this
// many, not all that follows; long random runs after it are still masked.
const PRIVATE_KEY_MAX_LINES = 250;

/**
 * Masks secrets in terminal text: private key blocks, lines that assign a
 * token, password or key, credentials in URLs, bearer and basic auth, known
 * token prefixes and long high-entropy runs. `keepIdentifiers` spares runs
 * that read as paths or UUIDs from the entropy rule, for text a
 * reader needs them in (a session handoff); everything else still applies.
 */
export function redactTerminalOutput(text, { keepIdentifiers = false } = {}) {
  let redacted = false;
  let privateKey = 0;
  const mask = () => { redacted = true; return "[REDACTED]"; };
  const lines = text.split("\n").map(line => {
    if (/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(line)) privateKey = PRIVATE_KEY_MAX_LINES;
    if (privateKey) { privateKey = /-----END [A-Z ]*PRIVATE KEY-----/.test(line) ? 0 : privateKey - 1; return mask(); }
    if (/\b(?:[A-Za-z0-9_]*(?:token|password|passwd|secret|credential|api[_-]?key|access[_-]?key|private[_-]?key)[A-Za-z0-9_]*)["']?\s*[:=]\s*\S/i.test(line) || /\b(?:authorization|proxy-authorization)\s*:\s*\S/i.test(line)) return mask();
    return line.replace(/\b(?:https?:\/\/)[^\s/@]+@/gi, match => match.slice(0, match.indexOf("://") + 3) + mask() + "@")
      .replace(/(\w+:\/\/)[^\s/@:]+:[^\s/@]*@/g, (_, scheme) => scheme + mask() + "@")
      .replace(/\b(?:Bearer|Basic)\s+\S+/gi, mask)
      .replace(/(?:gh[pousr]_|github_pat_|sk-|xox[baprs]-)[A-Za-z0-9_-]{16,}|\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, mask)
      .replace(/[A-Za-z0-9_+\/-]{32,}={0,2}/g, value => {
        if (keepIdentifiers && identifierLike(value)) return value;
        const counts = new Map();
        for (const character of value) counts.set(character, (counts.get(character) ?? 0) + 1);
        const entropy = [...counts.values()].reduce((total, count) => { const p = count / value.length; return total - p * Math.log2(p); }, 0);
        return entropy > 3.5 ? mask() : value;
      });
  });
  return { text: lines.join("\n"), redacted };
}
