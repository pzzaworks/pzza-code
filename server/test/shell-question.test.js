import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";

const built = await build({ entryPoints: ["src/terminal/shellQuestion.ts"], bundle: true, write: false, format: "esm", platform: "node", logLevel: "silent" });
const { shellQuestion } = await import(`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString("base64")}`);

test("the questions of common command-line programs are recognized", () => {
  for (const line of [
    "Password:", "[sudo] password for dev:", "dev@example.com's password:", "Enter passphrase for key '/Users/dev/.ssh/id_ed25519':", "Password for 'https://dev@example.com':",
    "Are you sure you want to continue connecting (yes/no/[fingerprint])?", "Do you want to continue? [Y/n]", "Overwrite? (y/N)", "Ok to proceed? (y)", "Proceed (Y/n)?", "Stage this hunk [y,n,q,a,d,e,?]? (y/n)",
    "Press any key to continue . . .", "Press ENTER to continue", "Press RETURN/ENTER to continue or any other key to abort:", "? Project name:", "? Use TypeScript? (Y/n)",
  ]) assert.equal(shellQuestion(["before", line, "", "  "]), line, line);
});

test("output that waits for nobody is no question", () => {
  for (const line of [
    "", "dev@macbook web-shop %", "$", "GET /login 200 in 12ms", "  press h + enter to show help", "Invalid password: too short", "password: accepted for dev", "Compiled (y/n) in 200ms",
    "ready - started server on http://localhost:3000", "Use Ctrl+C to quit", "error: what happened?", "? src/new-file.ts",
  ]) assert.equal(shellQuestion(["Password:", line || "done", ""]), null, line);
  assert.equal(shellQuestion([]), null);
});

test("a long question keeps its end and loses control characters", () => {
  const question = shellQuestion([`${"x".repeat(300)} \x1b[y/N]`]);
  assert.equal(question.length, 160);
  assert.ok(question.startsWith("…") && question.endsWith("[y/N]"));
});
