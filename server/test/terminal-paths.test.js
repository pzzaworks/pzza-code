import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";

async function load(entry, stubs = {}) {
  const built = await build({
    entryPoints: [entry], bundle: true, write: false, format: "esm", platform: "node", logLevel: "silent",
    plugins: [{ name: "stubs", setup(api) {
      api.onResolve({ filter: /.*/ }, ({ path }) => stubs[path] ? { path, namespace: "stub" } : undefined);
      api.onLoad({ filter: /.*/, namespace: "stub" }, ({ path }) => ({ contents: stubs[path] }));
    } }],
  });
  return import("data:text/javascript;base64," + Buffer.from(built.outputFiles[0].text).toString("base64"));
}
const { filePathsIn } = await load("src/terminal/filePaths.ts");
const paths = (text) => filePathsIn(text).map(({ path, line }) => line ? [path, line] : path);

test("paths are found with the line behind them", () => {
  for (const [text, expected] of [
    ["Read(src/grid/Canvas.tsx)", ["src/grid/Canvas.tsx"]],
    ["see src/app.ts:42, then ./lib/x.js:7:12.", [["src/app.ts", 42], ["./lib/x.js", 7]]],
    ["src/a.ts(12,5): error TS2339", [["src/a.ts", 12]]],
    ['  File "/srv/app/main.py", line 31, in run', [["/srv/app/main.py", 31]]],
    ["    at run (/srv/app/node_modules/x/index.js:10:3)", [["/srv/app/node_modules/x/index.js", 10]]],
    ["package.json:12 and package.json", [["package.json", 12]]],
    ["app/[slug]/page.tsx app/(docs)/[...path]/page.mdx", ["app/[slug]/page.tsx", "app/(docs)/[...path]/page.mdx"]],
    ["~/Masaüstü/çalışma/notlar.md", ["~/Masaüstü/çalışma/notlar.md"]],
    ["FOO=/etc/hosts PATH=a,/usr/bin", ["/etc/hosts", "/usr/bin"]],
    ["Wrote /tmp/report.html.", ["/tmp/report.html"]],
    ["../web/.env.example and .github/workflows/ci.yml", ["../web/.env.example", ".github/workflows/ci.yml"]],
    ["+++ b/src/new.ts", ["b/src/new.ts"]],
  ]) assert.deepEqual(paths(text), expected, text);
});

test("prose, addresses and numbers are no paths", () => {
  for (const text of ["and/or n/a 24/7", "1/2 3.5/4.2", "example.com/docs/page.html", "example.com:8080", "localhost:3000", "user@example.com", "https://example.com/a/b.html", "git@example.com:org/repo.git", "12:30:05", "v1.2.3", "a / b", "index.ts"]) {
    assert.deepEqual(paths(text), [], text);
  }
});

test("a very long row is read at once", () => {
  const started = performance.now();
  for (const text of ["a/".repeat(50_000), "[a".repeat(50_000), "(a)".repeat(30_000), "a.".repeat(50_000)]) filePathsIn(text);
  assert.ok(performance.now() - started < 1000);
});

const { openTerminalPath, projectFile } = await load("src/terminal/openPath.ts", {
  "@tauri-apps/api/core": "export const invoke = async (name, args) => { globalThis.opened.calls.push(['finder', args.path]); };",
  "../editorChanges": "export const confirmEditorDiscard = async () => globalThis.opened.discard;",
  "../grid/editorLine": "export const requestEditorLine = (...args) => globalThis.opened.calls.push(['line', ...args]);",
  "../serverApi": "export const fetchFileStat = (path, host) => globalThis.opened.stat(path, host); export const fetchCodeFiles = async (root) => ({ root, files: globalThis.opened.project });",
  "../state/store": "export const useStore = { getState: () => ({ tileCode: { t: globalThis.opened.editor }, openTileFile: (...args) => globalThis.opened.calls.push(['editor', ...args]) }) };",
  "../tauriEnv": "export const HAS_TAURI = true;",
  "../tileGit": "export const tileGitTarget = () => globalThis.opened.target;",
});
const disk = { "/work/shop/src/app.ts": "file", "/work/shop/src": "dir", "/work/shop/server/lib/db.js": "file", "/work/other/x.ts": "file" };
async function open(link, { host = "", editor, discard = true, finder, target = { folder: "/work/shop", host }, stat } = {}) {
  globalThis.opened = {
    calls: [], editor, discard, target, project: ["src/app.ts", "server/lib/db.js", "a/index.ts", "b/index.ts"],
    stat: stat ?? (async (path) => { if (!disk[path]) throw Object.assign(new Error("Not found"), { status: 404 }); return { path, type: disk[path] }; }),
  };
  await openTerminalPath("t", host || undefined, link, finder);
  return globalThis.opened.calls;
}

test("a file opens in the tile's editor at its line", async () => {
  const expected = [["editor", "t", "/work/shop", "/work/shop/src/app.ts"], ["line", "t", "/work/shop/src/app.ts", 42]];
  for (const path of ["src/app.ts", "./src/app.ts", "b/src/app.ts", "/work/shop/src/app.ts", "x/../src/app.ts"]) assert.deepEqual(await open({ path, line: 42 }), expected, path);
  assert.deepEqual(await open({ path: "src/app.ts", line: 42 }, { host: "dev@example.com" }), expected);
  // A tool run in server/ prints its own paths.
  assert.deepEqual(await open({ path: "lib/db.js" }), [["editor", "t", "/work/shop", "/work/shop/server/lib/db.js"]]);
  assert.deepEqual(await open({ path: "/work/other/x.ts" }), [["editor", "t", "/work/other", "/work/other/x.ts"]]);
  // The folder open in the editor stays when the file is in it.
  assert.deepEqual(await open({ path: "src/app.ts" }, { editor: { open: true, root: "/work/shop/src" } }), [["editor", "t", "/work/shop/src", "/work/shop/src/app.ts"]]);
});

test("folders and a Shift click go to Finder, another device's folders to the editor", async () => {
  assert.deepEqual(await open({ path: "/work/shop/src" }), [["finder", "/work/shop/src"]]);
  assert.deepEqual(await open({ path: "src/app.ts" }, { finder: true }), [["finder", "/work/shop/src/app.ts"]]);
  assert.deepEqual(await open({ path: "/work/shop/src" }, { host: "dev@example.com" }), [["editor", "t", "/work/shop/src", undefined]]);
  const refused = async () => { throw Object.assign(new Error("outside home"), { status: 403 }); };
  assert.deepEqual(await open({ path: "/tmp/report.html" }, { stat: refused }), [["finder", "/tmp/report.html"]]);
  await assert.rejects(open({ path: "/tmp/report.html" }, { stat: refused, host: "dev@example.com" }), /outside home/);
});

test("unsaved edits are kept and a missing or ambiguous file is said so", async () => {
  assert.deepEqual(await open({ path: "src/app.ts" }, { discard: false, editor: { open: true, root: "/work/shop", path: "/work/shop/b.ts" } }), []);
  await assert.rejects(open({ path: "index.ts", line: 3 }), /index\.ts was not found in \/work\/shop/);
  await assert.rejects(open({ path: "/work/none" }), /does not exist/);
  assert.equal(projectFile(["a/x.ts", "x.ts.bak"], "x.ts"), "a/x.ts");
  assert.equal(projectFile(["src/ui/a.ts"], "@/ui/a.ts"), "src/ui/a.ts");
});
