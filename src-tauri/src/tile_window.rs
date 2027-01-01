//! Detached session windows: each session tile the user detaches from the
//! grid (src/tileWindows.ts) runs as a process of its own, a second copy of
//! this app started in tile mode, so macOS treats it as a separate app: its
//! own Dock icon, its own place in Cmd+Tab, brought forward on its own. Its
//! window's label carries its tile id (`tile-` + the id's UTF-8 bytes in hex),
//! which is how the page inside it knows which tile it shows
//! (src/windowRole.ts).
//!
//! The main app owns them. It starts them, and they talk to it over a Unix
//! socket in the user's temporary folder that only processes it started may
//! use: they get the local agent's token from it, and the page events between
//! the two windows (`pzza:tile-window-…`) travel over it. A tile process ends
//! when the main app tells it to, and on its own the moment the socket closes,
//! so none outlives the main app, even one that crashed.

use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::os::unix::fs::PermissionsExt;
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::Ordering;
use std::sync::Mutex;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{AppHandle, Emitter, EventTarget, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

use crate::agent::AgentState;
use crate::open_files::MAIN_WINDOW;

const LABEL_PREFIX: &str = "tile-";
/// Room for a long tile id while keeping labels bounded.
const MAX_LABEL_HEX: usize = 1024;
/// The page events the two windows exchange; nothing else crosses.
const EVENT_PREFIX: &str = "pzza:tile-window-";
const DEFAULT_SIZE: (f64, f64) = (760.0, 520.0);
const MIN_SIZE: (f64, f64) = (420.0, 260.0);
const MAX_SIZE: f64 = 20_000.0;
/// The detached tile's header is 38px tall (see src/tileWindow/TileWindow.css):
/// macOS draws its 14px lights 9px above `y`, so y = 21 centres them in it, at
/// the same 14px left inset as the main window's.
#[cfg(target_os = "macos")]
const TRAFFIC_LIGHTS: (f64, f64) = (14.0, 21.0);
/// How long either side waits for the other's first message.
const HANDSHAKE: Duration = Duration::from_secs(5);
/// How long a tile process asked to close has before it is ended.
const CLOSE_GRACE: Duration = Duration::from_secs(3);

/// The flags a tile process is started with.
const TILE_FLAG: &str = "--tile-window";
const SOCKET_FLAG: &str = "--tile-socket";
const TITLE_FLAG: &str = "--tile-title";
const FRAME_FLAG: &str = "--tile-frame";

pub fn is_tile_window(label: &str) -> bool {
    label.strip_prefix(LABEL_PREFIX).is_some_and(|hex| {
        !hex.is_empty()
            && hex.len() <= MAX_LABEL_HEX
            && hex.len() % 2 == 0
            && hex.bytes().all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
    })
}

/// One line on the socket.
#[derive(Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
enum Message {
    /// Tile process → main: which window it is.
    Hello { label: String },
    /// Main → tile process: what its page needs to reach the local agent.
    Welcome { token: String, instance: String },
    /// Either way: a page event for the other window.
    Event { event: String, payload: Value },
    /// Main → tile process: come forward.
    Focus,
    /// Main → tile process: the tile is back in the grid, or its session is gone.
    Close,
}

fn send(stream: &mut UnixStream, message: &Message) -> std::io::Result<()> {
    let mut line = serde_json::to_vec(message).map_err(std::io::Error::other)?;
    line.push(b'\n');
    stream.write_all(&line)
}

fn read_message(reader: &mut BufReader<UnixStream>) -> Option<Message> {
    let mut line = String::new();
    match reader.read_line(&mut line) {
        Ok(0) | Err(_) => None,
        Ok(_) => serde_json::from_str(&line).ok(),
    }
}

/// Where a tile window last was, in logical pixels, as the main app keeps it.
#[derive(Deserialize, Clone, Copy)]
pub struct TileWindowFrame {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

/// A saved frame, if it is sane and still overlaps a connected display (a
/// display that was unplugged would otherwise leave the window off screen).
fn usable_frame(app: &AppHandle, frame: Option<TileWindowFrame>) -> Option<TileWindowFrame> {
    let frame = frame?;
    let finite = [frame.x, frame.y, frame.width, frame.height].iter().all(|value| value.is_finite());
    if !finite || frame.width < MIN_SIZE.0 || frame.height < MIN_SIZE.1 || frame.width > MAX_SIZE || frame.height > MAX_SIZE {
        return None;
    }
    // The window's top strip (where it is grabbed) must land on some display.
    let (grab_x, grab_y) = (frame.x + frame.width / 2.0, frame.y + 10.0);
    let monitors = app.available_monitors().ok()?;
    let visible = monitors.iter().any(|monitor| {
        let scale = monitor.scale_factor();
        let position = monitor.position().to_logical::<f64>(scale);
        let size = monitor.size().to_logical::<f64>(scale);
        grab_x >= position.x && grab_x < position.x + size.width && grab_y >= position.y && grab_y < position.y + size.height
    });
    visible.then_some(frame)
}

/* ------------------------------------------------------------- main app -- */

struct TileProcess {
    process: Child,
    /// The socket to it, once it has said hello.
    link: Option<UnixStream>,
    /// Told to close: it is on its way out and shows no window again.
    closing: bool,
}

/// The main app's tile processes, by window label, and the socket they reach it on.
#[derive(Default)]
pub struct TileHub(Mutex<HubState>);

#[derive(Default)]
struct HubState {
    socket: Option<PathBuf>,
    processes: HashMap<String, TileProcess>,
}

impl HubState {
    /// The process showing this window, when there is one. One told to close
    /// is ended here, so the window can open again at once.
    fn open(&mut self, label: &str) -> Option<&mut TileProcess> {
        let entry = self.processes.get_mut(label)?;
        if !entry.closing && matches!(entry.process.try_wait(), Ok(None)) {
            return self.processes.get_mut(label);
        }
        let mut entry = self.processes.remove(label)?;
        let _ = entry.process.kill();
        let _ = entry.process.wait();
        None
    }

    /// Takes out the process whose connection ended; None when the window is
    /// already another process's, or the main app took it out itself.
    fn left(&mut self, label: &str, pid: u32) -> Option<TileProcess> {
        if self.processes.get(label)?.process.id() != pid {
            return None;
        }
        self.processes.remove(label)
    }
}

/// Only the main window manages tile windows; a tile window never opens or closes another.
fn from_main(caller: &WebviewWindow, label: &str) -> Result<(), String> {
    if caller.label() != MAIN_WINDOW {
        return Err("Only the main window manages detached sessions.".into());
    }
    if !is_tile_window(label) {
        return Err("Not a detached session window.".into());
    }
    Ok(())
}

/// The process id on the other end of a socket.
#[cfg(target_os = "macos")]
fn peer_pid(stream: &UnixStream) -> Option<u32> {
    use std::os::fd::AsRawFd;
    let mut pid: libc::pid_t = 0;
    let mut size = std::mem::size_of::<libc::pid_t>() as libc::socklen_t;
    // SAFETY: getsockopt writes at most `size` bytes into `pid`, a pid_t.
    let result = unsafe {
        libc::getsockopt(stream.as_raw_fd(), libc::SOL_LOCAL, libc::LOCAL_PEERPID, (&mut pid as *mut libc::pid_t).cast(), &mut size)
    };
    (result == 0 && pid > 0).then_some(pid as u32)
}

#[cfg(not(target_os = "macos"))]
fn peer_pid(_stream: &UnixStream) -> Option<u32> {
    None
}

/// The socket tile processes reach the main app on, opened the first time one is started.
fn listening(app: &AppHandle) -> Result<PathBuf, String> {
    let hub = app.state::<TileHub>();
    let mut state = hub.0.lock().map_err(|_| "Detached sessions are unavailable.".to_string())?;
    if let Some(path) = &state.socket {
        return Ok(path.clone());
    }
    // The user's own temporary folder (0700 on macOS), and the socket itself 0600.
    let path = std::env::temp_dir().join(format!("pzzacode-tiles-{}.sock", std::process::id()));
    let _ = std::fs::remove_file(&path);
    let listener = UnixListener::bind(&path).map_err(|error| error.to_string())?;
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600)).map_err(|error| error.to_string())?;
    state.socket = Some(path.clone());
    let app = app.clone();
    std::thread::Builder::new()
        .name("tile-windows".into())
        .spawn(move || {
            for stream in listener.incoming().flatten() {
                let app = app.clone();
                let _ = std::thread::Builder::new().name("tile-window".into()).spawn(move || serve(&app, stream));
            }
        })
        .map_err(|error| error.to_string())?;
    Ok(path)
}

/// One tile process's connection: who it is, then its page's events, until it goes.
fn serve(app: &AppHandle, stream: UnixStream) {
    // Only a process this app started for that window may speak for it.
    let Some(peer) = peer_pid(&stream) else { return };
    let Ok(reader) = stream.try_clone() else { return };
    let mut reader = BufReader::new(reader);
    let _ = stream.set_read_timeout(Some(HANDSHAKE));
    let Some(Message::Hello { label }) = read_message(&mut reader) else { return };
    let _ = stream.set_read_timeout(None);
    let Ok(mut writer) = stream.try_clone() else { return };
    {
        let hub = app.state::<TileHub>();
        let Ok(mut state) = hub.0.lock() else { return };
        let Some(entry) = state.processes.get_mut(&label) else { return };
        if entry.process.id() != peer {
            return;
        }
        entry.link = stream.try_clone().ok();
    }
    let agent = app.state::<AgentState>();
    let welcome = Message::Welcome {
        token: agent.token.lock().map(|token| token.clone()).unwrap_or_default(),
        instance: agent.instance.lock().map(|instance| instance.clone()).unwrap_or_default(),
    };
    if send(&mut writer, &welcome).is_ok() {
        let main = EventTarget::labeled(MAIN_WINDOW);
        while let Some(message) = read_message(&mut reader) {
            if let Message::Event { event, payload } = message {
                if event.starts_with(EVENT_PREFIX) {
                    let _ = app.emit_to(main.clone(), &event, payload);
                }
            }
        }
    }
    // Gone: reap it, and tell the main window, which puts its tile back in the
    // grid if it was still detached.
    let left = app.state::<TileHub>().0.lock().ok().and_then(|mut state| state.left(&label, peer));
    let Some(mut entry) = left else { return };
    std::thread::spawn(move || { let _ = entry.process.wait(); });
    let _ = app.emit_to(EventTarget::labeled(MAIN_WINDOW), "pzza:tile-window-closed", label);
}

/// Where tile processes are started from: one folder per window, holding a
/// link named after its session to this app's bundle (and its icon bundle).
/// Spotlight indexes nothing in a folder named `.noindex`, so neither shows up
/// as another PzzaCode app when the user searches.
const NAMED_LAUNCHES: &str = "detached-sessions.noindex";

/// A short, stable folder name for a window label (labels can be long).
fn launch_folder(label: &str) -> String {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in label.bytes() {
        hash = (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3);
    }
    format!("{hash:016x}")
}

/// The session's name as a file name: no path separators, no leading dot, bounded.
fn bundle_file_name(title: &str) -> String {
    let name: String = process_name(title)
        .chars()
        .map(|character| if matches!(character, '/' | ':' | '\\') { '-' } else { character })
        .collect();
    let name = name.trim_start_matches('.').trim();
    format!("{}.app", if name.is_empty() { "PzzaCode" } else { name })
}

/// The executable to start a tile process with, reached through a link named
/// after its session (`<session>.app` → this bundle): the Dock names a
/// running app after its bundle's file, so the tile process shows the
/// session's name there too. It is the same bundle, signature and identity;
/// only the path differs. None outside a bundle (development), or when the
/// link cannot be made: the process then starts from the bundle itself.
fn named_launch(app: &AppHandle, label: &str, title: &str, executable: &std::path::Path) -> Option<PathBuf> {
    let macos = executable.parent()?;
    let contents = macos.parent()?;
    let bundle = contents.parent()?;
    if macos.file_name()? != "MacOS" || contents.file_name()? != "Contents" || bundle.extension()? != "app" {
        return None;
    }
    let folder = app.path().app_data_dir().ok()?.join(NAMED_LAUNCHES).join(launch_folder(label));
    // A fresh folder each time: the session may have been renamed since.
    let _ = std::fs::remove_dir_all(&folder);
    std::fs::create_dir_all(&folder).ok()?;
    let link = folder.join(bundle_file_name(title));
    std::os::unix::fs::symlink(bundle, &link).ok()?;
    Some(link.join("Contents").join("MacOS").join(executable.file_name()?))
}

/// Removes the links tile processes were started through (the app is quitting).
fn forget_named_launches(app: &AppHandle) {
    if let Ok(data) = app.path().app_data_dir() {
        let _ = std::fs::remove_dir_all(data.join(NAMED_LAUNCHES));
    }
}

/// Opens the tile's window (starts its process), or brings it forward when it is already open.
#[tauri::command]
pub fn tile_window_open(app: AppHandle, window: WebviewWindow, label: String, title: String, frame: Option<TileWindowFrame>) -> Result<(), String> {
    from_main(&window, &label)?;
    let socket = listening(&app)?;
    let hub = app.state::<TileHub>();
    let mut state = hub.0.lock().map_err(|_| "Detached sessions are unavailable.".to_string())?;
    if let Some(entry) = state.open(&label) {
        if let Some(link) = entry.link.as_mut() {
            let _ = send(link, &Message::Focus);
        }
        return Ok(());
    }
    let executable = std::env::current_exe().map_err(|error| error.to_string())?;
    let title: String = title.chars().take(200).collect();
    let launched = named_launch(&app, &label, &title, &executable).unwrap_or(executable);
    let mut command = Command::new(launched);
    command.arg(TILE_FLAG).arg(&label).arg(SOCKET_FLAG).arg(&socket).arg(TITLE_FLAG).arg(&title);
    if let Some(frame) = frame {
        command.arg(FRAME_FLAG).arg(format!("{},{},{},{}", frame.x, frame.y, frame.width, frame.height));
    }
    let process = command.stdin(Stdio::null()).spawn().map_err(|error| error.to_string())?;
    let pid = process.id();
    state.processes.insert(label.clone(), TileProcess { process, link: None, closing: false });
    drop(state);
    // One that never says hello (it failed to start) is ended, and its tile
    // goes back to the grid rather than staying detached with no window.
    std::thread::spawn(move || {
        std::thread::sleep(HANDSHAKE + Duration::from_secs(1));
        let hub = app.state::<TileHub>();
        let Ok(mut state) = hub.0.lock() else { return };
        let silent = state.processes.get(&label).is_some_and(|entry| entry.process.id() == pid && entry.link.is_none());
        if !silent {
            return;
        }
        if let Some(mut entry) = state.processes.remove(&label) {
            let _ = entry.process.kill();
            let _ = entry.process.wait();
        }
        drop(state);
        let _ = app.emit_to(EventTarget::labeled(MAIN_WINDOW), "pzza:tile-window-closed", label);
    });
    Ok(())
}

/// Closes a tile's window (ends its process): the tile is back in the grid, or its session is gone.
#[tauri::command]
pub fn tile_window_close(app: AppHandle, window: WebviewWindow, label: String) -> Result<(), String> {
    from_main(&window, &label)?;
    let pid = {
        let hub = app.state::<TileHub>();
        let mut state = hub.0.lock().map_err(|_| "Detached sessions are unavailable.".to_string())?;
        let Some(entry) = state.processes.get_mut(&label) else { return Ok(()) };
        if let Some(link) = entry.link.as_mut() {
            let _ = send(link, &Message::Close);
        }
        entry.closing = true;
        entry.process.id()
    };
    // One that does not end in time is ended.
    std::thread::spawn(move || {
        std::thread::sleep(CLOSE_GRACE);
        if let Ok(mut state) = app.state::<TileHub>().0.lock() {
            if let Some(entry) = state.processes.get_mut(&label) {
                if entry.process.id() == pid && matches!(entry.process.try_wait(), Ok(None)) {
                    let _ = entry.process.kill();
                }
            }
        }
    });
    Ok(())
}

/// Sends a page event to a tile window.
#[tauri::command]
pub fn tile_window_send(app: AppHandle, window: WebviewWindow, label: String, event: String, payload: Value) -> Result<(), String> {
    from_main(&window, &label)?;
    if !event.starts_with(EVENT_PREFIX) {
        return Err("Not a detached session event.".into());
    }
    let hub = app.state::<TileHub>();
    let mut state = hub.0.lock().map_err(|_| "Detached sessions are unavailable.".to_string())?;
    let Some(link) = state.processes.get_mut(&label).and_then(|entry| entry.link.as_mut()) else {
        return Err("That detached session window is not open.".into());
    };
    send(link, &Message::Event { event, payload }).map_err(|error| error.to_string())
}

/// The main app is quitting: its tile processes end with it. Their tiles stay
/// detached, so they open again on the next launch.
pub fn close_all(app: &AppHandle) {
    let hub = app.state::<TileHub>();
    let Ok(mut state) = hub.0.lock() else { return };
    for (_, mut entry) in state.processes.drain() {
        if let Some(link) = entry.link.as_mut() {
            let _ = send(link, &Message::Close);
        }
        let _ = entry.process.kill();
        let _ = entry.process.wait();
    }
    if let Some(path) = state.socket.take() {
        let _ = std::fs::remove_file(path);
    }
    drop(state);
    forget_named_launches(app);
}

/* ---------------------------------------------------------- tile process -- */

/// What a tile process was started with.
pub struct TileArgs {
    label: String,
    socket: PathBuf,
    title: String,
    frame: Option<TileWindowFrame>,
}

impl TileArgs {
    /// This process's tile window, when it was started as one.
    pub fn from_env() -> Option<Self> {
        let args: Vec<String> = std::env::args().collect();
        let value = |flag: &str| args.iter().position(|arg| arg == flag).and_then(|index| args.get(index + 1)).cloned();
        let label = value(TILE_FLAG).filter(|label| is_tile_window(label))?;
        let socket = PathBuf::from(value(SOCKET_FLAG)?);
        let frame = value(FRAME_FLAG).and_then(|text| {
            let numbers: Vec<f64> = text.split(',').filter_map(|part| part.parse().ok()).collect();
            match numbers[..] {
                [x, y, width, height] => Some(TileWindowFrame { x, y, width, height }),
                _ => None,
            }
        });
        Some(TileArgs { label, socket, title: value(TITLE_FLAG).unwrap_or_default(), frame })
    }
}

/// A tile process's socket to the main app.
#[derive(Default)]
pub struct TileLink(Mutex<Option<UnixStream>>);

fn to_main(app: &AppHandle, event: &str, payload: Value) {
    if let Ok(mut link) = app.state::<TileLink>().0.lock() {
        if let Some(stream) = link.as_mut() {
            let _ = send(stream, &Message::Event { event: event.to_string(), payload });
        }
    }
}

/// Sends a page event to the main window.
#[tauri::command]
pub fn tile_window_to_main(app: AppHandle, window: WebviewWindow, event: String, payload: Value) -> Result<(), String> {
    if !is_tile_window(window.label()) || !event.starts_with(EVENT_PREFIX) {
        return Err("Not a detached session event.".into());
    }
    to_main(&app, &event, payload);
    Ok(())
}

/// Runs this process as a detached session window: one window, no menu bar
/// extras, local agent, terminal service or other upkeep of the main app.
pub fn run_tile_process(args: TileArgs, mut context: tauri::Context<tauri::Wry>, builder: tauri::Builder<tauri::Wry>) {
    // The main window is the main app's; this process shows only its tile.
    context.config_mut().app.windows.clear();
    // Named after its session before it launches, so the Dock and Cmd+Tab show that name.
    #[cfg(target_os = "macos")]
    display_name::prepare(&process_name(&args.title));
    builder
        .manage(TileLink::default())
        .manage(TileExit::default())
        .setup(move |app| {
            connect(app.handle(), &args)?;
            open_window(app.handle(), &args)?;
            Ok(())
        })
        .build(context)
        .expect("error while building a detached session window")
        .run(|app, event| match event {
            tauri::RunEvent::WindowEvent { event: tauri::WindowEvent::Destroyed, .. } => {
                if app.webview_windows().is_empty() {
                    app.exit(0);
                }
            }
            // However it ends (closed, told to by the main app, or Cmd+Q), it
            // first stops what would otherwise abort the exit: dictation, whose
            // Metal buffers assert in the process-global destructor if still
            // alive, and its terminals, as the main app does (shutdown.rs).
            tauri::RunEvent::ExitRequested { api, .. } => {
                let exit = app.state::<TileExit>();
                if exit.cleaned.load(Ordering::Acquire) {
                    return;
                }
                api.prevent_exit();
                if exit.cleaning.swap(true, Ordering::AcqRel) {
                    return;
                }
                // The window goes from the screen now, not after the cleanup:
                // on a reattach the grid shows the tile at once, and a window
                // still up for the seconds dictation may take to stop would
                // show it in both places.
                for window in app.webview_windows().values() {
                    let _ = window.hide();
                }
                let app = app.clone();
                std::thread::spawn(move || {
                    // Terminals first: their tmux client detaches at once, so it
                    // never holds the session at this window's size while the
                    // grid tile has already attached to it.
                    app.state::<crate::pty::PtyState>().shutdown();
                    #[cfg(target_os = "macos")]
                    let _ = app.state::<crate::speech::SpeechState>().shutdown(EXIT_CLEANUP);
                    app.state::<TileExit>().cleaned.store(true, Ordering::Release);
                    app.exit(0);
                });
            }
            _ => {}
        });
}

/// How long a tile process gives dictation to stop before it ends.
const EXIT_CLEANUP: Duration = Duration::from_secs(5);

/// Whether a tile process has stopped its dictation and terminals and may end.
#[derive(Default)]
struct TileExit {
    cleaning: std::sync::atomic::AtomicBool,
    cleaned: std::sync::atomic::AtomicBool,
}

/// Says hello to the main app and takes the agent's token from it before the
/// page loads, then follows what it sends for the life of the process.
fn connect(app: &AppHandle, args: &TileArgs) -> Result<(), Box<dyn std::error::Error>> {
    let mut stream = UnixStream::connect(&args.socket)?;
    send(&mut stream, &Message::Hello { label: args.label.clone() })?;
    stream.set_read_timeout(Some(HANDSHAKE))?;
    let mut reader = BufReader::new(stream.try_clone()?);
    let Some(Message::Welcome { token, instance }) = read_message(&mut reader) else {
        return Err("The main app did not answer.".into());
    };
    stream.set_read_timeout(None)?;
    let agent = app.state::<AgentState>();
    if let Ok(mut current) = agent.token.lock() {
        *current = token;
    }
    if let Ok(mut current) = agent.instance.lock() {
        *current = instance;
    }
    if let Ok(mut link) = app.state::<TileLink>().0.lock() {
        *link = Some(stream);
    }
    let app = app.clone();
    let label = args.label.clone();
    std::thread::Builder::new().name("tile-link".into()).spawn(move || {
        while let Some(message) = read_message(&mut reader) {
            match message {
                Message::Event { event, payload } if event.starts_with(EVENT_PREFIX) => {
                    let _ = app.emit_to(EventTarget::labeled(label.as_str()), &event, payload);
                }
                Message::Focus => {
                    if let Some(window) = app.get_webview_window(&label) {
                        let _ = window.unminimize();
                        let _ = window.show();
                        let _ = window.set_focus();
                    }
                }
                Message::Close => break,
                _ => {}
            }
        }
        // Told to close, or the main app is gone: so is this window.
        app.exit(0);
    })?;
    Ok(())
}

/// Shows a tile process under its session's name, in the Dock, Cmd+Tab and
/// Activity Monitor. macOS takes an app's name from its bundle and has no
/// public way to name one process otherwise; this is the LaunchServices call
/// Chromium names its processes with (_LSSetApplicationInformationItem with
/// _kLSDisplayNameKey), looked up at run time so that, should a macOS release
/// drop it, the process just keeps the bundle's name. Main thread only.
#[cfg(target_os = "macos")]
mod display_name {
    use std::ffi::c_void;

    type CFStringRef = *const c_void;
    type GetCurrentApplicationAsn = unsafe extern "C" fn() -> *const c_void;
    type SetApplicationInformationItem = unsafe extern "C" fn(i32, *const c_void, CFStringRef, CFStringRef, *mut *const c_void) -> i32;

    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        fn CFBundleGetBundleWithIdentifier(identifier: CFStringRef) -> *const c_void;
        fn CFBundleGetFunctionPointerForName(bundle: *const c_void, name: CFStringRef) -> *const c_void;
        fn CFBundleGetDataPointerForName(bundle: *const c_void, name: CFStringRef) -> *const c_void;
        fn CFStringCreateWithBytes(allocator: *const c_void, bytes: *const u8, length: isize, encoding: u32, external: bool) -> CFStringRef;
        fn CFRelease(object: *const c_void);
    }

    const UTF8: u32 = 0x0800_0100;
    /// kLSDefaultSessionID.
    const DEFAULT_SESSION: i32 = -2;

    /// A new CFString the caller releases, or null.
    fn cf_string(text: &str) -> CFStringRef {
        // SAFETY: the bytes are valid UTF-8 for their length; a null allocator is the default one.
        unsafe { CFStringCreateWithBytes(std::ptr::null(), text.as_ptr(), text.len() as isize, UTF8, false) }
    }

    /// A LaunchServices symbol's address, or null.
    fn symbol(bundle: *const c_void, name: &str, data: bool) -> *const c_void {
        let key = cf_string(name);
        if key.is_null() {
            return std::ptr::null();
        }
        // SAFETY: `bundle` is the loaded LaunchServices bundle and `key` a live CFString, released here.
        unsafe {
            let found = if data { CFBundleGetDataPointerForName(bundle, key) } else { CFBundleGetFunctionPointerForName(bundle, key) };
            CFRelease(key);
            found
        }
    }

    /// Names the process before it launches: the Dock and Cmd+Tab take an
    /// app's name from its bundle's information when it checks in with
    /// LaunchServices (as its event loop starts), so the in-memory copy of it
    /// gets the session's name first. Should macOS hand out an unchangeable
    /// copy, the exception is caught and the bundle's name stays.
    pub fn prepare(name: &str) {
        use objc2::runtime::AnyObject;
        use objc2::{class, msg_send};
        use objc2_foundation::NSString;
        let value = NSString::from_str(name);
        let keys = [NSString::from_str("CFBundleName"), NSString::from_str("CFBundleDisplayName")];
        let _ = objc2::exception::catch(|| {
            // SAFETY: +[NSBundle mainBundle] and -infoDictionary return live
            // objects (checked for nil); -setObject:forKey: takes two NSStrings.
            unsafe {
                let bundle: *mut AnyObject = msg_send![class!(NSBundle), mainBundle];
                if bundle.is_null() {
                    return;
                }
                let info: *mut AnyObject = msg_send![bundle, infoDictionary];
                if info.is_null() {
                    return;
                }
                for key in &keys {
                    let _: () = msg_send![info, setObject: &*value, forKey: &**key];
                }
            }
        });
    }

    /// An NSSize (CGSize), as -[NSImage setSize:] takes it.
    #[repr(C)]
    #[derive(Clone, Copy)]
    struct IconSize {
        width: f64,
        height: f64,
    }

    // SAFETY: the layout is CGSize's on 64-bit macOS: two CGFloat (f64) fields.
    unsafe impl objc2::encode::Encode for IconSize {
        const ENCODING: objc2::encode::Encoding = objc2::encode::Encoding::Struct("CGSize", &[f64::ENCODING, f64::ENCODING]);
    }

    /// Shows the icon macOS draws for `bundle` as the process's Dock icon: the
    /// system's own rendering (its shape, glass and light, in the user's icon
    /// style), as it draws any app's icon from its bundle. False when it
    /// could not. Main thread only.
    pub fn set_bundle_icon(bundle: &std::path::Path) -> bool {
        use objc2::runtime::AnyObject;
        use objc2::{class, msg_send};
        use objc2_foundation::NSString;
        let Some(path) = bundle.to_str() else { return false };
        let path = NSString::from_str(path);
        // SAFETY: -iconForFile: returns an autoreleased NSImage (checked for
        // nil), which NSApp retains when it takes it.
        unsafe {
            let workspace: *mut AnyObject = msg_send![class!(NSWorkspace), sharedWorkspace];
            if workspace.is_null() {
                return false;
            }
            let image: *mut AnyObject = msg_send![workspace, iconForFile: &*path];
            let application: *mut AnyObject = msg_send![class!(NSApplication), sharedApplication];
            if image.is_null() || application.is_null() {
                return false;
            }
            // The workspace hands icons out at 32 points; the Dock scaled that
            // up and showed it blurred. At the icon's full size the system
            // draws it sharp at every Dock size.
            let _: () = msg_send![image, setSize: IconSize { width: 1024.0, height: 1024.0 }];
            let _: () = msg_send![application, setApplicationIconImage: image];
        }
        true
    }

    /// Shows `png` as the process's Dock icon. Main thread only.
    pub fn set_icon(png: &[u8]) {
        use objc2::runtime::AnyObject;
        use objc2::{class, msg_send};
        // SAFETY: NSData copies the bytes; NSImage is nil for bytes it cannot
        // read (checked); the image is retained by NSApp and released here.
        unsafe {
            let data: *mut AnyObject = msg_send![class!(NSData), dataWithBytes: png.as_ptr().cast::<c_void>(), length: png.len()];
            if data.is_null() {
                return;
            }
            let image: *mut AnyObject = msg_send![class!(NSImage), alloc];
            let image: *mut AnyObject = msg_send![image, initWithData: data];
            if image.is_null() {
                return;
            }
            let application: *mut AnyObject = msg_send![class!(NSApplication), sharedApplication];
            if !application.is_null() {
                let _: () = msg_send![application, setApplicationIconImage: image];
            }
            let _: () = msg_send![image, release];
        }
    }

    pub fn set(name: &str) {
        let identifier = cf_string("com.apple.LaunchServices");
        if identifier.is_null() {
            return;
        }
        // SAFETY: the bundle reference is not owned (Get rule); every symbol is
        // checked for null before use, and the function types are those
        // LaunchServices has declared for them since macOS 10.6 (as Chromium
        // calls them); `value` is released after the call.
        unsafe {
            let bundle = CFBundleGetBundleWithIdentifier(identifier);
            CFRelease(identifier);
            if bundle.is_null() {
                return;
            }
            let get_asn = symbol(bundle, "_LSGetCurrentApplicationASN", false);
            let set_item = symbol(bundle, "_LSSetApplicationInformationItem", false);
            let key = symbol(bundle, "_kLSDisplayNameKey", true).cast::<CFStringRef>();
            if get_asn.is_null() || set_item.is_null() || key.is_null() || (*key).is_null() {
                return;
            }
            let get_asn: GetCurrentApplicationAsn = std::mem::transmute(get_asn);
            let set_item: SetApplicationInformationItem = std::mem::transmute(set_item);
            let asn = get_asn();
            let value = cf_string(name);
            if asn.is_null() || value.is_null() {
                if !value.is_null() {
                    CFRelease(value);
                }
                return;
            }
            set_item(DEFAULT_SESSION, asn, *key, value, std::ptr::null_mut());
            CFRelease(value);
        }
    }
}

/// The name a tile process shows: its session's, bounded, or the app's.
fn process_name(title: &str) -> String {
    let name: String = title.trim().chars().filter(|character| !character.is_control()).take(80).collect();
    if name.is_empty() { "PzzaCode".to_string() } else { name }
}

/// Renames the calling tile window's process (its session was renamed).
#[tauri::command]
pub fn tile_window_rename(window: WebviewWindow, name: String) -> Result<(), String> {
    if !is_tile_window(window.label()) {
        return Err("Not a detached session window.".into());
    }
    let name = process_name(&name);
    window
        .run_on_main_thread(move || {
            #[cfg(target_os = "macos")]
            display_name::set(&name);
            #[cfg(not(target_os = "macos"))]
            let _ = name;
        })
        .map_err(|error| error.to_string())
}

/// The largest Dock icon a tile window may send (a 1024px PNG is far smaller).
const MAX_ICON_BYTES: usize = 8 * 1024 * 1024;
const PNG_SIGNATURE: &[u8] = b"\x89PNG\r\n\x1a\n";

/// Shows the PNG in the request body as the calling tile process's Dock icon
/// (its page draws it: the session's own ASCII field under the app's mark).
#[tauri::command]
pub fn tile_window_set_icon(window: WebviewWindow, request: tauri::ipc::Request<'_>) -> Result<(), String> {
    if !is_tile_window(window.label()) {
        return Err("Not a detached session window.".into());
    }
    let tauri::ipc::InvokeBody::Raw(png) = request.body() else {
        return Err("The icon must be sent as PNG bytes.".into());
    };
    if png.len() > MAX_ICON_BYTES || !png.starts_with(PNG_SIGNATURE) {
        return Err("Not a PNG icon.".into());
    }
    let png = png.clone();
    let bundle = icon_bundle(window.app_handle(), window.label(), &png);
    window
        .run_on_main_thread(move || {
            #[cfg(target_os = "macos")]
            if !bundle.is_some_and(|bundle| display_name::set_bundle_icon(&bundle)) {
                display_name::set_icon(&png);
            }
            #[cfg(not(target_os = "macos"))]
            let _ = (png, bundle);
        })
        .map_err(|error| error.to_string())
}

/// The icon as an .icns file: one 1024px PNG (`ic10`), which macOS scales.
fn icns(png: &[u8]) -> Option<Vec<u8>> {
    let chunk = u32::try_from(png.len() + 8).ok()?;
    let total = chunk.checked_add(8)?;
    let mut file = Vec::with_capacity(total as usize);
    file.extend_from_slice(b"icns");
    file.extend_from_slice(&total.to_be_bytes());
    file.extend_from_slice(b"ic10");
    file.extend_from_slice(&chunk.to_be_bytes());
    file.extend_from_slice(png);
    Some(file)
}

/// A bundle that is only an icon, for macOS to draw it as it draws apps'
/// (set_bundle_icon): an Info.plist, the icon, and an executable that only
/// exits (without one macOS marks the icon as an app that cannot open). Never
/// started; each icon gets a bundle of its own name, so macOS's icon cache
/// never serves an earlier one. Kept beside the window's launch link, and
/// removed with it.
fn icon_bundle(app: &AppHandle, label: &str, png: &[u8]) -> Option<PathBuf> {
    use std::os::unix::fs::OpenOptionsExt;
    let id = launch_folder(label);
    let folder = app.path().app_data_dir().ok()?.join(NAMED_LAUNCHES).join(&id).join("icon");
    let _ = std::fs::remove_dir_all(&folder);
    let stamp = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).ok()?.as_nanos();
    let bundle = folder.join(format!("{stamp}.app"));
    let contents = bundle.join("Contents");
    std::fs::create_dir_all(contents.join("MacOS")).ok()?;
    std::fs::create_dir_all(contents.join("Resources")).ok()?;
    std::fs::write(contents.join("Resources").join("Icon.icns"), icns(png)?).ok()?;
    let mut stub = std::fs::OpenOptions::new().write(true).create_new(true).mode(0o755).open(contents.join("MacOS").join("icon")).ok()?;
    stub.write_all(b"#!/bin/sh\nexit 0\n").ok()?;
    let plist = format!(
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">\n<plist version=\"1.0\"><dict>\n<key>CFBundleIdentifier</key><string>com.pzzacode.app.session-icon.{id}</string>\n<key>CFBundleName</key><string>PzzaCode</string>\n<key>CFBundlePackageType</key><string>APPL</string>\n<key>CFBundleExecutable</key><string>icon</string>\n<key>CFBundleIconFile</key><string>Icon</string>\n<key>LSUIElement</key><true/>\n</dict></plist>\n"
    );
    std::fs::write(contents.join("Info.plist"), plist).ok()?;
    Some(bundle)
}

fn open_window(app: &AppHandle, args: &TileArgs) -> tauri::Result<()> {
    // Setup runs on the main thread, as the rename must.
    #[cfg(target_os = "macos")]
    display_name::set(&process_name(&args.title));
    let title = if args.title.trim().is_empty() { "PzzaCode" } else { args.title.as_str() };
    let mut builder = WebviewWindowBuilder::new(app, &args.label, WebviewUrl::App("index.html".into()))
        .title(title)
        .min_inner_size(MIN_SIZE.0, MIN_SIZE.1)
        .accept_first_mouse(true)
        .transparent(true);
    #[cfg(target_os = "macos")]
    {
        builder = builder
            .title_bar_style(tauri::TitleBarStyle::Overlay)
            .hidden_title(true)
            .traffic_light_position(tauri::LogicalPosition::new(TRAFFIC_LIGHTS.0, TRAFFIC_LIGHTS.1));
        if let Some(mtm) = objc2::MainThreadMarker::new() {
            builder = builder.with_webview_configuration(crate::frame_rate::full_rate_configuration(mtm));
        }
    }
    builder = match usable_frame(app, args.frame) {
        Some(frame) => builder.inner_size(frame.width, frame.height).position(frame.x, frame.y),
        None => builder.inner_size(DEFAULT_SIZE.0, DEFAULT_SIZE.1).center(),
    };
    let window = builder.build()?;
    let _ = window.set_focus();
    Ok(())
}

/* ------------------------------------------------------------------ drag -- */

// A tile window is moved by its header with the native window drag, so macOS
// tiling (to a screen edge or corner) and window managers work on it as on
// any window; dropping it on the main window puts its tile back there. The
// drag runs in a modal loop that holds this process's events until it ends,
// but the main window is another process and keeps drawing: a thread of its
// own follows the pointer from CoreGraphics (thread safe) and streams it over
// the socket, and the main window highlights the workspace tab or grid under
// it and takes the drop (src/tileWindows.ts). The page starts it on the
// header's press, just before it starts the drag. Near a screen's edge the
// pointer is tiling the window, never dropping it.

/// How often a drag reads the pointer.
const DRAG_POLL: Duration = Duration::from_millis(16);
/// How often the main window hears where the pointer is.
const DRAG_REPORT: Duration = Duration::from_millis(32);
/// How far (points) the pointer must travel before a press counts as a drag, so a click on the header never drops.
const DRAG_THRESHOLD: f64 = 4.0;
/// How close (points) to a display's edge the pointer tiles the window rather than drops it; the top one covers the menu bar.
const TILE_EDGE: f64 = 12.0;
const TILE_TOP_EDGE: f64 = 32.0;

/// Tile windows whose drag is being followed.
#[derive(Default)]
pub struct TileWindowDrags(Mutex<std::collections::HashSet<String>>);

/// A screen point in points (global display space, top-left origin).
#[derive(Clone, Copy, Serialize)]
struct ScreenPoint {
    x: f64,
    y: f64,
}

#[cfg(target_os = "macos")]
mod pointer {
    use std::ffi::c_void;

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct CGPoint {
        x: f64,
        y: f64,
    }

    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" {
        fn CGEventCreate(source: *const c_void) -> *mut c_void;
        fn CGEventGetLocation(event: *mut c_void) -> CGPoint;
        fn CGEventSourceButtonState(state: i32, button: u32) -> bool;
    }

    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        fn CFRelease(object: *const c_void);
    }

    const COMBINED_SESSION_STATE: i32 = 0;
    const LEFT_BUTTON: u32 = 0;

    /// The pointer in global display points, and whether the primary button is down.
    pub fn read() -> Option<(super::ScreenPoint, bool)> {
        // SAFETY: CGEventCreate(NULL) returns a fresh event (or null) that is
        // released below; the CoreGraphics event calls are thread safe.
        unsafe {
            let event = CGEventCreate(std::ptr::null());
            if event.is_null() {
                return None;
            }
            let location = CGEventGetLocation(event);
            CFRelease(event);
            let pressed = CGEventSourceButtonState(COMBINED_SESSION_STATE, LEFT_BUTTON);
            Some((super::ScreenPoint { x: location.x, y: location.y }, pressed))
        }
    }
}

#[cfg(not(target_os = "macos"))]
mod pointer {
    pub fn read() -> Option<(super::ScreenPoint, bool)> {
        None
    }
}

/// A display's frame in global points.
#[derive(Clone, Copy)]
struct Display {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

/// Whether the pointer is where macOS tiles a dragged window: at a display's edge.
fn tiling(displays: &[Display], point: ScreenPoint) -> bool {
    displays.iter().any(|display| {
        let inside = point.x >= display.x && point.x < display.x + display.width && point.y >= display.y && point.y < display.y + display.height;
        inside
            && (point.x < display.x + TILE_EDGE
                || point.x >= display.x + display.width - TILE_EDGE
                || point.y < display.y + TILE_TOP_EDGE
                || point.y >= display.y + display.height - TILE_EDGE)
    })
}

/// Starts following the calling tile window's drag (its header was pressed;
/// the page starts the native drag once this returns).
#[tauri::command]
pub fn tile_window_drag_begin(app: AppHandle, window: WebviewWindow, drags: tauri::State<'_, TileWindowDrags>) -> Result<(), String> {
    let label = window.label().to_string();
    if !is_tile_window(&label) {
        return Err("Not a detached session window.".into());
    }
    // Read before the drag starts: during it this process's main thread is
    // busy, and every window or display call waits on it.
    let displays: Vec<Display> = app
        .available_monitors()
        .map_err(|error| error.to_string())?
        .iter()
        .map(|monitor| {
            let scale = monitor.scale_factor();
            let position = monitor.position().to_logical::<f64>(scale);
            let size = monitor.size().to_logical::<f64>(scale);
            Display { x: position.x, y: position.y, width: size.width, height: size.height }
        })
        .collect();
    {
        let mut active = drags.0.lock().map_err(|_| "Drag state is unavailable.".to_string())?;
        if !active.insert(label.clone()) {
            return Ok(());
        }
    }
    std::thread::spawn(move || {
        follow_drag(&app, &window, &displays);
        if let Ok(mut active) = app.state::<TileWindowDrags>().0.lock() {
            active.remove(window.label());
        }
    });
    Ok(())
}

fn follow_drag(app: &AppHandle, window: &WebviewWindow, displays: &[Display]) {
    let label = window.label().to_string();
    let Some((start, pressed)) = pointer::read() else { return };
    if !pressed {
        return;
    }
    let mut last = start;
    let mut dragging = false;
    let mut reported = std::time::Instant::now() - DRAG_REPORT;
    loop {
        std::thread::sleep(DRAG_POLL);
        let Some((point, pressed)) = pointer::read() else { break };
        if !pressed {
            break;
        }
        last = point;
        dragging = dragging || (point.x - start.x).hypot(point.y - start.y) >= DRAG_THRESHOLD;
        if dragging && reported.elapsed() >= DRAG_REPORT {
            reported = std::time::Instant::now();
            // At a display's edge macOS shows its tiling preview instead.
            let shown = if tiling(displays, point) { Value::Null } else { serde_json::json!(point) };
            to_main(app, "pzza:tile-window-drag-over", serde_json::json!({ "label": label, "point": shown }));
        }
    }
    if !dragging {
        return;
    }
    to_main(app, "pzza:tile-window-drag-over", serde_json::json!({ "label": label, "point": Value::Null }));
    // Tiled, minimized or put in full screen (its title bar buttons): no drop,
    // wherever the pointer was.
    if tiling(displays, last) {
        return;
    }
    let minimized = window.is_minimized().unwrap_or(false);
    let full_screen = window.is_fullscreen().unwrap_or(false);
    if minimized || full_screen || !window.is_visible().unwrap_or(true) {
        return;
    }
    to_main(app, "pzza:tile-window-drop", serde_json::json!({ "label": label, "x": last.x, "y": last.y }));
}

#[cfg(test)]
mod tests {
    use super::*;

    fn waiting() -> TileProcess {
        let process = Command::new("/bin/sleep").arg("30").stdin(Stdio::null()).spawn().unwrap();
        TileProcess { process, link: None, closing: false }
    }

    #[test]
    fn a_window_detached_again_while_its_old_process_closes_gets_a_new_one() {
        let mut state = HubState::default();
        state.processes.insert("tile-a".into(), waiting());
        let old = state.open("tile-a").expect("an open window is brought forward").process.id();

        state.processes.get_mut("tile-a").unwrap().closing = true;
        let reused = state.open("tile-a").is_some();
        state.processes.entry("tile-a".into()).or_insert_with(waiting);
        // The old process's connection ends only now.
        let closed = state.left("tile-a", old).is_some();
        for (_, mut entry) in state.processes.drain() {
            entry.process.kill().unwrap();
            entry.process.wait().unwrap();
        }
        assert!(!reused, "a closing window never counts as open");
        assert!(!closed, "the new window's tile stays detached");
    }
}
