// The notes of a release, as its What's new window tells them: the stories
// written for it (src/whatsNew/releases.ts), then its smaller things, from
// there or from its commit. Fails when there is nothing to say about it.
//
//   node scripts/release-notes.mjs 0.3.29
import { releaseLog } from "./release-log.mjs";
import { WRITTEN } from "../src/whatsNew/releases.ts";

const version = process.argv[2];
const written = WRITTEN.find((item) => item.version === version);
const logged = releaseLog(200).find((item) => item.version === version);
const small = written?.small?.map(([, text]) => text) ?? logged?.changes ?? [];
const stories = (written?.stories ?? []).map(({ title, text }) => `### ${title}\n\n${text}`);
if (!stories.length && !small.length) {
  console.error(`Nothing is known about ${version}. Commit it with a subject that ends in "for version ${version}" and a list of what changed.`);
  process.exit(1);
}
const list = small.map((line) => `- ${line}`).join("\n");
console.log([...stories, ...(small.length ? [stories.length ? `### Smaller things\n\n${list}` : list] : [])].join("\n\n"));
