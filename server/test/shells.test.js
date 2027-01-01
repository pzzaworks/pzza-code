import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";

const built = await build({ entryPoints: ["src/terminal/shells.ts"], bundle: true, write: false, format: "esm", platform: "node", logLevel: "silent" });
const { isShellCommand } = await import(`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString("base64")}`);

test("a shell is known however its pane names it", () => {
  for (const command of ["zsh", "-zsh", "/bin/bash", "-bash", "fish", "login"]) assert.equal(isShellCommand(command), true, command);
  for (const command of ["claude", "node", "zshy", "", "ssh"]) assert.equal(isShellCommand(command), false, command);
});
