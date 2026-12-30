import { WRITTEN, type IconName, type Story, type Written } from "./releases";
import { compareVersions } from "./versions";

// Everything there is to say about every release: the stories written for it
// (releases.ts) and then the smaller things, which come from its commit when
// nobody wrote them. It is a lot of text, so it loads only when it is shown.

export { compareVersions };
export interface Change { text: string; icon?: IconName }
export interface Release { version: string; date?: string; title: string; stories: readonly Story[]; changes: readonly Change[] }
interface PageOf { version: string; date?: string; title: string }
export type Page = (PageOf & { kind: "story"; story: Story }) | (PageOf & { kind: "changes"; changes: readonly Change[] });

/** Every release there is something to say about, newest first. */
export function mergeReleases(written: readonly Written[], logged: typeof __RELEASE_LOG__): Release[] {
  const own = new Map(written.map((item) => [item.version, item]));
  const commits = new Map(logged.map((item) => [item.version, item]));
  return [...new Set([...own.keys(), ...commits.keys()])].sort((a, b) => compareVersions(b, a)).map((version) => {
    const text = own.get(version);
    const commit = commits.get(version);
    return {
      version, date: text?.date ?? commit?.date, stories: text?.stories ?? [],
      changes: text?.small?.map(([icon, line]) => ({ icon, text: line })) ?? commit?.changes.map((line) => ({ text: line })) ?? [],
      title: text?.stories.length ? "Smaller things" : text ? "In this version" : commit?.title ?? "In this version",
    };
  });
}

/** What came after the version last seen, up to the one that runs. */
export const releasesSince = (seen: string, current: string, releases: readonly Release[] = mergeReleases(WRITTEN, __RELEASE_LOG__)): Release[] =>
  releases.filter(({ version }) => compareVersions(version, current) <= 0 && compareVersions(version, seen) > 0);

export const pagesOf = (releases: readonly Release[]): Page[] => releases.flatMap(({ version, date, title, stories, changes }) => [
  ...stories.map((story) => ({ kind: "story" as const, version, date, title: story.title, story })),
  ...(changes.length ? [{ kind: "changes" as const, version, date, title, changes }] : []),
]);

/** What a release is about, in one line. */
export const headlineOf = ({ stories, changes, title }: Release): string => stories[0]?.title ?? (title === "In this version" ? changes[0]?.text : undefined) ?? title;
/** The line of a page a search found it by. */
export const lineFor = (page: Page, wanted: string): string => (page.kind === "changes" ? page.changes.find(({ text }) => text.toLowerCase().includes(wanted))?.text : undefined) ?? page.title;
/** Everything a page says, for the search. */
export const wordsOf = (page: Page): string => [page.version, page.title, page.kind === "story" ? page.story.text : page.changes.map(({ text }) => text).join("\n")].join("\n").toLowerCase();
