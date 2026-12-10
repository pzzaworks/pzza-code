use std::collections::HashSet;
use std::net::TcpStream;
use std::process::Command;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use crate::sshmux;

// Port forwarding over the remote's multiplexed ssh master: scan the remote's
// listening TCP ports and keep a matching set of -L forwards. Console tracks the
// forwards it added itself in `active`, so it never fights over ports another
// manager owns.
// The set of ports console forwards itself. Held behind an Arc so the blocking
// ssh work can run on a worker thread (spawn_blocking) without borrowing the
// Tauri State, which keeps the window responsive while a device is unreachable.
#[derive(Default)]
pub struct ForwardState {
    active: Arc<Mutex<HashSet<u16>>>,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ForwardStatus {
    master_up: bool,
    remote: Vec<u16>,    // every listening port on the devbox
    wanted: Vec<u16>,    // remote ports minus skip / below min_port
    forwarded: Vec<u16>, // wanted ports reachable on localhost right now
}

// Whether a wanted port is already reachable on this Mac's loopback - either
// because we forwarded it, or because another ssh tunnel (a leftover master, a
// separate tool) already mirrors it. Either way the user can open it, so it
// counts as forwarded and we never fight to re-bind a port that is already up.
fn local_listening(port: u16) -> bool {
    TcpStream::connect_timeout(
        &([127, 0, 0, 1], port).into(),
        Duration::from_millis(120),
    )
    .is_ok()
}

// Hosts arrive from the webview; one starting with `-` would reach ssh as an option
// (e.g. -oProxyCommand=...). Same rule as the pane-mode ssh calls.
fn checked_host(host: &str) -> Result<(), String> {
    if crate::pane_mode::valid_host(host) {
        Ok(())
    } else {
        Err(format!("invalid host: {host}"))
    }
}

fn master_up(host: &str) -> bool {
    Command::new("ssh")
        .args(sshmux::control_args())
        .args(["-O", "check", host])
        .output()
        .map(|o| o.status.success())
        .unwrap_or(false)
}

// Bring the shared ssh master up if it is not already. Port forwarding rides
// this master, so rather than passively report "master down" when no tile to
// the host happens to be open, the forwarding panel opens the connection
// itself. Returns whether a master is up afterwards.
fn ensure_master(host: &str) -> bool {
    if master_up(host) {
        return true;
    }
    // `-N -f` backgrounds a session with no command; with ControlMaster=auto and
    // no existing master it becomes the master, and ControlPersist keeps it warm.
    let _ = Command::new("ssh")
        .args(sshmux::control_args())
        .args(["-o", "BatchMode=yes", "-N", "-f", host])
        .status();
    master_up(host)
}

// The devbox's listening TCP ports (IPv4 and IPv6), and the ones worth
// mirroring automatically: those the SSH user's own processes listen on (`ss
// -p` names a process only for them) and those a Docker or Podman container
// publishes (they show under root's docker-proxy). System daemons, such as
// containerd's stream port on a random loopback port, are never mirrored.
struct RemotePorts {
    all: Vec<u16>,
    eligible: Vec<u16>,
}

// Separates the `ss` listing from the container port lines in one ssh call.
const PORTS_SEPARATOR: &str = "--pzza-container-ports--";
// Marks a listing from `lsof` instead of `ss`: a macOS device has no `ss`.
const LSOF_MARKER: &str = "--pzza-lsof-ports--";
// Separates the lsof listing from `ps -axo pid=,comm=` (each pid's program path).
const PROGRAMS_MARKER: &str = "--pzza-programs--";

// Programs installed with macOS (ControlCenter's AirPlay receiver, rapportd)
// listen as the user too, but are never worth mirroring. Same rule as the
// agent's port list (server/lib/ports.js).
fn os_program(path: &str) -> bool {
    ["/System/", "/sbin/", "/usr/libexec/", "/usr/sbin/", "/Library/Apple/"]
        .iter()
        .any(|prefix| path.starts_with(prefix))
}

fn remote_ports(host: &str) -> RemotePorts {
    // Linux lists with `ss`; macOS with `lsof -F n`, one `n<address>` line per
    // socket. Without root, lsof on macOS shows only the SSH user's own
    // processes, the same set `ss -p` names a process for on Linux. A
    // non-interactive ssh session on macOS lacks Homebrew's PATH, so docker
    // (Docker Desktop, OrbStack) is looked up there too.
    // The container listing is best effort: most hosts have only one of docker
    // and podman (or neither), and the missing one exits 127. Without `|| true`
    // that becomes the script's exit status, ssh reports failure and the whole
    // listing is thrown away, so no port is ever forwarded. With it, only a
    // real ssh failure (exit 255) counts as an unreachable remote.
    let script = format!(
        "PATH=\"$PATH:/opt/homebrew/bin:/usr/local/bin\"; \
         if command -v ss >/dev/null 2>&1; then ss -tlnpH 2>/dev/null; \
         else echo {LSOF_MARKER}; lsof -nP -iTCP -sTCP:LISTEN -F pn 2>/dev/null; \
         echo {PROGRAMS_MARKER}; ps -axo pid=,comm= 2>/dev/null; fi; \
         echo {PORTS_SEPARATOR}; \
         {{ docker ps --format '{{{{.Ports}}}}'; podman ps --format '{{{{.Ports}}}}'; }} 2>/dev/null || true"
    );
    let out = Command::new("ssh")
        .args(sshmux::control_args())
        .args(["-o", "BatchMode=yes", host, &script])
        .output();
    match out {
        Ok(out) if out.status.success() => parse_remote_ports(&String::from_utf8_lossy(&out.stdout)),
        _ => RemotePorts { all: Vec::new(), eligible: Vec::new() },
    }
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

fn wanted_from(remote: &RemotePorts, skip: &[u16], min_port: u16) -> Vec<u16> {
    remote
        .eligible
        .iter()
        .copied()
        .filter(|p| *p >= min_port && !skip.contains(p))
        .collect()
}

fn do_forward(host: &str, port: u16) -> bool {
    Command::new("ssh")
        .args(sshmux::control_args())
        .args([
            "-O",
            "forward",
            "-L",
            &format!("{port}:127.0.0.1:{port}"),
            host,
        ])
        .output()
        .map(|o| o.status.success())
        .unwrap_or(false)
}

fn do_cancel(host: &str, port: u16) -> bool {
    Command::new("ssh")
        .args(sshmux::control_args())
        .args([
            "-O",
            "cancel",
            "-L",
            &format!("{port}:127.0.0.1:{port}"),
            host,
        ])
        .output()
        .map(|o| o.status.success())
        .unwrap_or(false)
}

fn status(active: &Mutex<HashSet<u16>>, host: &str, skip: &[u16], min_port: u16) -> ForwardStatus {
    let up = ensure_master(host);
    let remote = if up { remote_ports(host) } else { RemotePorts { all: Vec::new(), eligible: Vec::new() } };
    let wanted = wanted_from(&remote, skip, min_port);
    let remote = remote.all;
    // Report every wanted port that is actually reachable on localhost now,
    // whoever forwarded it - so the panel shows what the user can open, not just
    // what this process bound. Union with `active` covers the brief gap between
    // do_forward returning and the socket accepting connections.
    let active = active.lock().unwrap();
    let mut forwarded: Vec<u16> = wanted
        .iter()
        .copied()
        .filter(|&p| active.contains(&p) || local_listening(p))
        .collect();
    forwarded.sort_unstable();
    ForwardStatus {
        master_up: up,
        remote,
        wanted,
        forwarded,
    }
}

// Observe only: report the master state, the remote's listening ports, and what
// console is currently forwarding. Changes nothing.
// All three commands are async and run their blocking ssh on a worker thread.
// A synchronous command runs on the main thread, so a scan against a dropped
// device would freeze the whole window until ssh gave up; spawn_blocking keeps
// the window responsive and lets the device's panel fall back to its
// "unavailable" state and resume on its own once the connection returns.
#[tauri::command]
pub async fn forward_scan(
    state: tauri::State<'_, ForwardState>,
    host: String,
    skip: Vec<u16>,
    min_port: u16,
) -> Result<ForwardStatus, String> {
    checked_host(&host)?;
    let active = state.active.clone();
    tauri::async_runtime::spawn_blocking(move || status(&active, &host, &skip, min_port))
        .await
        .map_err(|error| error.to_string())
}

// Manually forward or cancel a single port.
#[tauri::command]
pub async fn forward_set(
    state: tauri::State<'_, ForwardState>,
    host: String,
    port: u16,
    enable: bool,
) -> Result<(), String> {
    checked_host(&host)?;
    let active = state.active.clone();
    tauri::async_runtime::spawn_blocking(move || {
        if enable {
            // Already reachable (another tunnel owns it): nothing to do, and not
            // ours to track for cancel. Success either way.
            if local_listening(port) {
                return Ok(());
            }
            if do_forward(&host, port) {
                active.lock().unwrap().insert(port);
                Ok(())
            } else {
                Err(format!("could not forward {port} (already bound locally?)"))
            }
        } else {
            do_cancel(&host, port);
            active.lock().unwrap().remove(&port);
            Ok(())
        }
    })
    .await
    .map_err(|error| error.to_string())?
}

// Cancel every forward console added on `host` without reopening its master.
// Used when the source device is disabled: it must not get a fresh connection
// only to be cleaned up, and `-O cancel` against a master that is already gone
// fails fast because its forwards died with it.
#[tauri::command]
pub async fn forward_release(
    state: tauri::State<'_, ForwardState>,
    host: String,
) -> Result<(), String> {
    checked_host(&host)?;
    let active = state.active.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let ports: Vec<u16> = active.lock().unwrap().drain().collect();
        for port in ports {
            do_cancel(&host, port);
        }
    })
    .await
    .map_err(|error| error.to_string())
}

// How many of the forwards console added are still reachable on this Mac's
// loopback, for the top bar's count. Local only: it never opens or touches an
// ssh connection, so it is cheap enough to poll while no forwarding view is
// open. A forward whose listener is gone (its master closed, the remote port
// stopped) is dropped from `active`, so the next reconcile adds it again
// instead of believing it still exists.
#[tauri::command]
pub async fn forward_live_count(state: tauri::State<'_, ForwardState>) -> Result<usize, String> {
    let active = state.active.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let ports: Vec<u16> = active.lock().unwrap().iter().copied().collect();
        // Probe without holding the lock: each check can take up to 120 ms.
        let gone: Vec<u16> = ports.into_iter().filter(|port| !local_listening(*port)).collect();
        let mut set = active.lock().unwrap();
        for port in gone {
            set.remove(&port);
        }
        set.len()
    })
    .await
    .map_err(|error| error.to_string())
}

// One auto-forward reconcile cycle: add every wanted port not yet forwarded,
// cancel every forwarded port the remote no longer listens on.
#[tauri::command]
pub async fn forward_reconcile(
    state: tauri::State<'_, ForwardState>,
    host: String,
    skip: Vec<u16>,
    min_port: u16,
) -> Result<ForwardStatus, String> {
    checked_host(&host)?;
    let active = state.active.clone();
    tauri::async_runtime::spawn_blocking(move || {
        if ensure_master(&host) {
            let remote = remote_ports(&host);
            let wanted = wanted_from(&remote, &skip, min_port);
            let current: Vec<u16> = active.lock().unwrap().iter().copied().collect();

            for p in &wanted {
                // Skip ports another tunnel already mirrors; only bind the missing ones.
                if !current.contains(p) && !local_listening(*p) && do_forward(&host, *p) {
                    active.lock().unwrap().insert(*p);
                }
            }
            for p in &current {
                if !wanted.contains(p) {
                    do_cancel(&host, *p);
                    active.lock().unwrap().remove(p);
                }
            }
        }
        status(&active, &host, &skip, min_port)
    })
    .await
    .map_err(|error| error.to_string())
}

#[cfg(test)]
mod tests {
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
