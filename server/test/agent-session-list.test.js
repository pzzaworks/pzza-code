import assert from "node:assert/strict";
import test from "node:test";
import { build } from "esbuild";

const built = await build({ entryPoints: [new URL("../../src/grid/agentSessionList.ts", import.meta.url).pathname], bundle: true, write: false, format: "esm" });
const { shownRange, withPage } = await import(`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString("base64")}`);

const rows = (from, to) => Array.from({ length: to - from }, (_, index) => ({ agent: "claude", id: `s${from + index}` }));

test("a page added at the end keeps the place of the first row", () => {
  const first = withPage({ rows: [], base: 0 }, rows(0, 150), 0, false);
  const both = withPage(first, rows(150, 227), 150, true);
  assert.equal(both.base, 0);
  assert.equal(both.rows.length, 227);
  // A row that moved meanwhile is not listed twice.
  assert.equal(withPage(both, rows(220, 230), 227, true).rows.length, 230);
  assert.deepEqual(withPage(both, rows(227, 240), 227, false), { rows: rows(227, 240), base: 227 });
});

test("the range never passes the total", () => {
  assert.equal(shownRange(0, 150, 227), "1-150");
  assert.equal(shownRange(150, 150, 227), "151-227");
  assert.equal(shownRange(150, 0, 0), "1-1");
});
