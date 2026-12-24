//! Screen and window capture for the capture layer.
//!
//! The pictures themselves are taken by `grab`, the same code the daemon uses
//! for an applied theme. Here they are for the editor, and for the still a
//! region is picked on, which may be larger for legibility.

#[path = "../../daemon/src/capture.rs"]
mod grab;

use serde::{Deserialize, Serialize};

/// The rectangle covering every monitor, in the coordinates BitBlt expects.
///
/// The webview only knows about the monitor it sits on, so a region on a second
/// screen could not be described from there at all — and a screen left of the
/// primary one has negative coordinates, which is exactly what `window.screen`
/// cannot express.
#[derive(Serialize, Clone, Copy)]
pub struct ScreenBounds {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
}

pub fn screen_bounds() -> ScreenBounds {
    use windows::Win32::UI::WindowsAndMessaging::{
        GetSystemMetrics, SM_CXVIRTUALSCREEN, SM_CYVIRTUALSCREEN, SM_XVIRTUALSCREEN,
        SM_YVIRTUALSCREEN,
    };
    unsafe {
        let width = GetSystemMetrics(SM_CXVIRTUALSCREEN);
        let height = GetSystemMetrics(SM_CYVIRTUALSCREEN);
        ScreenBounds {
            x: GetSystemMetrics(SM_XVIRTUALSCREEN),
            y: GetSystemMetrics(SM_YVIRTUALSCREEN),
            width: width.max(1) as u32,
            height: height.max(1) as u32,
        }
    }
}

/// One still for picking a region may be larger than an LCD frame. Keep a
/// ceiling so a multi-monitor desktop cannot allocate an unbounded IPC body.
const MAX_PICKER_SIDE: u32 = 4096;

#[derive(Serialize)]
pub struct WindowInfo {
    /// Window handle as a string: JSON numbers cannot hold a 64-bit handle safely.
    pub id: String,
    pub title: String,
}

#[derive(Deserialize)]
pub struct CaptureRequest {
    /// "window" or "monitor".
    pub kind: String,
    #[serde(default)]
    pub window_id: String,
    #[serde(default)]
    pub x: i32,
    #[serde(default)]
    pub y: i32,
    #[serde(default)]
    pub width: u32,
    #[serde(default)]
    pub height: u32,
    /// The layer's box and how the picture is fitted into it.
    #[serde(default)]
    pub shown_width: f32,
    #[serde(default)]
    pub shown_height: f32,
    #[serde(default)]
    pub fit: String,
    #[serde(default)]
    pub picker: bool,
}

/// One picture. `None` while a window is minimised or not answering.
pub fn capture(request: &CaptureRequest) -> Result<Option<grab::Shot>, String> {
    let source = if request.kind == "window" {
        grab::Source::Window(request.window_id.parse().map_err(|_| "Window id is not a handle".to_string())?)
    } else {
        grab::Source::Region { x: request.x, y: request.y, width: request.width, height: request.height }
    };
    grab::Grabber::new().grab(&source, |(width, height)| {
        if request.picker {
            let scale = (MAX_PICKER_SIDE as f32 / width.max(height) as f32).min(1.0);
            let side = |from: u32| ((from as f32 * scale).round() as u32).max(1);
            return (side(width), side(height));
        }
        grab::shown_size((width, height), (request.shown_width, request.shown_height), &request.fit)
    })
}

#[cfg(target_os = "windows")]
mod windows_impl {
    use super::WindowInfo;

    use windows::core::BOOL;
    use windows::Win32::Foundation::{HWND, LPARAM, RECT};
    use windows::Win32::UI::WindowsAndMessaging::{
        EnumWindows, GetWindowRect, GetWindowTextLengthW, GetWindowTextW, IsIconic, IsWindowVisible,
    };

    unsafe extern "system" fn collect_window(handle: HWND, param: LPARAM) -> BOOL {
        let windows = &mut *(param.0 as *mut Vec<WindowInfo>);

        // Only windows a person can actually see and point at.
        if !IsWindowVisible(handle).as_bool() || IsIconic(handle).as_bool() {
            return BOOL(1);
        }
        let length = GetWindowTextLengthW(handle);
        if length <= 0 {
            return BOOL(1);
        }
        let mut buffer = vec![0u16; (length + 1) as usize];
        let written = GetWindowTextW(handle, &mut buffer);
        if written <= 0 {
            return BOOL(1);
        }
        let title = String::from_utf16_lossy(&buffer[..written as usize]);

        let mut rect = RECT::default();
        if GetWindowRect(handle, &mut rect).is_err() {
            return BOOL(1);
        }
        if rect.right - rect.left < 80 || rect.bottom - rect.top < 80 {
            return BOOL(1);
        }

        windows.push(WindowInfo {
            id: (handle.0 as isize).to_string(),
            title,
        });
        BOOL(1)
    }

    /// Open, visible, titled windows — the only ones worth offering as a source.
    pub fn list_windows() -> Vec<WindowInfo> {
        let mut windows: Vec<WindowInfo> = Vec::new();
        unsafe {
            let _ = EnumWindows(
                Some(collect_window),
                LPARAM(&mut windows as *mut Vec<WindowInfo> as isize),
            );
        }
        windows.sort_by(|a, b| a.title.to_lowercase().cmp(&b.title.to_lowercase()));
        windows
    }
}

#[cfg(target_os = "windows")]
pub use windows_impl::list_windows;

#[cfg(not(target_os = "windows"))]
pub fn list_windows() -> Vec<WindowInfo> {
    Vec::new()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Hardware check: needs a desktop session with visible windows.
    /// Run with `cargo test --lib -- --ignored capture`.
    #[test]
    #[ignore]
    fn lists_open_windows_and_captures_a_screen_region() {
        let windows = list_windows();
        assert!(!windows.is_empty(), "no visible windows were listed");
        assert!(windows.iter().all(|window| !window.title.trim().is_empty()));

        let frame = capture(&CaptureRequest {
            kind: "monitor".into(),
            window_id: String::new(),
            x: 0,
            y: 0,
            width: 240,
            height: 240,
            shown_width: 320.0,
            shown_height: 320.0,
            fit: "cover".into(),
            picker: false,
        })
        .expect("screen region capture failed")
        .expect("a region is always there");

        assert_eq!(frame.width, 240);
        assert_eq!(frame.height, 240);
        assert_eq!(frame.rgba.len(), (240 * 240 * 4) as usize);
        assert!(frame.rgba.chunks(4).all(|pixel| pixel[3] == 255));
        // A real desktop is never a single flat colour.
        let first = &frame.rgba[0..3];
        assert!(
            frame.rgba.chunks(4).any(|pixel| pixel[0..3] != *first),
            "the captured region has no variation at all"
        );
    }
}
