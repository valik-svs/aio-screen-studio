//! The main window exists only while something needs it.
//!
//! A hidden window still holds WebView2, which was most of the app's memory
//! (about 850 MB measured). While the daemon draws the applied theme nothing
//! needs that, so a window that is hidden then is closed, and a click in the
//! tray builds a new one.

use std::sync::atomic::Ordering;

use tauri::{Manager, WebviewWindowBuilder};

use crate::commands::AppState;
use crate::playback::PlaybackState;

const MAIN: &str = "main";

/// A hidden window has work only when it draws the panel itself: the editor's
/// live preview, or a theme the daemon cannot draw. Unsaved edits keep it too,
/// or closing to the tray would throw them away.
pub fn needed(app: &tauri::AppHandle, playback: &PlaybackState) -> bool {
    let unsaved = app.state::<AppState>().unsaved_work.load(Ordering::Relaxed);
    unsaved || playback.previewing || (playback.applied.is_some() && !playback.daemon && !playback.paused)
}

/// Closes the hidden window when it has nothing to do, or builds a hidden one
/// when the panel needs it to draw. A window on screen is never touched.
pub fn sync(app: &tauri::AppHandle, needed: bool) {
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || match handle.get_webview_window(MAIN) {
        Some(window) => {
            let hidden = !window.is_visible().unwrap_or(true);
            if hidden && !needed && !crate::region_picker::active(&handle) {
                crate::diagnostics::record(&handle, "window.released", "daemon draws the panel");
                let _ = window.destroy();
            }
        }
        None if needed => {
            crate::diagnostics::record(&handle, "window.rebuilt", "hidden, to draw the panel");
            if let Err(error) = build(&handle, false) {
                eprintln!("Window: {error}");
            }
        }
        None => {}
    });
}

/// Same as `sync`, reading the playback state itself. Not for a caller that
/// holds the playback lock.
pub fn sync_now(app: &tauri::AppHandle) {
    let needed = match app.state::<AppState>().playback.lock() {
        Ok(playback) => needed(app, &playback),
        Err(_) => true,
    };
    sync(app, needed);
}

/// Brings the window up, building it again when it was closed.
pub fn show(app: &tauri::AppHandle) {
    app.state::<AppState>().window_closed.store(false, Ordering::Relaxed);
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        let window = match handle.get_webview_window(MAIN) {
            Some(window) => window,
            None => match build(&handle, true) {
                Ok(window) => window,
                Err(error) => {
                    eprintln!("Window: {error}");
                    return;
                }
            },
        };
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    });
}

fn build(app: &tauri::AppHandle, visible: bool) -> Result<tauri::WebviewWindow, String> {
    let config = app
        .config()
        .app
        .windows
        .iter()
        .find(|window| window.label == MAIN)
        .ok_or("No main window in the configuration")?
        .clone();
    WebviewWindowBuilder::from_config(app, &config)
        .map_err(|error| error.to_string())?
        .visible(visible)
        .build()
        .map_err(|error| error.to_string())
}
