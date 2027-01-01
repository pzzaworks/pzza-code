// The order to read a change in: what was written first, the tests that go
// with it next, and last what a tool wrote (lock files, snapshots, bundles),
// which is long and rarely worth reading.

export type ChangeKind = "code" | "tests" | "generated";

export interface ChangeGroup<T> { kind: ChangeKind; files: T[] }

const LOCK_FILES = new Set([
  "package-lock.json", "npm-shrinkwrap.json", "yarn.lock", "pnpm-lock.yaml", "bun.lock", "bun.lockb", "deno.lock", "cargo.lock", "go.sum",
  "poetry.lock", "uv.lock", "pdm.lock", "pipfile.lock", "gemfile.lock", "composer.lock", "flake.lock", "podfile.lock", "package.resolved", "pubspec.lock", "mix.lock",
]);
const GENERATED_FILE = /\.(min\.(js|css|mjs)|map|snap|tsbuildinfo|pbxproj)$|[._]generated\.|[._]pb\.(go|ts|js)$|_pb2(_grpc)?\.pyi?$|\.g\.dart$/;
const GENERATED_FOLDER = new Set(["generated", "__generated__", "__snapshots__", "node_modules"]);
const TEST_FILE = /[._-](test|tests|spec|e2e|cy)\.[^.]+$|^test_.*\.py$|_test\.[^.]+$/;
// Java, Kotlin, C# and Swift name the class: UserServiceTest.java. Case matters, so "latest.cs" is none.
const TEST_CLASS = /(Test|Tests|Spec)\.(java|kt|cs|swift|scala|groovy|php)$/;
const TEST_FOLDER = new Set(["test", "tests", "__tests__", "__mocks__", "spec", "e2e", "testdata", "fixtures"]);

export function changeKind(path: string): ChangeKind {
  const parts = path.split("/");
  const name = parts.pop() ?? "";
  const lower = name.toLowerCase();
  const folders = parts.map((part) => part.toLowerCase());
  if (LOCK_FILES.has(lower) || GENERATED_FILE.test(lower) || folders.some((folder) => GENERATED_FOLDER.has(folder))) return "generated";
  if (TEST_FILE.test(lower) || TEST_CLASS.test(name) || folders.some((folder) => TEST_FOLDER.has(folder))) return "tests";
  return "code";
}

/** The files in reading order, in groups that hold at least one. A conflict stays in front, wherever it is. */
export function changeGroups<T extends { path: string; status: string }>(files: readonly T[]): ChangeGroup<T>[] {
  const groups: ChangeGroup<T>[] = [{ kind: "code", files: [] }, { kind: "tests", files: [] }, { kind: "generated", files: [] }];
  for (const file of files) {
    const kind = file.status === "conflicted" ? "code" : changeKind(file.path);
    groups.find((group) => group.kind === kind)?.files.push(file);
  }
  return groups.filter((group) => group.files.length);
}

/** The file a change opens on: the first one in reading order. */
export const firstToRead = <T extends { path: string; status: string }>(files: readonly T[]): T | undefined => changeGroups(files)[0]?.files[0];
