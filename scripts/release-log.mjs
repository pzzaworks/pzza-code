// What every release brought, read from its commit: a release is one commit
// whose subject ends in "for version X" and whose body lists the changes. The
// app carries the newest ones (vite.config.ts), so its What's new window always
// has something to say, and release-notes.mjs writes the published notes from them.
import { execFileSync } from "node:child_process";

const VERSION = /\bversion (\d+\.\d+\.\d+)\b/;
// Work on the tests says nothing to whoever uses the app.
const INTERNAL = /\btests?$/i;

/** @param {string} text commits as subject, unit separator, body, unit separator, date, record separator */
export function readReleaseLog(text) {
  const seen = new Set();
  return text.split("\x1e").flatMap((commit) => {
    const [subject = "", body = "", date = ""] = commit.trim().split("\x1f");
    const version = VERSION.exec(subject)?.[1];
    if (!version || seen.has(version)) return [];
    seen.add(version);
    const title = subject.replace(/,?\s+for version \S+$/, "").replace(/^Prepare version \S+ with (\w)/, (_, first) => first.toUpperCase());
    const changes = body.split(/\n(?=- )/).map((line) => line.replace(/^- /, "").replace(/\s+/g, " ").trim()).filter((line) => line && !INTERNAL.test(line));
    return [{ version, date, title, changes }];
  });
}

/** The newest releases of this checkout; none where there is no Git history. */
export function releaseLog(limit = 12) {
  try {
    const text = execFileSync("git", ["log", "-n", "200", "--date=short", "--format=%s%x1f%b%x1f%ad%x1e"], { cwd: new URL("..", import.meta.url), encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 8 * 1024 * 1024 });
    return readReleaseLog(text).slice(0, limit);
  } catch { return []; }
}
