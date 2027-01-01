import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

let dir, page;
before(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "pzza-page-address-"));
  const outfile = path.join(dir, "pageAddress.mjs");
  await build({ entryPoints: [fileURLToPath(new URL("../../src/grid/pageAddress.ts", import.meta.url))], outfile, bundle: true, format: "esm", platform: "node", logLevel: "silent" });
  page = await import(pathToFileURL(outfile).href);
});
after(() => rm(dir, { recursive: true, force: true }));

test("the address field takes a port, a path of the shown page or an address", () => {
  const current = "http://localhost:5173/notes";
  for (const [typed, address] of [
    ["3000", "http://localhost:3000/"], [" 3000/a?b=1 ", "http://localhost:3000/a?b=1"], ["/settings", "http://localhost:5173/settings"],
    ["localhost:8080/x", "http://localhost:8080/x"], ["http://127.0.0.1:4000", "http://127.0.0.1:4000/"], ["[::1]:4000", "http://[::1]:4000/"],
    ["example.com", "https://example.com/"], ["docs.example.com/a?b=1", "https://docs.example.com/a?b=1"], ["http://example.com", "https://example.com/"], ["https://localhost:3000", "https://localhost:3000/"],
    ["192.168.1.5:8080", "http://192.168.1.5:8080/"], ["printer.local", "http://printer.local/"], ["studio:3000", "http://studio:3000/"],
  ]) assert.equal(page.pageAddress(typed, current), address, typed);
});

test("nothing but a web page opens", () => {
  for (const typed of ["", "notes", "two words", "//example.com/a", "/\\example.com", "javascript:alert(1)", "data:text/html,a", "file:///etc/hosts", "tauri://localhost/", "user:secret@localhost:3000", "https://user:secret@example.com", "99999"]) {
    assert.equal(page.pageAddress(typed, "http://localhost:5173/"), null, typed);
  }
  assert.equal(page.pageAddress("/settings", ""), null);
  for (const saved of [undefined, 5, "", "file:///etc/hosts", "tauri://localhost/", `http://localhost/${"a".repeat(2048)}`]) assert.equal(page.webPage(saved), null);
});

test("an address reads without what goes without saying, and the editor is not open behind a page", () => {
  assert.equal(page.shortAddress("http://localhost:5173/"), "localhost:5173");
  assert.equal(page.shortAddress("http://localhost:5173/notes?tag=a"), "localhost:5173/notes?tag=a");
  assert.equal(page.shortAddress("https://example.com/"), "example.com");
  assert.equal(page.shortAddress("https://localhost:3000/"), "https://localhost:3000", "what is not the usual way is said");
  assert.deepEqual(["http://localhost:5173/", "http://[::1]:80/", "https://example.com/", "http://localhost.example.com/"].map(page.onThisDevice), [true, true, false, false]);
  assert.equal(page.pagePort("http://localhost/"), 80);
  assert.deepEqual([undefined, { open: false }, { open: true }, { open: true, page: "" }, { open: true, page: "http://localhost:1/" }].map(page.editorOpen), [false, false, true, false, false]);
});
