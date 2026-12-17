//! Temporarily turn the main window into a borderless desktop-sized picker.
//! The editor is hidden before its still is captured, then its exact window
//! placement is restored when the selection is used or cancelled.

use std::{sync::Mutex, time::Duration};

use tauri::{LogicalSize, Manager, PhysicalPosition, PhysicalSize};

struct SavedWindow {
    position: PhysicalPosition<i32>,
    size: PhysicalSize<u32>,
    decorated: bool,
    always_on_top: bool,
    maximized: bool,
}

#[derive(Default)]
pub struct PickerWindowState(Mutex<Option<SavedWindow>>);

fn main_window(app: &tauri::AppHandle) -> Result<tauri::WebviewWindow, String> {
    app.get_webview_window("main")
        .ok_or("Main window is unavailable".into())
}

pub fn active(app: &tauri::AppHandle) -> bool {
    app.state::<PickerWindowState>()
        .0
        .lock()
        .map(|state| state.is_some())
        .unwrap_or(false)
}

pub fn begin(app: &tauri::AppHandle) -> Result<(), String> {
    let window = main_window(app)?;
    let saved = SavedWindow {
        position: window.outer_position().map_err(|error| error.to_string())?,
        size: window.inner_size().map_err(|error| error.to_string())?,
        decorated: window.is_decorated().map_err(|error| error.to_string())?,
        always_on_top: window
            .is_always_on_top()
            .map_err(|error| error.to_string())?,
        maximized: window.is_maximized().map_err(|error| error.to_string())?,
    };
    {
        let picker = app.state::<PickerWindowState>();
        let mut state = picker.0.lock().map_err(|error| error.to_string())?;
        if state.is_some() {
            return Err("A region is already being picked".into());
        }
        *state = Some(saved);
    }
    if let Err(error) = window.hide() {
        let _ = app
            .state::<PickerWindowState>()
            .0
            .lock()
            .map(|mut state| state.take());
        return Err(error.to_string());
    }
    // Give the compositor time to remove the editor before BitBlt takes its still.
    std::thread::sleep(Duration::from_millis(180));
    Ok(())
}

pub fn show(app: &tauri::AppHandle) -> Result<(), String> {
    if !active(app) {
        return Err("No region picker is active".into());
    }
    let window = main_window(app)?;
    let bounds = crate::capture::screen_bounds();
    let result = (|| {
        window.unmaximize().map_err(|error| error.to_string())?;
        window
            .set_min_size(None::<PhysicalSize<u32>>)
            .map_err(|error| error.to_string())?;
        window
            .set_decorations(false)
            .map_err(|error| error.to_string())?;
        window
            .set_always_on_top(true)
            .map_err(|error| error.to_string())?;
        window
            .set_position(PhysicalPosition::new(bounds.x, bounds.y))
            .map_err(|error| error.to_string())?;
        window
            .set_size(PhysicalSize::new(bounds.width, bounds.height))
            .map_err(|error| error.to_string())?;
        window.show().map_err(|error| error.to_string())?;
        window.set_focus().map_err(|error| error.to_string())?;
        Ok(())
    })();
    if result.is_err() {
        let _ = end(app);
    }
    result
}

pub fn end(app: &tauri::AppHandle) -> Result<(), String> {
    let saved = app
        .state::<PickerWindowState>()
        .0
        .lock()
        .map_err(|error| error.to_string())?
        .take();
    let Some(saved) = saved else {
        return Ok(());
    };
    let window = main_window(app)?;
    let _ = window.hide();
    let _ = window.set_always_on_top(saved.always_on_top);
    let _ = window.set_decorations(saved.decorated);
    let _ = window.set_min_size(Some(LogicalSize::new(1100.0, 680.0)));
    let _ = window.set_size(saved.size);
    let _ = window.set_position(saved.position);
    if saved.maximized {
        let _ = window.maximize();
    }
    window.show().map_err(|error| error.to_string())?;
    window.set_focus().map_err(|error| error.to_string())?;
    Ok(())
}
