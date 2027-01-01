import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";

globalThis.localStorage ??= { getItem: () => null, setItem() {}, removeItem() {} };
globalThis.window ??= new EventTarget();
const built = await build({ entryPoints: ["src/tasks/taskChain.ts"], bundle: true, write: false, format: "esm", platform: "node", logLevel: "silent", loader: { ".css": "empty", ".svg": "empty", ".png": "empty" } });
const { stepInstruction, chainSteps } = await import(`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString("base64")}`);

const LIST = "Add a search box:\r\n- above the list  \n- keeps its text\n\n\tconst box = 1;\n";
const KEPT = "Add a search box:\n- above the list\n- keeps its text\n\n\tconst box = 1;";

test("a step is told the task in the lines it was written in", () => {
  const task = { prompt: LIST, base: "main" };
  assert.equal(stepInstruction(task, [{ role: "write" }], 0), KEPT);
  const plan = stepInstruction(task, [{ role: "plan" }], 0);
  assert.ok(plan.startsWith(`Plan this task without changing any code yet:\n\n${KEPT}\n\nWrite the plan`), plan);
  assert.equal(stepInstruction(task, [{ role: "custom", custom: "Check:\n1. names\n2. tests" }], 0), `Check:\n1. names\n2. tests\n\nThis step is part of this task:\n\n${KEPT}`);
  assert.equal(chainSteps(task, [{ role: "custom", custom: " a\r\nb ", agent: { id: "claude", mode: "default" } }])[0].custom, "a\nb");
});

test("a task of one line stays one line, whatever it holds", () => {
  assert.equal(stepInstruction({ prompt: "Fix $& and $1", base: "main" }, [{ role: "custom", custom: "Look twice." }], 0), "Look twice. This step is part of this task: Fix $& and $1");
  assert.ok(!stepInstruction({ prompt: "Fix it.", base: "main" }, [{ role: "write" }, { role: "review" }], 1, "So far: 1 file changed.").includes("\n"));
});

test("a long task is shortened, never the words around it", () => {
  for (const prompt of ["word ".repeat(1500), "line\n".repeat(1500)]) {
    for (const role of ["plan", "review", "custom", "write"]) {
      const text = stepInstruction({ prompt, base: "main" }, [{ role, custom: "Look.\nTwice." }], 0);
      assert.ok(text.length <= 4000 && text.length > 3900 && text.includes("…"), `${role} ${text.length}`);
      if (role === "plan") assert.ok(text.endsWith("then stop."));
    }
  }
});
