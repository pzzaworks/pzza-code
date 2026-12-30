// Commands typed into a terminal whose shell may still be starting. Until the
// shell reads its input itself, the terminal keeps the typed line, and one
// longer than its limit (1024 bytes on macOS, 4096 on Linux) loses its end and
// the Enter after it: nothing runs. tmux refuses keys of about 16 KB anyway.
// So a long command goes into a private file on the device and the short line
// that reads it is typed instead. The file is gone before the command starts.
import { shQuote } from "./shell.js";

/** In bytes, with room to spare for what the shell's own startup may add. */
export const TYPED_LINE_MAX = 900;

export const fitsTypedLine = (command) => Buffer.byteLength(command) <= TYPED_LINE_MAX;

/**
 * type_file <target>: writes the command on its stdin to a file and types the
 * line that reads it. The script around it defines `t`, its tmux client. The
 * command stays in the pane's own shell, with its PATH, aliases and environment.
 */
export const TYPE_FILE_SH = `type_file() (
  umask 077
  dir=\${TMPDIR:-/tmp}; dir=\${dir%/}
  case $dir in /*) ;; *) dir=/tmp ;; esac
  case $dir in *[!A-Za-z0-9/._+-]*) dir=/tmp ;; esac
  file=$(mktemp "$dir/pzza-command.XXXXXX") || exit 1
  { printf '/bin/rm -f %s\\n' "$file"; cat; printf '\\n'; } > "$file" || { rm -f "$file"; exit 1; }
  case $(t show-options -gv default-shell 2>/dev/null) in */csh|*/tcsh|*/fish) read=source ;; *) read=. ;; esac
  t send-keys -t "$1" -l " $read $file" \\; send-keys -t "$1" Enter || { rm -f "$file"; exit 1; }
)`;

/** A script that types the command on its stdin into the tmux target $1; `options` are the client's own. */
export const typedFileScript = (options) => `t() { ${["tmux", ...options].map(shQuote).join(" ")} "$@"; }
${TYPE_FILE_SH}
type_file "$1"`;
