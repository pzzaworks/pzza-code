// Commands for another device. ssh hands them to the login shell of its user,
// which may be bash, zsh, fish or csh, and those agree on little more than
// plain words and a quoted text without quotes, backslashes, `!` and line
// breaks. So a script travels as such a text and sh runs it.

const quote = (value) => `'${String(value).replace(/'/g, `'\\''`)}'`;

// A command over SSH is not a login shell, so on a Mac its PATH has neither
// Homebrew's folder (tmux, git, node) nor the one Docker links itself into.
export const MORE_PATH = 'PATH="$PATH:/opt/homebrew/bin:/usr/local/bin"';

/**
 * The remote command that runs a POSIX sh `script` with `args` as $1, $2, ...
 * under any login shell. `login` reads the device's sh profile first;
 * `morePath: false` is for a script that looks for its own runtime, in its own order.
 */
export function remoteShell(script, args = [], { login = false, morePath = true } = {}) {
  const text = `set --${args.map((arg) => ` ${quote(arg)}`).join("")}\n${morePath ? `${MORE_PATH}\n` : ""}${script}`
    .replace(/[\\'!\n]/g, (char) => `\\0${char.charCodeAt(0).toString(8).padStart(3, "0")}`);
  return `sh -${login ? "l" : ""}c 'eval "$(printf %b "$1")"' sh '${text}'`;
}
