//! Port forwarding: the listening ports of one remote device, mirrored onto
//! this Mac's loopback over the app's shared ssh connection. The web view only
//! says which device (src/state/forwarding.ts); keeping it working is up to
//! the keeper, which also tells the main window about every change.

use tauri::{Emitter, Manager};

mod keeper;
mod link;

use crate::open_files::MAIN_WINDOW;
use keeper::{ForwardStatus, Keeper, Source};

const STATUS_EVENT: &str = "forward-status";

#[derive(Default)]
pub struct ForwardState {
    keeper: Keeper,
}

/// Keeps `source` forwarded from now on, or stops forwarding when it is null.
/// Only the main window may: a detached session window is a process of its own,
/// which would run a second keeper on the same connection.
#[tauri::command]
pub async fn forward_keep(
    window: tauri::WebviewWindow,
    state: tauri::State<'_, ForwardState>,
    source: Option<Source>,
) -> Result<ForwardStatus, String> {
    if window.label() != MAIN_WINDOW {
        return Err("Ports are forwarded by the main window.".into());
    }
    // One starting with `-` would reach ssh as an option (e.g. -oProxyCommand=...).
    if let Some(source) = source.as_ref().filter(|source| !crate::pane_mode::valid_host(&source.host)) {
        return Err(format!("invalid host: {}", source.host));
    }
    let keeper = state.keeper.clone();
    let app = window.app_handle().clone();
    tauri::async_runtime::spawn_blocking(move || {
        keeper.keep(source, move |status| {
            let _ = app.emit_to(MAIN_WINDOW, STATUS_EVENT, status);
        })
    })
    .await
    .map_err(|error| error.to_string())?
}

/// Checks the forwards right now instead of at the next turn.
#[tauri::command]
pub async fn forward_check(state: tauri::State<'_, ForwardState>) -> Result<ForwardStatus, String> {
    let keeper = state.keeper.clone();
    tauri::async_runtime::spawn_blocking(move || keeper.check()).await.map_err(|error| error.to_string())
}
