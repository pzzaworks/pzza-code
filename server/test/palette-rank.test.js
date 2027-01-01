import assert from "node:assert/strict";
import test from "node:test";
import { build } from "esbuild";

const built = await build({ entryPoints: [new URL("../../src/panels/paletteRank.ts", import.meta.url).pathname], bundle: true, write: false, format: "esm" });
const { rankPalette } = await import(`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString("base64")}`);

const row = (group, label, keywords, body) => ({ group, label, keywords, body });
const ITEMS = [
  row("sessions", "WebShop-api", "WebShop-api /Users/dev/web-shop"),
  row("actions", "New session", "create terminal"),
  row("actions", "Hide tile", "close keep running"),
  row("actions", "Terminate session", "close end kill"),
  row("actions", "Prompt: Review", "saved prompt agent", "Look at the worktree and close what is done."),
  row("actions", "Browse themes", "appearance color scheme"),
  row("actions", "Theme: Dark", "appearance color mode"),
  row("actions", "Settings: General", "preferences"),
  row("actions", "Settings: Help", "preferences"),
  row("actions", "Bots on Telegram", "connect phone chat"),
  row("actions", "Show bots", "schedule repeat"),
  row("help", "Theme", "docs guide"),
  row("help", "Worktrees", "docs guide git"),
];
const found = (query) => rankPalette(ITEMS, query).sort((a, b) => b.score - a.score).map(({ item }) => item.label);

test("words find rows, scattered letters do not", () => {
  assert.deepEqual(found("close"), ["Hide tile", "Terminate session", "Prompt: Review"]);
  assert.deepEqual(found("kill"), ["Terminate session"]);
  assert.deepEqual(found("theme"), ["Theme: Dark", "Browse themes", "Theme"]);
  assert.equal(found("settings")[0], "Settings: General");
});

test("every word counts, except the ones said out of habit", () => {
  assert.deepEqual(found("open help"), ["Settings: Help"]);
  assert.deepEqual(found("settings dark"), []);
  assert.deepEqual(found("dark theme"), ["Theme: Dark"]);
});

test("a name is found by its parts, in any case, and by its initials", () => {
  for (const query of ["webshop", "shop", "api", "WEB api"]) assert.equal(found(query)[0], "WebShop-api");
  assert.equal(found("ns")[0], "New session");
});

test("help pages and prompt texts come after things to do", () => {
  assert.deepEqual(found("worktree"), ["Worktrees", "Prompt: Review"]);
});

test("a place comes before the rows that only begin with its name", () => {
  for (const query of ["bots", "Bots", "open bots"]) assert.equal(found(query)[0], "Show bots");
  assert.equal(found("bots on")[0], "Bots on Telegram");
});

test("letters in order still help when no word matches", () => {
  assert.equal(found("nwsesion")[0], "New session");
  assert.deepEqual(found("zzz"), []);
});

test("the characters to mark are those of the label", () => {
  const marked = (query, label) => { const entry = rankPalette(ITEMS, query).find(({ item }) => item.label === label); return entry.positions.map((index) => label[index]).join(""); };
  assert.equal(marked("sess new", "New session"), "Newsess");
  assert.equal(marked("shop", "WebShop-api"), "Shop");
  assert.equal(marked("close", "Hide tile"), "");
});
