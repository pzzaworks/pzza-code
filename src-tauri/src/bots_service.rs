// Bots keep their schedule while PzzaCode is closed. A small per-user launchd
// job, there only while a bot has something planned, runs this same signed
// executable without a window:
//
//   - While the app is open its device agent runs the bots, and the job waits
//     on a file lock the app holds (a blocked call, no polling).
//   - The lock goes with the app however it ends, a crash included. The job
//     then starts server/lib/bots-service.js, which works through what is due
//     and says when it is needed again; until then no process of it runs.
//   - An app that opens tells the job to end. launchd starts it again and it
//     waits on the lock once more, from the installed version's file.
//
// Both sides keep the same bots.json, so the lock is what makes sure that a
// job never runs twice.
use std::fs::{self, File, OpenOptions};
use std::io::{self, BufRead, BufReader, Read};
use std::os::fd::{AsRawFd, RawFd};
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};
use std::process::{ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicI32, Ordering};
use std::sync::{Mutex, PoisonError};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use crate::local_tmux::{bounded_output, private_file, xml};

const LABEL: &str = "com.pzzacode.bots";
const BUNDLE_ID: &str = "com.pzzacode.app";
const SERVICE_ARGUMENT: &str = "--bots-service";
const ALERTS_VARIABLE: &str = "PZZA_BOT_ALERTS";
const QUIET_VARIABLE: &str = "PZZA_BOT_QUIET_UNTIL";

// How long an opening app waits for the job to finish the step it is on, and
// then for its end once it was killed.
const YIELD_WAIT: Duration = Duration::from_secs(8);
const KILL_WAIT: Duration = Duration::from_secs(2);
// How long the job gives the bots to finish their step before it ends.
const STEP_WAIT: Duration = Duration::from_secs(6);
// An opening app ends the job to get the lock, and launchd starts the job again
// at once: it lets the app go first.
const APP_FIRST: Duration = Duration::from_secs(1);
// After the app went away: a crashed app's agent notices within this.
const SETTLE: Duration = Duration::from_secs(4);
// The clock is read this often while waiting for a job's time: a sleep does
// not count the time the Mac was asleep.
const CLOCK_CHECK: Duration = Duration::from_secs(20);
// When the bots could not be run at all (no Node, a crash), the next try.
const RETRY: Duration = Duration::from_secs(300);
const LINE_LIMIT: u64 = 16 * 1024;

static LEASE: Mutex<Option<File>> = Mutex::new(None);

// ------------------------------------------------------------------ the lock

fn state_directory() -> io::Result<PathBuf> {
    // The same folder as STATE_DIR in server/lib/config.js.
    std::env::var_os("XDG_CONFIG_HOME")
        .filter(|path| !path.is_empty())
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(|home| PathBuf::from(home).join(".config")))
        .map(|config| config.join("pzzacode"))
        .ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, "Home directory unavailable"))
}

fn lock_file(directory: &Path) -> io::Result<File> {
    fs::create_dir_all(directory)?;
    let file = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC)
        .open(directory.join("bots.lock"))?;
    let metadata = file.metadata()?;
    if !metadata.is_file() || metadata.uid() != unsafe { libc::geteuid() } {
        return Err(io::Error::new(io::ErrorKind::PermissionDenied, "The bots lock is not this user's file"));
    }
    Ok(file)
}

/// Takes the lock when it is free (`wait` false), or once it is (`wait` true).
fn lock(file: &File, wait: bool) -> io::Result<bool> {
    let operation = if wait { libc::LOCK_EX } else { libc::LOCK_EX | libc::LOCK_NB };
    loop {
        if unsafe { libc::flock(file.as_raw_fd(), operation) } == 0 {
            return Ok(true);
        }
        let error = io::Error::last_os_error();
        match error.raw_os_error() {
            Some(libc::EINTR) => {}
            Some(libc::EWOULDBLOCK) => return Ok(false),
            _ => return Err(error),
        }
    }
}

fn lock_within(file: &File, limit: Duration) -> io::Result<bool> {
    let deadline = Instant::now() + limit;
    loop {
        if lock(file, false)? {
            return Ok(true);
        }
        if Instant::now() >= deadline {
            return Ok(false);
        }
        std::thread::sleep(Duration::from_millis(20));
    }
}

fn target() -> String {
    format!("gui/{}/{LABEL}", unsafe { libc::geteuid() })
}

fn launchctl(args: &[&str]) -> bool {
    bounded_output(Command::new("/bin/launchctl").args(args)).is_ok_and(|output| output.status.success())
}

/// Takes the bots over from the background job, before the app's device agent
/// starts running them. Blocks while the job finishes its step; callers run it
/// off the main thread.
pub fn claim() {
    let mut lease = LEASE.lock().unwrap_or_else(PoisonError::into_inner);
    if lease.is_some() {
        return;
    }
    let result = (|| -> io::Result<Option<File>> {
        let file = lock_file(&state_directory()?)?;
        // Also when the lock is free: a job that only waits may still run the
        // file of the version before an update.
        launchctl(&["kill", "SIGTERM", &target()]);
        if lock_within(&file, YIELD_WAIT)? {
            return Ok(Some(file));
        }
        launchctl(&["kill", "SIGKILL", &target()]);
        Ok(lock_within(&file, KILL_WAIT)?.then_some(file))
    })();
    match result {
        Ok(Some(file)) => *lease = Some(file),
        Ok(None) => eprintln!("PzzaCode bots: another copy of PzzaCode holds the bots"),
        Err(error) => eprintln!("PzzaCode bots: {error}"),
    }
}

/// Lets the background job take over: the app's device agent has ended.
pub fn release() {
    LEASE.lock().unwrap_or_else(PoisonError::into_inner).take();
}

// ------------------------------------------------------------------ the job

/// Which news the job shows as system notifications, as set in the app.
#[derive(Debug, Clone, Default, PartialEq, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Alerts {
    states: Vec<String>,
    quiet_until: u64,
}

fn service_plist(executable: &Path, alerts: &Alerts, config_home: Option<&str>) -> io::Result<String> {
    let executable = executable
        .to_str()
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "The application path is not UTF-8"))?;
    let states: Vec<&str> = ["done", "failed", "waiting"].into_iter().filter(|state| alerts.states.iter().any(|item| item == state)).collect();
    let config = config_home.map(|path| format!("<key>XDG_CONFIG_HOME</key><string>{}</string>", xml(path))).unwrap_or_default();
    Ok(format!(
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n\
<!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">\n\
<plist version=\"1.0\"><dict>\n\
<key>Label</key><string>{LABEL}</string>\n\
<key>ProgramArguments</key><array><string>{}</string><string>{SERVICE_ARGUMENT}</string></array>\n\
<key>AssociatedBundleIdentifiers</key><array><string>{BUNDLE_ID}</string></array>\n\
<key>EnvironmentVariables</key><dict><key>{ALERTS_VARIABLE}</key><string>{}</string><key>{QUIET_VARIABLE}</key><string>{}</string>{config}</dict>\n\
<key>RunAtLoad</key><true/>\n\
<key>KeepAlive</key><true/>\n\
<key>ThrottleInterval</key><integer>10</integer>\n\
<key>ProcessType</key><string>Interactive</string>\n\
</dict></plist>\n",
        xml(executable),
        states.join(","),
        alerts.quiet_until,
    ))
}

fn sync(wanted: bool, alerts: &Alerts) -> io::Result<()> {
    let executable = std::env::current_exe()?;
    // `tauri dev` runs a bare binary that changes with every build.
    if crate::sys::app_bundle(&executable).is_none() {
        return Err(io::Error::other("Only the PzzaCode app can keep bots working while it is closed."));
    }
    let home = std::env::var_os("HOME").ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, "Home directory unavailable"))?;
    let directory = PathBuf::from(home).join("Library/LaunchAgents");
    let plist = directory.join(format!("{LABEL}.plist"));
    let target = target();
    let loaded = launchctl(&["print", &target]);
    if !wanted {
        if loaded {
            launchctl(&["bootout", &target]);
        }
        return match fs::remove_file(&plist) {
            Err(error) if error.kind() != io::ErrorKind::NotFound => Err(error),
            _ => Ok(()),
        };
    }
    fs::create_dir_all(&directory)?;
    let config_home = std::env::var("XDG_CONFIG_HOME").ok().filter(|path| !path.is_empty());
    let contents = service_plist(&executable, alerts, config_home.as_deref())?;
    let current = fs::read_to_string(&plist).ok().as_deref() == Some(contents.as_str());
    if loaded && current {
        return Ok(());
    }
    private_file(&plist, &contents)?;
    // The app holds the lock here, so the job being replaced only waits.
    if loaded {
        launchctl(&["bootout", &target]);
    }
    let domain = format!("gui/{}", unsafe { libc::geteuid() });
    let path = plist.to_string_lossy().into_owned();
    // A bootout that is still settling refuses the bootstrap for a moment.
    for attempt in 0..10 {
        if attempt > 0 {
            std::thread::sleep(Duration::from_millis(200));
        }
        if launchctl(&["bootstrap", &domain, &path]) || launchctl(&["print", &target]) {
            return Ok(());
        }
    }
    Err(io::Error::other("macOS did not start the background service. Allow PzzaCode under System Settings > General > Login Items & Extensions."))
}

/// Registers the background job while bots have something planned, and takes
/// it away when they do not or the user turned it off.
#[tauri::command]
pub async fn bots_background_sync(wanted: bool, alerts: Alerts) -> Result<(), String> {
    static ONE_AT_A_TIME: Mutex<()> = Mutex::new(());
    tauri::async_runtime::spawn_blocking(move || {
        let _turn = ONE_AT_A_TIME.lock().unwrap_or_else(PoisonError::into_inner);
        sync(wanted, &alerts).map_err(|error| error.to_string())
    })
    .await
    .map_err(|error| error.to_string())?
}

// ------------------------------------------------------------------ without a window

/// One line of the worker's output (server/lib/bots-service.js).
#[derive(Debug, PartialEq, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
enum Line {
    News(News),
    Next(Option<u64>),
}

#[derive(Debug, PartialEq, serde::Deserialize)]
struct News {
    title: String,
    body: String,
    state: String,
}

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |time| time.as_millis() as u64)
}

fn alert_wanted(state: &str, states: &str, quiet_until: u64, now: u64) -> bool {
    now >= quiet_until && states.split(',').any(|item| item == state)
}

fn show(news: News) {
    let states = std::env::var(ALERTS_VARIABLE).unwrap_or_default();
    let quiet = std::env::var(QUIET_VARIABLE).ok().and_then(|value| value.parse().ok()).unwrap_or(0);
    if !alert_wanted(&news.state, &states, quiet, now_ms()) {
        return;
    }
    // On its own thread: delivery may wait on the notification service.
    let _ = std::thread::Builder::new().name("bot-news".into()).spawn(move || {
        let _ = notify_rust::set_application(BUNDLE_ID);
        if let Err(error) = notify_rust::Notification::new().summary(&news.title).body(&news.body).show() {
            eprintln!("PzzaCode bots: could not show a notification: {error}");
        }
    });
}

// The worker's stdin while it runs: closing it asks the worker to finish.
static WORKER: Mutex<Option<ChildStdin>> = Mutex::new(None);
static WORKING: AtomicBool = AtomicBool::new(false);
static ENDING: AtomicBool = AtomicBool::new(false);
static WAKE: AtomicI32 = AtomicI32::new(-1);

extern "C" fn on_signal(_: libc::c_int) {
    // Only what a signal handler may do; the thread below does the rest.
    unsafe {
        libc::write(WAKE.load(Ordering::SeqCst), [1u8].as_ptr().cast(), 1);
    }
}

/// Ends this process on SIGTERM, once the worker finished the step it is on.
fn end_on_signal() -> io::Result<()> {
    let mut pipe: [RawFd; 2] = [-1; 2];
    if unsafe { libc::pipe(pipe.as_mut_ptr()) } != 0 {
        return Err(io::Error::last_os_error());
    }
    for end in pipe {
        unsafe { libc::fcntl(end, libc::F_SETFD, libc::FD_CLOEXEC) };
    }
    WAKE.store(pipe[1], Ordering::SeqCst);
    let read = pipe[0];
    std::thread::Builder::new().name("bots-end".into()).spawn(move || {
        let mut byte = [0u8; 1];
        while unsafe { libc::read(read, byte.as_mut_ptr().cast(), 1) } < 0 {}
        ENDING.store(true, Ordering::SeqCst);
        drop(WORKER.lock().unwrap_or_else(PoisonError::into_inner).take());
        let deadline = Instant::now() + STEP_WAIT;
        while WORKING.load(Ordering::SeqCst) && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(20));
        }
        // The lock goes with this process; launchd ends a worker that is left.
        std::process::exit(0);
    })?;
    let handler = on_signal as extern "C" fn(libc::c_int) as libc::sighandler_t;
    for signal in [libc::SIGTERM, libc::SIGINT] {
        unsafe { libc::signal(signal, handler) };
    }
    Ok(())
}

/// Reads the worker's lines: shows its news, and returns when it wants to be
/// started again. None: it ended without saying so.
fn follow(output: impl Read, mut news: impl FnMut(News)) -> Option<Option<u64>> {
    let mut reader = BufReader::new(output);
    let mut next = None;
    loop {
        let mut line = Vec::new();
        match (&mut reader).take(LINE_LIMIT).read_until(b'\n', &mut line) {
            Ok(0) | Err(_) => return next,
            Ok(_) => match serde_json::from_slice(&line) {
                Ok(Line::News(item)) => news(item),
                Ok(Line::Next(at)) => next = Some(at),
                Err(_) => {}
            },
        }
    }
}

/// Runs the bots until nothing is due for a while; returns when to run them again.
fn work(script: &Path) -> io::Result<Option<u64>> {
    let path = crate::agent::login_path();
    let node = crate::agent::find_node(path).ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, "no Node runtime found"))?;
    // Without a local tmux, bots on other devices still work.
    if let Err(error) = crate::local_tmux::start() {
        eprintln!("PzzaCode bots: local terminals: {error}");
    }
    let mut command = Command::new(node);
    command
        .arg(script)
        .env("PATH", path)
        .env("PZZA_TMUX_SOCKET", crate::local_tmux::socket_path())
        .env("PZZA_SERVER_HOST", "")
        .env_remove("TMUX")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped());
    if let Some((key, value)) = crate::agent::utf8_locale_env() {
        command.env(key, value);
    }
    if let Some(directory) = script.parent() {
        command.current_dir(directory);
    }
    let result = (|| {
        let mut child = {
            let mut worker = WORKER.lock().unwrap_or_else(PoisonError::into_inner);
            if ENDING.load(Ordering::SeqCst) {
                return Ok(None);
            }
            let mut child = command.spawn()?;
            WORKING.store(true, Ordering::SeqCst);
            *worker = child.stdin.take();
            child
        };
        let next = child.stdout.take().and_then(|output| follow(output, show));
        let status = child.wait();
        WORKER.lock().unwrap_or_else(PoisonError::into_inner).take();
        WORKING.store(false, Ordering::SeqCst);
        next.ok_or_else(|| io::Error::other(format!("the bots ended early ({})", status.map_or_else(|error| error.to_string(), |status| status.to_string()))))
    })();
    // The sessions stay; an empty terminal service may end.
    crate::local_tmux::stop();
    result
}

fn wait_until(at: Option<u64>) {
    loop {
        let left = at.map_or(CLOCK_CHECK * 180, |at| Duration::from_millis(at.saturating_sub(now_ms())));
        if left.is_zero() {
            return;
        }
        std::thread::sleep(if at.is_some() { left.min(CLOCK_CHECK) } else { left });
    }
}

fn run() -> io::Result<()> {
    end_on_signal()?;
    let executable = std::env::current_exe()?;
    let script = crate::sys::app_bundle(&executable)
        .map(|bundle| bundle.join("Contents/Resources/server/lib/bots-service.js"))
        .ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, "not running from the PzzaCode app"))?;
    let file = lock_file(&state_directory()?)?;
    std::thread::sleep(APP_FIRST);
    if !lock(&file, false)? {
        lock(&file, true)?;
        std::thread::sleep(SETTLE);
    }
    loop {
        // Only the app adds jobs, and it ends this process when it opens.
        let next = work(&script).unwrap_or_else(|error| {
            eprintln!("PzzaCode bots: {error}");
            Some(now_ms() + RETRY.as_millis() as u64)
        });
        wait_until(next);
    }
}

pub fn headless_exit_code() -> Option<i32> {
    if std::env::args_os().nth(1).as_deref() != Some(std::ffi::OsStr::new(SERVICE_ARGUMENT)) {
        return None;
    }
    if let Err(error) = run() {
        eprintln!("PzzaCode bots: {error}");
    }
    Some(1)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn directory() -> PathBuf {
        let path = std::env::temp_dir().join(format!("pzza-bots-test-{}", crate::agent::random_hex(8).unwrap()));
        fs::create_dir_all(&path).unwrap();
        path
    }

    #[test]
    fn only_one_side_runs_the_bots_and_the_lock_goes_with_its_holder() {
        let directory = directory();
        let app = lock_file(&directory).unwrap();
        assert!(lock(&app, false).unwrap());
        let job = lock_file(&directory).unwrap();
        assert!(!lock(&job, false).unwrap());
        assert!(!lock_within(&job, Duration::from_millis(60)).unwrap());
        let waiting = std::thread::spawn(move || lock(&job, true).unwrap());
        std::thread::sleep(Duration::from_millis(50));
        assert!(!waiting.is_finished(), "the job waits for as long as the app is open");
        drop(app);
        assert!(waiting.join().unwrap());
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn a_lock_that_is_a_link_is_refused() {
        let directory = directory();
        std::os::unix::fs::symlink(directory.join("elsewhere"), directory.join("bots.lock")).unwrap();
        assert!(lock_file(&directory).is_err());
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn the_job_definition_is_valid_and_holds_only_known_alerts() {
        let alerts = Alerts { states: vec!["waiting".into(), "</string>".into(), "done".into()], quiet_until: 42 };
        let plist = service_plist(Path::new("/Applications/Dev's & <App>.app/Contents/MacOS/app"), &alerts, Some("/Users/dev/a&b")).unwrap();
        let directory = directory();
        let file = directory.join("job.plist");
        private_file(&file, &plist).unwrap();
        assert!(Command::new("/usr/bin/plutil").arg("-lint").arg(&file).status().unwrap().success());
        assert!(plist.contains("<key>PZZA_BOT_ALERTS</key><string>done,waiting</string>"));
        assert!(plist.contains("<key>PZZA_BOT_QUIET_UNTIL</key><string>42</string>"));
        assert!(plist.contains("<string>/Users/dev/a&amp;b</string>"));
        assert!(plist.contains("<key>KeepAlive</key><true/>"));
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn the_worker_says_what_happened_and_when_it_is_needed() {
        let mut seen = Vec::new();
        let output = "noise\n{\"news\":{\"title\":\"Nightwatch is done\",\"body\":\"Go\",\"state\":\"done\"}}\n{\"next\":1767225600000}\n";
        assert_eq!(follow(output.as_bytes(), |news| seen.push(news.title)), Some(Some(1767225600000)));
        assert_eq!(seen, ["Nightwatch is done"]);
        assert_eq!(follow("{\"next\":null}\n".as_bytes(), |_| {}), Some(None));
        assert_eq!(follow("Error: crashed\n".as_bytes(), |_| {}), None, "a crash is not an answer");
    }

    #[test]
    fn alerts_follow_the_settings_and_the_quiet_time() {
        assert!(alert_wanted("done", "done,waiting", 0, 100));
        assert!(!alert_wanted("failed", "done,waiting", 0, 100));
        assert!(!alert_wanted("done", "", 0, 100));
        assert!(!alert_wanted("done", "done", 200, 100));
    }
}
