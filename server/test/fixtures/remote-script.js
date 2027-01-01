// What a test needs to look into the commands remote-shell.js makes.
import { writeFile } from "node:fs/promises";
import path from "node:path";

/** The sh script inside a remote command, with a `set -- <arguments>` line before it. */
export const remoteScript = (command) => command.slice(command.indexOf("' sh '") + 6, -1)
  .replace(/\\0([0-7]{3})/g, (_, code) => String.fromCharCode(Number.parseInt(code, 8)));

/** Puts an sh in `bin` whose `test` sees only files under $HOME, so programs of the test machine stay out of a search. */
export const writeIsolatedSh = (bin) => writeFile(path.join(bin, "sh"), `#!/bin/sh
script='test() { case "$2" in "$HOME"/*) [ "$@" ] ;; *) return 1 ;; esac; }; '$2
shift 2
exec /bin/sh -c "$script" "$@"
`, { mode: 0o700 });
