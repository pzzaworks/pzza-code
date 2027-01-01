// App-owned ssh connection multiplexing.
//
// Every ssh the app runs to a device - tile shells (built in the frontend),
// tmux scans, and the port-forward control commands - shares one real master
// connection through the control socket below. Two things fall out of that:
//
//  1. The app never depends on the user having ControlMaster in ~/.ssh/config.
//     A command-line `-o` overrides the user's config, so the app manages its
//     own master regardless of what is (or is not) configured.
//  2. Opening several tiles at once reuses a single connection instead of
//     firing a burst of independent ssh connections, each of which would have
//     to re-resolve the host - an mDNS storm that could fail with
//     "connect to host ...: Undefined error: 0".
//
// The RDP tunnel deliberately opts out (ControlMaster=no): it needs its own
// dedicated connection on a private local port.
//
// The frontend tile spawns (src/connection.ts) must use the SAME ControlPath
// string, or they would not share this master. Keep the two in sync.

// `%C` hashes local host + remote host + port + user, so every ssh with the
// same target lands on the same short, unique socket name (well under macOS's
// 104-char unix-socket limit).
pub const CONTROL_PATH: &str = "~/.ssh/pzza-mux-%C";
const CONTROL_PERSIST: &str = "120"; // keep the master warm 2 min after last use

// Bound the initial TCP/SSH handshake so a command to an unreachable device
// fails in seconds instead of blocking on the OS default (~75s+). This only
// caps opening a fresh connection; an established master is unaffected, and a
// silently dropped master is still caught by the ServerAlive probes below.
const CONNECT_TIMEOUT: &str = "8";

// ssh options that put a connection on the shared master. Safe to pass to
// `ssh -O check|forward|cancel` too: those only read ControlPath.
pub fn control_args() -> Vec<String> {
    vec![
        "-o".into(),
        "ControlMaster=auto".into(),
        "-o".into(),
        format!("ControlPath={CONTROL_PATH}"),
        "-o".into(),
        format!("ControlPersist={CONTROL_PERSIST}"),
        "-o".into(),
        format!("ConnectTimeout={CONNECT_TIMEOUT}"),
        "-o".into(),
        "ServerAliveInterval=30".into(),
        "-o".into(),
        "ServerAliveCountMax=3".into(),
    ]
}

// As in server/lib/remote-shell.js: a Mac's Homebrew folder, which a command over SSH lacks.
const MORE_PATH: &str = "PATH=\"$PATH:/opt/homebrew/bin:/usr/local/bin\"";

// One command that runs a POSIX sh script on a device whatever the login shell
// of its user is. The same form as server/lib/remote-shell.js, which says why.
pub fn remote_shell(script: &str) -> String {
    let script = format!("{MORE_PATH}\n{script}");
    let mut text = String::with_capacity(script.len());
    for character in script.chars() {
        match character {
            '\\' | '\'' | '!' | '\n' => text.push_str(&format!("\\0{:03o}", character as u32)),
            other => text.push(other),
        }
    }
    format!("sh -c 'eval \"$(printf %b \"$1\")\"' sh '{text}'")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_remote_script_runs_under_any_login_shell() {
        let script = "for word in \"it's\" 'a\\b' 'c!d'; do\n  printf '%s\\n' \"$word\"\ndone";
        let command = remote_shell(script);
        for shell in ["/bin/sh", "/bin/zsh", "/bin/csh", "/bin/tcsh"] {
            if !std::path::Path::new(shell).exists() {
                continue;
            }
            let output = std::process::Command::new(shell).args(["-c", &command]).output().unwrap();
            assert_eq!(String::from_utf8_lossy(&output.stdout), "it's\na\\b\nc!d\n", "{shell}");
        }
    }

    #[test]
    fn a_remote_script_finds_homebrew_programs() {
        let output = std::process::Command::new("/bin/sh")
            .args(["-c", &remote_shell("printf %s \"$PATH\"")])
            .env("PATH", "/usr/bin:/bin")
            .output()
            .unwrap();
        assert_eq!(String::from_utf8_lossy(&output.stdout), "/usr/bin:/bin:/opt/homebrew/bin:/usr/local/bin");
    }

    // A missing ConnectTimeout is what froze the window on a dropped device:
    // ssh to an unreachable host blocks on the OS default (~75s+). Keep the
    // bound in place so a forward/tmux scan can never hang unboundedly again.
    #[test]
    fn control_args_bound_the_connect() {
        let args = control_args();
        assert!(
            args.iter().any(|a| a.starts_with("ConnectTimeout=")),
            "control_args must set a ConnectTimeout: {args:?}"
        );
    }
}
