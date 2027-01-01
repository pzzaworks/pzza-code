import assert from "node:assert/strict";
import test from "node:test";
import { build } from "esbuild";

const built = await build({ entryPoints: [new URL("../../src/grid/changeOrder.ts", import.meta.url).pathname], bundle: true, write: false, format: "esm" });
const { changeGroups, changeKind } = await import(`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString("base64")}`);

test("tests and what tools wrote are told from code", () => {
  for (const path of ["src/app.ts", "README.md", "src/latest.cs", "src/contest/index.ts", "src/attest.go", "src/inspector.ts", "docs/testing.md", "src/Testimony.java", "data/map.json"]) assert.equal(changeKind(path), "code", path);
  for (const path of ["src/app.test.ts", "server/test/app.js", "pkg/user_test.go", "test_models.py", "src/UserServiceTest.java", "src/__tests__/a.tsx", "e2e/login.ts", "spec/user_spec.rb"]) assert.equal(changeKind(path), "tests", path);
  for (const path of ["package-lock.json", "src-tauri/Cargo.lock", "go.sum", "web/app.min.js", "src/__snapshots__/a.snap", "src/help/generated/page.ts", "api/user.pb.go"]) assert.equal(changeKind(path), "generated", path);
});

test("code comes first, and a conflict stays in front", () => {
  const file = (path, status = "modified") => ({ path, status });
  const groups = changeGroups([file("a.test.ts"), file("package-lock.json"), file("b.ts"), file("yarn.lock", "conflicted"), file("c.ts")]);
  assert.deepEqual(groups.map(({ kind, files }) => [kind, files.map(({ path }) => path)]), [["code", ["b.ts", "yarn.lock", "c.ts"]], ["tests", ["a.test.ts"]], ["generated", ["package-lock.json"]]]);
  assert.deepEqual(changeGroups([]), []);
});
