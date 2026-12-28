//! Saves text the page exports (workspaces, snapshots) as a file: a native
//! save panel (NSSavePanel) picks where, then the file is written here. The
//! page never names a path, only a suggested file name, so nothing is written
//! that the user did not choose.

use std::path::Path;
#[cfg(target_os = "macos")]
use std::path::PathBuf;
use tauri::AppHandle;

/// Far above any export; a larger one is a mistake.
const MAX_CONTENTS: usize = 16 * 1024 * 1024;

/// A plain file name: no folders, no hidden files, no control characters.
fn valid_name(name: &str) -> bool {
    !name.is_empty() && name.len() <= 255 && !name.starts_with('.') && !name.chars().any(|c| c == '/' || c == ':' || c.is_control())
}

fn write(path: &Path, contents: &str) -> Result<(), String> {
    std::fs::write(path, contents).map_err(|error| format!("Could not save the file: {error}"))
}

/// Asks where to save `contents`, suggesting `name`. False when cancelled.
#[tauri::command]
pub async fn save_text_file(app: AppHandle, name: String, contents: String) -> Result<bool, String> {
    if !valid_name(&name) {
        return Err("This file name cannot be used.".into());
    }
    if contents.len() > MAX_CONTENTS {
        return Err("This is too large to export.".into());
    }
    #[cfg(target_os = "macos")]
    {
        let (sender, receiver) = std::sync::mpsc::channel::<Option<PathBuf>>();
        let handle = app.clone();
        app.run_on_main_thread(move || macos::show(&handle, &name, sender)).map_err(|error| error.to_string())?;
        // Waits off the main thread, which keeps running while the panel is up.
        tauri::async_runtime::spawn_blocking(move || match receiver.recv() {
            Ok(Some(path)) => write(&path, &contents).map(|()| true),
            Ok(None) => Ok(false),
            Err(_) => Err("The save panel could not be shown.".into()),
        })
        .await
        .map_err(|error| error.to_string())?
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (app, write);
        Err("Saving a file is only available on macOS".into())
    }
}

#[cfg(target_os = "macos")]
mod macos {
    use crate::open_files::macos::{ns_string, rust_string};
    use crate::open_panel::macos::sheet_window;
    use objc2::rc::{autoreleasepool, Retained};
    use objc2::runtime::AnyObject;
    use objc2::{class, msg_send};
    use std::path::PathBuf;
    use std::sync::mpsc::Sender;
    use tauri::AppHandle;

    /// NSModalResponseOK: the user pressed Save.
    const RESPONSE_OK: isize = 1;

    fn chosen_path(panel: &AnyObject) -> Option<PathBuf> {
        let url: Option<Retained<AnyObject>> = unsafe { msg_send![panel, URL] };
        let url = url?;
        let path: Option<Retained<AnyObject>> = unsafe { msg_send![&*url, path] };
        path.as_deref().and_then(rust_string).map(PathBuf::from)
    }

    /// Runs on the main thread. AppKit itself asks before replacing a file.
    pub fn show(app: &AppHandle, name: &str, answer: Sender<Option<PathBuf>>) {
        autoreleasepool(|_| {
            let panel: Retained<AnyObject> = unsafe { msg_send![class!(NSSavePanel), savePanel] };
            if let Some(name) = ns_string(name) {
                let _: () = unsafe { msg_send![&*panel, setNameFieldStringValue: &*name] };
            }
            let _: () = unsafe { msg_send![&*panel, setCanCreateDirectories: true] };
            let source = panel.clone();
            // The block keeps the panel alive until it answers; AppKit drops
            // the block once it has run, which releases the panel.
            let handler = block2::RcBlock::new(move |response: isize| {
                let _ = answer.send((response == RESPONSE_OK).then(|| chosen_path(&source)).flatten());
            });
            match sheet_window(app) {
                Some(window) => {
                    let window = unsafe { &*window };
                    let _: () = unsafe { msg_send![&*panel, beginSheetModalForWindow: window, completionHandler: &*handler] };
                }
                None => {
                    let _: () = unsafe { msg_send![&*panel, beginWithCompletionHandler: &*handler] };
                }
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_plain_file_names_are_suggested() {
        assert!(valid_name("PzzaCode workspaces.json"));
        for name in ["", ".hidden", "../x.json", "a/b.json", "a:b.json", "a\nb.json"] {
            assert!(!valid_name(name), "{name:?}");
        }
        assert!(!valid_name(&"a".repeat(256)));
    }

    #[test]
    fn writes_the_file_and_reports_a_folder_that_is_gone() {
        let directory = std::env::temp_dir().join(format!("pzza-save-panel-{}", std::process::id()));
        std::fs::create_dir_all(&directory).unwrap();
        let file = directory.join("export.json");
        write(&file, "{}").unwrap();
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "{}");
        std::fs::remove_dir_all(&directory).unwrap();
        assert!(write(&file, "{}").is_err());
    }
}
