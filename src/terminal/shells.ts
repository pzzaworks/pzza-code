const SHELLS: ReadonlySet<string> = new Set(["zsh", "bash", "fish", "sh", "dash", "ksh", "mksh", "tcsh", "csh", "nu", "xonsh", "elvish", "login"]);

/** Whether a pane's foreground command ("-zsh", "/bin/bash") is a shell. */
export const isShellCommand = (command: string): boolean => SHELLS.has((command.toLowerCase().split("/").pop() ?? "").replace(/^-/, ""));
