//! The ssh side of port forwarding: the shared master connection, the forwards
//! on it, and one long-lived session on it that lists the source device's
//! listening ports. Every command here is bounded, so an unreachable device can
//! never hold the keeper up for good.

use std::collections::{BTreeSet, HashSet};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpStream;
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError};
use std::sync::Arc;
use std::time::{Duration, Instant};

use super::keeper::{Link, Listing, Refusal};
use crate::sshmux;

/// `ssh -O` and `lsof` only talk to this machine.
const LOCAL_LIMIT: Duration = Duration::from_secs(5);
/// A new connection: ConnectTimeout (sshmux) plus signing in.
const CONNECT_LIMIT: Duration = Duration::from_secs(15);
/// How long the device has to start answering before the connection is doubted.
const ANSWER_LIMIT: Duration = Duration::from_secs(8);

struct Finished {
    ok: bool,
    text: String,
}

fn collect(pipe: Option<impl Read + Send + 'static>) -> Receiver<String> {
    let (sender, receiver) = mpsc::channel();
    if let Some(mut pipe) = pipe {
        std::thread::spawn(move || {
            let mut bytes = Vec::new();
            let _ = pipe.read_to_end(&mut bytes);
            let _ = sender.send(String::from_utf8_lossy(&bytes).into_owned());
        });
    }
    receiver
}

/// Runs a command to its end, or ends it after `limit` (None). The output is
/// waited for only briefly: a process it left behind may hold the pipes open.
fn run(command: &mut Command, limit: Duration) -> Option<Finished> {
    let mut child = command.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn().ok()?;
    let outputs = [collect(child.stdout.take()), collect(child.stderr.take())];
    let deadline = Instant::now() + limit;
    let mut pause = Duration::from_millis(2);
    let ok = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status.success(),
            Ok(None) if Instant::now() < deadline => {
                std::thread::sleep(pause);
                pause = (pause * 2).min(Duration::from_millis(50));
            }
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    };
    let text = outputs.iter().filter_map(|output| output.recv_timeout(Duration::from_millis(300)).ok()).collect();
    Some(Finished { ok, text })
}

/// The process id in "Master running (pid=1234)"; 0 when it is not given.
fn master_pid(text: &str) -> u32 {
    let digits = text.split_once("pid=").map_or("", |(_, rest)| rest);
    let end = digits.find(|c: char| !c.is_ascii_digit()).unwrap_or(digits.len());
    digits[..end].parse().unwrap_or(0)
}

/// Whether the device turned this Mac away, which trying again does not fix.
fn sign_in_refused(text: &str) -> bool {
    ["Permission denied", "Host key verification failed", "Too many authentication failures"]
        .iter()
        .any(|reason| text.contains(reason))
}

/// The device's listening TCP ports (IPv4 and IPv6), and the ones worth
/// mirroring automatically: those the SSH user's own processes listen on (`ss
/// -p` names a process only for them) and those a Docker or Podman container
/// publishes (they show under root's docker-proxy). System daemons, such as
/// containerd's stream port on a random loopback port, are never mirrored.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct RemotePorts {
    pub all: Vec<u16>,
    pub eligible: Vec<u16>,
}

// Separates the `ss` listing from the container port lines in one answer.
const PORTS_SEPARATOR: &str = "--pzza-container-ports--";
// Marks a listing from `lsof` instead of `ss`: a macOS device has no `ss`.
const LSOF_MARKER: &str = "--pzza-lsof-ports--";
// Separates the lsof listing from `ps -axo pid=,comm=` (each pid's program path).
const PROGRAMS_MARKER: &str = "--pzza-programs--";
// The first and last line of an answer. The first is sent before anything is
// looked up, so a busy device is told apart from a dead connection.
const ANSWER_BEGIN: &str = "--pzza-ports-begin--";
const ANSWER_END: &str = "--pzza-ports-end--";

// Programs installed with macOS (ControlCenter's AirPlay receiver, rapportd)
// listen as the user too, but are never worth mirroring. Same rule as the
// agent's port list (server/lib/ports.js).
fn os_program(path: &str) -> bool {
    ["/System/", "/sbin/", "/usr/libexec/", "/usr/sbin/", "/Library/Apple/"]
        .iter()
        .any(|prefix| path.starts_with(prefix))
}

/// The remote loop behind a watch: one listing per line it reads, so a check
/// costs a line each way on a session that is already open, and it ends with
/// its input when the app or the connection goes away.
///
/// Linux lists with `ss`; macOS with `lsof -F n`, one `n<address>` line per
/// socket. Without root, lsof on macOS shows only the SSH user's own processes,
/// the same set `ss -p` names a process for on Linux. A non-interactive ssh
/// session on macOS lacks Homebrew's PATH, so docker (Docker Desktop, OrbStack)
/// is looked up there too. Containers and program names can only matter when
/// the sockets changed, so they are looked up then and for two more rounds (a
/// container is listed shortly after its port opens). Each container lookup is
/// ended after 3 seconds: an unresponsive daemon must not look like a dead
/// connection. It runs under `sh` whatever the login shell is, so the script
/// itself must not contain a single quote, and its redirection is inside it:
/// csh has no `2>`.
fn watch_script() -> String {
    format!(
        "exec sh -c 'exec 2>/dev/null; PATH=\"$PATH:/opt/homebrew/bin:/usr/local/bin\"; \
         bounded() {{ \"$@\" & job=$!; (sleep 3; kill \"$job\") >/dev/null 2>&1 & guard=$!; wait \"$job\"; kill \"$guard\"; }}; \
         seen=; settle=0; programs=; containers=; \
         while read -r go; do {{ \
         echo {ANSWER_BEGIN}; \
         if command -v ss >/dev/null; then now=$(ss -tlnpH); \
         else now=$(echo {LSOF_MARKER}; lsof -nP -iTCP -sTCP:LISTEN -F pn); fi; \
         [ \"$now\" = \"$seen\" ] || {{ seen=$now; settle=3; }}; \
         if [ \"$settle\" -gt 0 ]; then settle=$((settle - 1)); \
         command -v ss >/dev/null || programs=$(echo {PROGRAMS_MARKER}; ps -axo pid=,comm=); \
         containers=$(bounded docker ps --format \"{{{{.Ports}}}}\"; bounded podman ps --format \"{{{{.Ports}}}}\"); fi; \
         printf \"%s\\n\" \"$now\" \"$programs\" {PORTS_SEPARATOR} \"$containers\" {ANSWER_END}; \
         }} </dev/null; done'"
    )
}

fn port_after_colon(address: &str) -> Option<u16> {
    address.rfind(':').and_then(|index| address[index + 1..].trim().parse::<u16>().ok())
}

fn parse_remote_ports(text: &str) -> RemotePorts {
    let (listing, containers) = text.split_once(PORTS_SEPARATOR).unwrap_or((text, ""));
    let mut all = Vec::new();
    let mut eligible = Vec::new();
    if let Some((_, lsof)) = listing.split_once(LSOF_MARKER) {
        let (sockets, programs) = lsof.split_once(PROGRAMS_MARKER).unwrap_or((lsof, ""));
        let system_pids: HashSet<&str> = programs
            .lines()
            .filter_map(|line| line.trim_start().split_once(' '))
            .filter(|(_, path)| os_program(path.trim_start()))
            .map(|(pid, _)| pid)
            .collect();
        // `lsof -F pn`: a "p<pid>" line, then one "n<address>" line per socket
        // of that process. Every one is the user's own; macOS programs are not mirrored.
        let mut system = false;
        let mut own = HashSet::new();
        for line in sockets.lines() {
            if let Some(pid) = line.strip_prefix('p') {
                system = system_pids.contains(pid.trim());
                continue;
            }
            let Some(port) = line.strip_prefix('n').and_then(port_after_colon) else { continue };
            all.push(port);
            if !system {
                own.insert(port);
            }
        }
        eligible.extend(own);
    } else {
        for line in listing.lines() {
            // State, Recv-Q, Send-Q, local address, peer address, then the process (own processes only).
            let Some(port) = line.split_whitespace().nth(3).and_then(port_after_colon) else { continue };
            all.push(port);
            if line.contains("users:((") {
                eligible.push(port);
            }
        }
    }
    // Lines like "0.0.0.0:5432->5432/tcp, :::5432->5432/tcp": the host side of each mapping.
    for mapping in containers.split([',', '\n']) {
        if let Some((host_side, _)) = mapping.split_once("->") {
            if let Some(port) = port_after_colon(host_side) {
                if all.contains(&port) {
                    eligible.push(port);
                }
            }
        }
    }
    for ports in [&mut all, &mut eligible] {
        ports.sort_unstable();
        ports.dedup();
    }
    RemotePorts { all, eligible }
}

/// The open listing session. It also holds the master open: ssh closes an idle
/// one after ControlPersist, and a forward alone does not count as use.
struct Watch {
    child: Child,
    stdin: ChildStdin,
    lines: Receiver<String>,
    /// Set before this side ends the session, whose end is then no news.
    dismissed: Arc<AtomicBool>,
    /// The answer being read, None while nothing is asked.
    answer: Option<String>,
}

impl Watch {
    fn start(host: &str, on_drop: impl FnOnce() + Send + 'static) -> Option<Self> {
        let mut child = Command::new("ssh")
            .args(sshmux::control_args())
            .args(["-o", "BatchMode=yes", "-T", host, &watch_script()])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .ok()?;
        let (Some(stdin), Some(stdout)) = (child.stdin.take(), child.stdout.take()) else {
            let _ = child.kill();
            let _ = child.wait();
            return None;
        };
        let dismissed = Arc::new(AtomicBool::new(false));
        let (sender, lines) = mpsc::channel();
        let quiet = dismissed.clone();
        std::thread::spawn(move || {
            let mut reader = BufReader::new(stdout);
            let mut line = Vec::new();
            while reader.read_until(b'\n', &mut line).is_ok_and(|read| read > 0) {
                if sender.send(String::from_utf8_lossy(&line).trim_end().to_owned()).is_err() {
                    break;
                }
                line.clear();
            }
            drop(sender);
            if !quiet.load(Ordering::Acquire) {
                on_drop();
            }
        });
        Some(Self { child, stdin, lines, dismissed, answer: None })
    }

    fn list(&mut self) -> Listing {
        if self.answer.is_none() {
            if self.stdin.write_all(b"\n").and_then(|()| self.stdin.flush()).is_err() {
                return Listing::Closed;
            }
            self.answer = Some(String::new());
        }
        let deadline = Instant::now() + ANSWER_LIMIT;
        let mut heard = false;
        loop {
            match self.lines.recv_timeout(deadline.saturating_duration_since(Instant::now())) {
                Ok(line) if line == ANSWER_END => {
                    return Listing::Ports(parse_remote_ports(&self.answer.take().unwrap_or_default()));
                }
                Ok(line) => {
                    heard = true;
                    if let Some(answer) = self.answer.as_mut().filter(|_| line != ANSWER_BEGIN) {
                        answer.push_str(&line);
                        answer.push('\n');
                    }
                }
                Err(RecvTimeoutError::Timeout) => return if heard { Listing::Slow } else { Listing::Silent },
                Err(RecvTimeoutError::Disconnected) => return Listing::Closed,
            }
        }
    }
}

impl Drop for Watch {
    fn drop(&mut self) {
        self.dismissed.store(true, Ordering::Release);
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

/// One source device, reached over the app's shared ssh connection.
pub struct SshLink {
    host: String,
    watch: Option<Watch>,
    on_drop: Arc<dyn Fn() + Send + Sync>,
}

impl SshLink {
    /// `on_drop` runs when the open session ends on its own: the connection
    /// closed, and with it the forwards.
    pub fn new(host: String, on_drop: Arc<dyn Fn() + Send + Sync>) -> Self {
        Self { host, watch: None, on_drop }
    }

    /// Asks the master, a local process, over its control socket.
    fn control(&self, request: &[&str]) -> Option<Finished> {
        run(Command::new("ssh").args(sshmux::control_args()).arg("-O").args(request).arg(&self.host), LOCAL_LIMIT)
    }
}

fn forward_spec(port: u16) -> String {
    format!("{port}:127.0.0.1:{port}")
}

impl Link for SshLink {
    fn master(&mut self) -> Option<u32> {
        self.control(&["check"]).filter(|check| check.ok).map(|check| master_pid(&check.text))
    }

    // `-N -f` backgrounds a connection with no command; with ControlMaster=auto
    // and no existing master it becomes the master.
    fn open(&mut self) -> Result<u32, Refusal> {
        let opened = run(
            Command::new("ssh").args(sshmux::control_args()).args(["-o", "BatchMode=yes", "-N", "-f", &self.host]),
            CONNECT_LIMIT,
        );
        self.master().ok_or(match opened {
            Some(opened) if sign_in_refused(&opened.text) => Refusal::SignIn,
            _ => Refusal::Unreachable,
        })
    }

    fn mirrored(&mut self, master: u32) -> BTreeSet<u16> {
        if master == 0 {
            return BTreeSet::new();
        }
        run(Command::new("lsof").args(["-nP", "-a", "-p", &master.to_string(), "-iTCP@127.0.0.1", "-sTCP:LISTEN", "-Fn"]), LOCAL_LIMIT)
            .map(|listing| listing.text.lines().filter_map(|line| line.strip_prefix('n').and_then(port_after_colon)).collect())
            .unwrap_or_default()
    }

    fn list(&mut self) -> Listing {
        if self.watch.is_none() {
            let on_drop = self.on_drop.clone();
            self.watch = Watch::start(&self.host, move || on_drop());
        }
        self.watch.as_mut().map_or(Listing::Closed, Watch::list)
    }

    fn hang_up(&mut self) {
        self.watch = None;
    }

    // The first value given for an ssh option wins, so this one shares nothing.
    fn reachable(&mut self) -> bool {
        run(
            Command::new("ssh")
                .args(["-o", "ControlMaster=no", "-o", "ControlPath=none", "-o", "ClearAllForwardings=yes"])
                .args(sshmux::control_args())
                .args(["-o", "BatchMode=yes", "-T", &self.host, "true"]),
            CONNECT_LIMIT,
        )
        .is_some_and(|probe| probe.ok)
    }

    fn retire(&mut self) {
        self.control(&["stop"]);
    }

    fn forward(&mut self, port: u16) -> bool {
        self.control(&["forward", "-L", &forward_spec(port)]).is_some_and(|added| added.ok)
    }

    fn cancel(&mut self, port: u16) {
        self.control(&["cancel", "-L", &forward_spec(port)]);
    }

    fn answers(&mut self, port: u16) -> bool {
        TcpStream::connect_timeout(&([127, 0, 0, 1], port).into(), Duration::from_millis(120)).is_ok()
    }
}

#[cfg(test)]
mod tests {
    use super::super::keeper::wanted_from;
    use super::*;

    #[test]
    fn only_own_and_container_ports_are_eligible() {
        let text = "\
LISTEN 0 4096 127.0.0.1:37181 0.0.0.0:*
LISTEN 0 511 0.0.0.0:3000 0.0.0.0:* users:((\"node\",pid=4242,fd=21))
LISTEN 0 511 [::]:3000 [::]:* users:((\"node\",pid=4242,fd=22))
LISTEN 0 4096 0.0.0.0:5432 0.0.0.0:*
LISTEN 0 4096 [::]:5432 [::]:*
LISTEN 0 128 0.0.0.0:22 0.0.0.0:*
--pzza-container-ports--
0.0.0.0:5432->5432/tcp, :::5432->5432/tcp
0.0.0.0:9999->80/tcp
";
        let ports = parse_remote_ports(text);
        assert_eq!(ports.all, vec![22, 3000, 5432, 37181]);
        // 9999 is published but nothing listens on it, so it is not mirrored either.
        assert_eq!(ports.eligible, vec![3000, 5432]);
        assert_eq!(wanted_from(&ports, &[22, 5190], 1024), vec![3000, 5432]);
    }

    #[test]
    fn a_macos_lsof_listing_is_read_like_own_processes() {
        let text = "\
--pzza-lsof-ports--
p714
f9
n*:7000
p733
f11
n*:62674
p4242
f21
n127.0.0.1:5173
f22
n[::1]:5173
p4343
f9
n*:8787
--pzza-programs--
  714 /System/Library/CoreServices/ControlCenter.app/Contents/MacOS/ControlCenter
  733 /usr/libexec/rapportd
 4242 /opt/homebrew/bin/node
 4343 /Users/dev/project/target/debug/api server
--pzza-container-ports--
";
        let ports = parse_remote_ports(text);
        assert_eq!(ports.all, vec![5173, 7000, 8787, 62674]);
        // ControlCenter (AirPlay) and rapportd are macOS's own: listed, never mirrored.
        assert_eq!(ports.eligible, vec![5173, 8787]);
        assert_eq!(wanted_from(&ports, &[22, 5190], 1024), vec![5173, 8787]);
    }

    #[test]
    fn a_listing_without_containers_still_parses() {
        let ports = parse_remote_ports("LISTEN 0 5 127.0.0.1:8080 0.0.0.0:* users:((\"python3\",pid=1,fd=3))\n");
        assert_eq!(ports.all, vec![8080]);
        assert_eq!(ports.eligible, vec![8080]);
    }
}
