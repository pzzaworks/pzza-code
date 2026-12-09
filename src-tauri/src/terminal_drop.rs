use serde::Serialize;
use std::collections::HashMap;
use std::fs::File;
use std::io::Read;
use std::path::{Component, Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime};
use tauri::{Emitter, Manager, Runtime};

const MAX_FILES: usize = 8;
const MAX_FILE_BYTES: u64 = 16 * 1024 * 1024;
const MAX_TOTAL_BYTES: u64 = 32 * 1024 * 1024;
const TTL: Duration = Duration::from_secs(60);

#[derive(Clone, Serialize)]
struct DroppedFile {
    name: String,
    path: String,
    size: u64,
}
struct GrantedFile {
    file: Option<File>,
    info: DroppedFile,
    modified: Option<SystemTime>,
}
struct Grant {
    window: String,
    created: Instant,
    files: Vec<GrantedFile>,
}
#[derive(Default)]
pub(crate) struct DropState(Mutex<HashMap<String, Grant>>);

#[derive(Clone, Serialize)]
struct DropNotice {
    id: String,
    files: Vec<DroppedFile>,
    // Every dropped path, files and folders alike, for terminals on this Mac:
    // they only paste the paths, so they need no read grant (and no size or
    // file-type limit). Empty when any path is unusable.
    paths: Vec<String>,
    x: f64,
    y: f64,
    error: Option<String>,
}

fn clean_name(value: &str) -> bool {
    !value.is_empty() && !value.chars().any(|c| c.is_control())
}

const MAX_PATHS: usize = 64;

// The dropped paths as text, all or nothing: absolute, valid Unicode, free of
// control characters and at most 4096 bytes each.
fn dropped_paths(paths: &[PathBuf]) -> Vec<String> {
    if paths.len() > MAX_PATHS {
        return Vec::new();
    }
    paths
        .iter()
        .map(|path| {
            path.to_str()
                .filter(|text| text.starts_with('/') && text.len() <= 4096 && clean_name(text))
                .map(str::to_owned)
        })
        .collect::<Option<Vec<_>>>()
        .unwrap_or_default()
}

// Walk with directory descriptors so swapping an ancestor for a symlink cannot
// redirect a validated OS drop to another file between checking and opening.
#[cfg(unix)]
fn open_regular(path: &Path) -> Result<File, String> {
    use std::ffi::CString;
    use std::os::fd::{AsRawFd, FromRawFd};
    use std::os::unix::ffi::OsStrExt;
    let components: Vec<_> = path.components().collect();
    if components.first() != Some(&Component::RootDir) || components.len() < 2 {
        return Err("Drop an absolute regular file path.".into());
    }
    let mut file = File::open("/").map_err(|_| "Cannot inspect the dropped file.")?;
    for (index, component) in components.iter().enumerate().skip(1) {
        let Component::Normal(name) = component else {
            return Err("Unsupported dropped path.".into());
        };
        let name = CString::new(name.as_bytes()).map_err(|_| "Invalid dropped filename.")?;
        let directory = index + 1 < components.len();
        let flags = libc::O_RDONLY
            | libc::O_CLOEXEC
            | libc::O_NOFOLLOW
            | libc::O_NONBLOCK
            | if directory { libc::O_DIRECTORY } else { 0 };
        // The parent descriptor remains alive for this entire openat call.
        let fd = unsafe { libc::openat(file.as_raw_fd(), name.as_ptr(), flags) };
        if fd < 0 {
            return Err("Cannot read the dropped file. Symlinks are not supported.".into());
        }
        file = unsafe { File::from_raw_fd(fd) };
    }
    if !file
        .metadata()
        .map_err(|_| "Cannot inspect the dropped file.")?
        .is_file()
    {
        return Err(
            "Only regular files can be sent to a terminal on another device, not folders.".into(),
        );
    }
    Ok(file)
}
#[cfg(not(unix))]
fn open_regular(_path: &Path) -> Result<File, String> {
    Err("Secure native file drops are not supported on this platform.".into())
}

fn grant_files(paths: &[PathBuf]) -> Result<Vec<GrantedFile>, String> {
    if paths.is_empty() || paths.len() > MAX_FILES {
        return Err("Drop between one and eight files.".into());
    }
    let mut total = 0;
    let mut files = Vec::new();
    for path in paths {
        let text = path
            .to_str()
            .ok_or("Dropped filenames must be valid Unicode.")?;
        let name = path
            .file_name()
            .and_then(|s| s.to_str())
            .ok_or("Invalid dropped filename.")?;
        if text.len() > 4096 || name.len() > 255 || !clean_name(text) || !clean_name(name) {
            return Err("Dropped filenames contain unsupported characters or are too long.".into());
        }
        let file = open_regular(path)?;
        let metadata = file
            .metadata()
            .map_err(|_| "Cannot inspect the dropped file.")?;
        total += metadata.len();
        if metadata.len() > MAX_FILE_BYTES || total > MAX_TOTAL_BYTES {
            return Err("Drop files up to 16 MiB each and 32 MiB total.".into());
        }
        files.push(GrantedFile {
            file: Some(file),
            modified: metadata.modified().ok(),
            info: DroppedFile {
                name: name.into(),
                path: text.into(),
                size: metadata.len(),
            },
        });
    }
    Ok(files)
}

fn take_file(
    state: &DropState,
    window: &str,
    id: &str,
    index: usize,
) -> Result<GrantedFile, String> {
    let mut grants = state
        .0
        .lock()
        .map_err(|_| "Drop capability is unavailable.")?;
    grants.retain(|_, grant| grant.created.elapsed() < TTL);
    let grant = grants
        .get_mut(id)
        .filter(|grant| grant.window == window)
        .ok_or("The native drop expired. Drop the files again.")?;
    let file = grant
        .files
        .get_mut(index)
        .ok_or("Invalid dropped file index.")?;
    Ok(GrantedFile {
        file: Some(
            file.file
                .take()
                .ok_or("This dropped file was already read.")?,
        ),
        info: file.info.clone(),
        modified: file.modified,
    })
}

#[tauri::command]
pub async fn read_dropped_file(
    window: tauri::Window,
    state: tauri::State<'_, DropState>,
    id: String,
    index: usize,
) -> Result<tauri::ipc::Response, String> {
    let granted = take_file(&state, window.label(), &id, index)?;
    tauri::async_runtime::spawn_blocking(move || {
        let mut file = granted.file.ok_or("The dropped file is unavailable.")?;
        let metadata = file
            .metadata()
            .map_err(|_| "Cannot inspect the dropped file.")?;
        if metadata.len() != granted.info.size || metadata.modified().ok() != granted.modified {
            return Err("The dropped file changed. Drop it again.".into());
        }
        let mut bytes = Vec::new();
        (&mut file)
            .take(granted.info.size + 1)
            .read_to_end(&mut bytes)
            .map_err(|_| "Cannot read the dropped file.")?;
        let after = file
            .metadata()
            .map_err(|_| "Cannot inspect the dropped file.")?;
        if bytes.len() as u64 != granted.info.size
            || after.len() != granted.info.size
            || after.modified().ok() != granted.modified
        {
            return Err("The dropped file changed while reading. Drop it again.".into());
        }
        Ok(tauri::ipc::Response::new(bytes))
    })
    .await
    .map_err(|_| "Could not read the dropped file.".to_string())?
}

#[tauri::command]
pub fn release_drop(
    window: tauri::Window,
    state: tauri::State<'_, DropState>,
    id: String,
) -> Result<(), String> {
    let mut grants = state
        .0
        .lock()
        .map_err(|_| "Drop capability is unavailable.")?;
    if grants
        .get(&id)
        .is_some_and(|grant| grant.window == window.label())
    {
        grants.remove(&id);
    }
    Ok(())
}

// The native runtime consumes even non-file drags when file handling is enabled.
// Preserve HTML DnD by routing those through WebKit without changing the view's
// runtime/KVO class. This module is also exercised by the isolated native test.
#[cfg(target_os = "macos")]
#[path = "terminal_drop/macos.rs"]
mod macos_selective;

pub fn init<R: Runtime>() -> tauri::plugin::TauriPlugin<R> {
    tauri::plugin::Builder::new("terminal-drop")
        .setup(|app, _| {
            app.manage(DropState::default());
            Ok(())
        })
        .on_webview_ready(|webview| {
            #[cfg(target_os = "macos")]
            if let Err(error) = webview.with_webview(|native| {
                if let Err(error) = unsafe { macos_selective::install(native.inner()) } {
                    eprintln!("Native file drop setup failed: {error}");
                }
            }) {
                eprintln!("Native file drop setup failed: {error}");
            }
            #[cfg(not(target_os = "macos"))]
            let _ = webview;
        })
        .on_event(|app, event| {
            let tauri::RunEvent::WindowEvent { label, event, .. } = event else {
                return;
            };
            let state = app.state::<DropState>();
            if matches!(event, tauri::WindowEvent::Destroyed) {
                if let Ok(mut grants) = state.0.lock() {
                    grants.retain(|_, grant| &grant.window != label);
                }
                return;
            }
            let tauri::WindowEvent::DragDrop(tauri::DragDropEvent::Drop { paths, position }) =
                event
            else {
                return;
            };
            if paths.is_empty() {
                return;
            }
            let Some(window) = app.get_webview_window(label) else {
                return;
            };
            // The user dropped these onto the app, so the editor may open
            // them even outside home (folderDrop.ts opens what missed every
            // terminal). The grant is made here, from the OS event itself;
            // nothing the page sends can make one.
            crate::agent::grant_opened(
                app,
                &crate::open_files::accepted_paths(paths.iter().cloned()),
            );
            // Cocoa draggingLocation/frame use logical points in the installed
            // runtime; other backends provide physical coordinates.
            #[cfg(target_os = "macos")]
            let scale = 1.0;
            #[cfg(not(target_os = "macos"))]
            let scale = window.scale_factor().unwrap_or(1.0);
            let mut notice = DropNotice {
                id: String::new(),
                files: Vec::new(),
                paths: dropped_paths(paths),
                x: position.x as f64 / scale,
                y: position.y as f64 / scale,
                error: None,
            };
            match grant_files(paths) {
                Ok(files) => {
                    if let Some(id) = crate::agent::random_hex(16) {
                        if let Ok(mut grants) = state.0.lock() {
                            grants.retain(|_, grant| grant.created.elapsed() < TTL);
                            if grants.len() >= 4 {
                                notice.error = Some(
                                    "Finish the current file drops before dropping more files."
                                        .into(),
                                );
                            } else {
                                notice.id = id.clone();
                                notice.files = files.iter().map(|file| file.info.clone()).collect();
                                grants.insert(
                                    id,
                                    Grant {
                                        window: label.clone(),
                                        created: Instant::now(),
                                        files,
                                    },
                                );
                            }
                        } else {
                            notice.error = Some("Drop capability is unavailable.".into());
                        }
                    } else {
                        notice.error = Some("Cannot authorize the native file drop.".into());
                    }
                }
                Err(error) => notice.error = Some(error),
            }
            // Only the window the files were dropped on: its coordinates mean
            // nothing in another window (a detached session window, say).
            let _ = window.emit_to(
                tauri::EventTarget::labeled(label.clone()),
                "pzza:terminal-drop",
                notice,
            );
        })
        .build()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    #[test]
    fn dropped_paths_keep_folders_and_reject_unusable_paths() {
        let folder = PathBuf::from("/tmp/some folder");
        let file = PathBuf::from("/tmp/a ' quoted.txt");
        assert_eq!(
            dropped_paths(&[folder.clone(), file.clone()]),
            vec!["/tmp/some folder".to_string(), "/tmp/a ' quoted.txt".to_string()]
        );
        assert!(dropped_paths(&[folder.clone(), PathBuf::from("relative")]).is_empty());
        assert!(dropped_paths(&[PathBuf::from("/tmp/line\nbreak")]).is_empty());
        assert!(dropped_paths(&vec![folder; MAX_PATHS + 1]).is_empty());
    }
    #[test]
    fn only_actual_regular_drop_handles_can_be_read_once() {
        let root = std::env::temp_dir().canonicalize().unwrap().join(format!(
            "pzza-drop-{}",
            crate::agent::random_hex(8).unwrap()
        ));
        fs::create_dir(&root).unwrap();
        let path = root.join("a ' quoted.txt");
        fs::write(&path, b"original").unwrap();
        let files = grant_files(&[path.clone()]).unwrap();
        let state = DropState::default();
        state.0.lock().unwrap().insert(
            "drop".into(),
            Grant {
                window: "main".into(),
                created: Instant::now(),
                files,
            },
        );
        assert!(take_file(&state, "other", "drop", 0).is_err());
        assert!(take_file(&state, "main", "not-a-drop", 0).is_err());
        let mut granted = take_file(&state, "main", "drop", 0).unwrap();
        assert!(take_file(&state, "main", "drop", 0).is_err());
        fs::rename(&path, root.join("old")).unwrap();
        fs::write(&path, b"replacement").unwrap();
        let mut text = String::new();
        granted
            .file
            .take()
            .unwrap()
            .read_to_string(&mut text)
            .unwrap();
        assert_eq!(text, "original");
        assert!(grant_files(&[root.clone()]).is_err());
        assert!(grant_files(&vec![path.clone(); 9]).is_err());
        assert!(grant_files(&[root.join("control\nname")]).is_err());
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&path, root.join("link")).unwrap();
            assert!(grant_files(&[root.join("link")]).is_err());
            std::os::unix::fs::symlink(&root, root.join("parent-link")).unwrap();
            assert!(grant_files(&[root.join("parent-link/a ' quoted.txt")]).is_err());
        }
        File::create(&path)
            .unwrap()
            .set_len(MAX_FILE_BYTES + 1)
            .unwrap();
        assert!(grant_files(&[path]).is_err());
        fs::remove_dir_all(root).unwrap();
    }
}
