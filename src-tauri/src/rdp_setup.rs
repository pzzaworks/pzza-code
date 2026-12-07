// What a device needs before its desktop can open, and the one-step setup of
// GNOME Remote Login on it. The probe runs as the SSH user and never asks for
// a password. The setup needs root: with passwordless sudo it runs over the
// same SSH connection, otherwise it opens in Terminal, where sudo asks there.
// Both scripts are fixed text; the only value passed in is the validated
// Remote Login account name.
use std::collections::HashMap;

use crate::rdp::{failure, ssh_base, ssh_command, validate_options, RdpFailure, RdpOptions, RemoteLogin};

const PROBE: &str = include_str!("rdp_probe.sh");
const REMOTE_LOGIN_SETUP: &str = include_str!("rdp_remote_login.sh");
const SETUP_READY: &str = "PZZA_REMOTE_LOGIN_READY";

#[derive(Default, Debug)]
struct Probe {
    os: String,
    sudo: bool,
    gdm: bool,
    grdctl: bool,
    package_manager: String,
    // `grdctl --system status` fields, present when the SSH user may read them.
    grd: Option<HashMap<String, String>>,
    active: bool,
    locked: bool,
}

// grdctl prints "(null)" or "(empty)" for a value that was never set.
fn is_set(value: &str) -> bool {
    !value.is_empty() && value != "(null)" && value != "(empty)"
}

fn parse_probe(text: &str) -> Probe {
    let mut probe = Probe::default();
    let mut inside = false;
    for line in text.lines() {
        if inside {
            if line == "PZZA_GRD_END" {
                inside = false;
            } else if let Some((key, value)) = line.trim_start().split_once(':') {
                // Credentials keep their exact spelling apart from the separator's space.
                let value = value.strip_prefix(' ').unwrap_or(value);
                let value = if key == "Username" || key == "Password" { value } else { value.trim() };
                probe.grd.get_or_insert_with(HashMap::new).insert(key.to_string(), value.to_string());
            }
            continue;
        }
        if line == "PZZA_GRD_BEGIN" {
            inside = true;
            probe.grd.get_or_insert_with(HashMap::new);
            continue;
        }
        let (key, value) = line.split_once(' ').unwrap_or((line, ""));
        let value = value.trim();
        match key {
            "PZZA_OS" => probe.os = value.to_string(),
            "PZZA_SUDO" => probe.sudo = value == "yes",
            "PZZA_GDM" => probe.gdm = value == "yes",
            "PZZA_GRDCTL" => probe.grdctl = value == "yes",
            "PZZA_PM" => probe.package_manager = value.to_string(),
            "PZZA_ACTIVE" => probe.active = value == "active",
            "PZZA_LOCKED" => probe.locked = value == "(true,)",
            _ => {}
        }
    }
    probe
}

impl Probe {
    // Remote Login as the device reports it, when it is enabled, has an
    // account and its service runs.
    fn remote_login(&self) -> Option<RemoteLogin> {
        let grd = self.grd.as_ref()?;
        let field = |key: &str| grd.get(key).map(String::as_str).unwrap_or("");
        if field("Status") != "enabled" || !self.active || !is_set(field("Username")) || !is_set(field("Password")) {
            return None;
        }
        Some(RemoteLogin {
            port: field("Port").parse().unwrap_or(0),
            user: field("Username").to_string(),
            password: field("Password").to_string(),
            fingerprint: field("TLS fingerprint").replace(':', ""),
        })
    }

    // A login the launch would accept too (port, fingerprint, clean values), so
    // Settings never reports Ready for one the launch then refuses.
    fn usable_login(&self) -> Option<RemoteLogin> {
        self.remote_login().filter(|login| login.validate().is_ok())
    }

    fn desktop(&self) -> DeviceDesktop {
        let (state, reason) = if self.os != "Linux" {
            ("unsupported", "notLinux")
        } else if !self.gdm {
            ("unsupported", "noGdm")
        } else if !self.grdctl {
            if self.package_manager == "apt" || self.package_manager == "dnf" {
                ("setup", "notInstalled")
            } else {
                ("unsupported", "noPackageManager")
            }
        } else if self.grd.is_none() {
            ("setup", "notReadable")
        } else if self.usable_login().is_none() {
            ("setup", "notConfigured")
        } else {
            ("ready", "ready")
        };
        DeviceDesktop {
            state,
            reason,
            port: self.usable_login().map(|login| login.port),
            passwordless_sudo: self.sudo,
        }
    }
}

fn run_probe(opts: &RdpOptions, mode: &str) -> Result<Probe, RdpFailure> {
    let script = format!("mode={mode}\n{PROBE}");
    let output = ssh_command(opts, "timeout 30s sh -s", script.as_bytes()).map_err(|_| failure("RDP_SSH_FAILED"))?;
    if !output.status.success() {
        return Err(failure(if output.status.code() == Some(255) { "RDP_SSH_FAILED" } else { "RDP_CHECK_FAILED" }));
    }
    Ok(parse_probe(&String::from_utf8_lossy(&output.stdout)))
}

/// Remote Login with its credentials and whether the physical desktop is
/// locked, read through the trusted SSH connection for a launch.
pub(crate) fn remote_login_state(opts: &RdpOptions) -> Result<(Option<RemoteLogin>, bool), RdpFailure> {
    let probe = run_probe(opts, "login")?;
    Ok((probe.remote_login(), probe.locked))
}

#[derive(serde::Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DeviceDesktop {
    // ready | setup (PzzaCode can set it up) | unsupported
    state: &'static str,
    reason: &'static str,
    port: Option<u16>,
    passwordless_sudo: bool,
}

/// Whether the device's Remote Login is ready, can be set up, or cannot be.
/// Credentials never leave the device for this check.
#[tauri::command]
pub async fn rdp_device_status(opts: RdpOptions) -> Result<DeviceDesktop, RdpFailure> {
    tauri::async_runtime::spawn_blocking(move || {
        validate_options(&opts)?;
        Ok(run_probe(&opts, "status")?.desktop())
    })
    .await
    .map_err(|_| failure("RDP_TASK_FAILED"))?
}

#[derive(serde::Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct DeviceSetup {
    // done: finished over SSH | terminal: continues in Terminal
    outcome: &'static str,
}

/// Sets up Remote Login on the device. Without passwordless sudo (or when
/// `terminal` asks for it) the setup opens in Terminal, where its progress
/// shows and sudo asks for the device password; the app picks up the result
/// by checking again.
#[tauri::command]
pub async fn rdp_device_setup(opts: RdpOptions, terminal: bool) -> Result<DeviceSetup, RdpFailure> {
    tauri::async_runtime::spawn_blocking(move || {
        validate_options(&opts)?;
        if !terminal && run_probe(&opts, "status")?.sudo {
            let command = format!("timeout 900s sudo -n sh -s -- {}", opts.user);
            let output = ssh_command(&opts, &command, REMOTE_LOGIN_SETUP.as_bytes()).map_err(|_| failure("RDP_SSH_FAILED"))?;
            match output.status.code() {
                Some(255) => return Err(failure("RDP_SSH_FAILED")),
                // The script exits 3 when the device cannot run Remote Login at all.
                Some(3) => return Err(failure("RDP_DEVICE_UNSUPPORTED")),
                _ => {}
            }
            if !output.status.success() || !String::from_utf8_lossy(&output.stdout).contains(SETUP_READY) {
                return Err(failure("RDP_DEVICE_SETUP_FAILED"));
            }
            return Ok(DeviceSetup { outcome: "done" });
        }
        open_setup_in_terminal(&opts)?;
        Ok(DeviceSetup { outcome: "terminal" })
    })
    .await
    .map_err(|_| failure("RDP_TASK_FAILED"))?
}

fn sh_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\\''"))
}

// Standard base64, so the setup script travels inside one quoted argument.
fn base64(bytes: &[u8]) -> String {
    const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let n = (u32::from(chunk[0]) << 16)
            | (u32::from(*chunk.get(1).unwrap_or(&0)) << 8)
            | u32::from(*chunk.get(2).unwrap_or(&0));
        for (index, shift) in [18, 12, 6, 0].into_iter().enumerate() {
            if index <= chunk.len() {
                out.push(ALPHABET[((n >> shift) & 63) as usize] as char);
            } else {
                out.push('=');
            }
        }
    }
    out
}

// The Terminal script: one interactive SSH session that decodes the setup on
// the device and runs it through sudo, which prompts on the session's tty.
fn terminal_script(opts: &RdpOptions) -> String {
    let mut options = ssh_base(opts.port, &opts.identity);
    // The user types the sudo password here, so drop the "-o BatchMode=yes" pair.
    if let Some(index) = options.iter().position(|arg| arg == "BatchMode=yes") {
        options.drain(index.saturating_sub(1)..=index);
    }
    let ssh = ["ssh".to_string(), "-t".to_string()]
        .into_iter()
        .chain(options.iter().map(|arg| sh_quote(arg)))
        .collect::<Vec<_>>()
        .join(" ");
    let remote = format!(
        "printf %s {} | base64 -d | sudo -p '[sudo] password for %u on %H: ' sh -s -- {}",
        base64(REMOTE_LOGIN_SETUP.as_bytes()),
        opts.user,
    );
    format!(
        "#!/bin/bash\n\
         clear\n\
         echo {intro}\n\
         echo 'Enter your password for the device when sudo asks.'\n\
         {ssh} -- {host} {remote}\n\
         status=$?\n\
         echo\n\
         if [ $status -eq 0 ]; then echo 'Done. Return to PzzaCode: it picks this up on its own.'; \
         else echo \"Setup did not finish (exit $status). Return to PzzaCode to try again.\"; fi\n",
        intro = sh_quote(&format!("Setting up Remote Login on {} for PzzaCode.", opts.host)),
        host = sh_quote(&opts.host),
        remote = sh_quote(&remote),
    )
}

#[cfg(target_os = "macos")]
fn open_setup_in_terminal(opts: &RdpOptions) -> Result<(), RdpFailure> {
    crate::setup::open_in_terminal("remote-login-setup.command", &terminal_script(opts))
        .map_err(|_| failure("RDP_DEVICE_SETUP_FAILED"))
}

#[cfg(not(target_os = "macos"))]
fn open_setup_in_terminal(_opts: &RdpOptions) -> Result<(), RdpFailure> {
    Err(failure("RDP_DEVICE_SETUP_FAILED"))
}

#[cfg(test)]
mod tests {
    use super::*;

    const READY: &str = "PZZA_OS Linux\nPZZA_SUDO no\nPZZA_GDM yes\nPZZA_GRDCTL yes\nPZZA_PM apt\n\
PZZA_GRD_BEGIN\nOverall:\n\tUnit status: active\nRDP:\n\tStatus: enabled\n\tPort: 3389\n\
\tTLS fingerprint: ab:ab:ab:ab:ab:ab:ab:ab:ab:ab:ab:ab:ab:ab:ab:ab:ab:ab:ab:ab:ab:ab:ab:ab:ab:ab:ab:ab:ab:ab:ab:ab\n\tUsername: remote-account\n\tPassword:  two spaces kept \nPZZA_GRD_END\n\
PZZA_ACTIVE active\nPZZA_LOCKED (true,)\n";

    #[test]
    fn a_configured_remote_login_is_read_exactly() {
        let probe = parse_probe(READY);
        let login = probe.remote_login().unwrap();
        assert_eq!(login.port, 3389);
        assert_eq!(login.user, "remote-account");
        assert_eq!(login.password, " two spaces kept ");
        assert_eq!(login.fingerprint, "ab".repeat(32));
        assert!(probe.locked);
        assert_eq!(probe.desktop().state, "ready");
        assert_eq!(probe.desktop().port, Some(3389));
    }

    #[test]
    fn unset_credentials_are_never_a_login() {
        for unset in ["(null)", "(empty)", ""] {
            let text = READY.replace(" two spaces kept ", unset);
            let probe = parse_probe(&text);
            assert!(probe.remote_login().is_none(), "{unset:?} is not a password");
            assert_eq!(probe.desktop().reason, "notConfigured");
        }
        // Enabled without a usable certificate: the launch would refuse it, so it is not Ready.
        let no_cert = parse_probe(&READY.replace("ab:ab:ab:ab:ab:ab:ab:ab:ab:ab:ab:ab:ab:ab:ab:ab:ab:ab:ab:ab:ab:ab:ab:ab:ab:ab:ab:ab:ab:ab:ab:ab", "(null)"));
        assert!(no_cert.remote_login().is_some());
        assert_eq!(no_cert.desktop().reason, "notConfigured");
        let stopped = parse_probe(&READY.replace("PZZA_ACTIVE active", "PZZA_ACTIVE inactive"));
        assert_eq!(stopped.desktop().reason, "notConfigured");
    }

    #[test]
    fn each_missing_piece_has_its_own_reason() {
        let without = |from: &str, to: &str| parse_probe(&READY.replace(from, to)).desktop();
        assert_eq!(without("PZZA_OS Linux", "PZZA_OS Darwin").reason, "notLinux");
        assert_eq!(without("PZZA_GDM yes", "PZZA_GDM no").reason, "noGdm");
        assert_eq!(without("PZZA_GRDCTL yes", "PZZA_GRDCTL no").state, "setup");
        assert_eq!(
            parse_probe(&READY.replace("PZZA_GRDCTL yes", "PZZA_GRDCTL no").replace("PZZA_PM apt", "PZZA_PM none")).desktop().reason,
            "noPackageManager"
        );
        let unreadable = READY.split("PZZA_GRD_BEGIN").next().unwrap().to_string() + "PZZA_ACTIVE active\n";
        assert_eq!(parse_probe(&unreadable).desktop().reason, "notReadable");
        assert!(parse_probe(&READY.replace("PZZA_SUDO no", "PZZA_SUDO yes")).desktop().passwordless_sudo);
    }

    #[test]
    fn base64_matches_the_standard_encoding() {
        assert_eq!(base64(b""), "");
        assert_eq!(base64(b"f"), "Zg==");
        assert_eq!(base64(b"fo"), "Zm8=");
        assert_eq!(base64(b"foo"), "Zm9v");
        assert_eq!(base64(b"foobar"), "Zm9vYmFy");
    }

    #[test]
    fn the_terminal_script_quotes_the_host_and_keeps_strict_host_keys() {
        let opts = RdpOptions {
            host: "user@it's-a-host".into(),
            port: Some(2222),
            identity: Some("/Users/me/.ssh/my key".into()),
            user: "pzzacode".into(),
            keychain_service: "pzzacode-rdp-test".into(),
        };
        let script = terminal_script(&opts);
        assert!(script.contains("'user@it'\\''s-a-host'"));
        assert!(script.contains("'StrictHostKeyChecking=yes'"));
        assert!(!script.contains("BatchMode"));
        assert!(!script.contains("'-o' '-o'"));
        assert!(script.contains("'/Users/me/.ssh/my key'"));
        assert!(script.contains("'-p' '2222'"));
    }
}
