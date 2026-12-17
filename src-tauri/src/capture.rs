//! Screen and window capture for the capture layer.
//!
//! GDI only: `PrintWindow` for a window, `BitBlt` from the screen for a monitor
//! region. Live LCD frames come back as RGBA at no more than 320 px on the
//! long side. A one-off region-picker still may be larger for legibility.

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

/// The LCD's own size: capturing larger than this only costs time.
const MAX_SIDE: u32 = 320;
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
    #[serde(default)]
    pub picker: bool,
}

pub struct CaptureFrame {
    pub width: u32,
    pub height: u32,
    pub rgba: Vec<u8>,
}

#[cfg(target_os = "windows")]
mod windows_impl {
    use super::{CaptureFrame, CaptureRequest, WindowInfo, MAX_PICKER_SIDE, MAX_SIDE};

    use windows::core::BOOL;
    use windows::Win32::Foundation::{HWND, LPARAM, RECT};
    use windows::Win32::Graphics::Gdi::{
        BitBlt, CreateCompatibleBitmap, CreateCompatibleDC, DeleteDC, DeleteObject, GetDC,
        GetDIBits, ReleaseDC, SelectObject, BITMAPINFO, BITMAPINFOHEADER, BI_RGB, DIB_RGB_COLORS,
        HDC, SRCCOPY,
    };
    // PrintWindow lives under Storage::Xps in the Windows metadata, not with the
    // other window calls.
    use windows::Win32::Storage::Xps::{PrintWindow, PRINT_WINDOW_FLAGS};

    /// PW_RENDERFULLCONTENT: the crate only ships PW_CLIENTONLY, so name it here.
    const PW_RENDERFULLCONTENT: PRINT_WINDOW_FLAGS = PRINT_WINDOW_FLAGS(2);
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

    /// Nearest-neighbour downscale to at most `MAX_SIDE`; BGRA becomes RGBA on the way.
    fn to_rgba(source: &[u8], width: u32, height: u32, max_side: u32) -> CaptureFrame {
        let scale = (max_side as f32 / width.max(height) as f32).min(1.0);
        let out_width = ((width as f32 * scale).round() as u32).max(1);
        let out_height = ((height as f32 * scale).round() as u32).max(1);
        let mut rgba = vec![0u8; (out_width * out_height * 4) as usize];

        for y in 0..out_height {
            // GDI hands back a bottom-up bitmap, so rows are read in reverse.
            let source_y = height - 1 - ((y as f32 / scale).floor() as u32).min(height - 1);
            for x in 0..out_width {
                let source_x = ((x as f32 / scale).floor() as u32).min(width - 1);
                let from = ((source_y * width + source_x) * 4) as usize;
                let into = ((y * out_width + x) * 4) as usize;
                if from + 3 >= source.len() {
                    continue;
                }
                rgba[into] = source[from + 2];
                rgba[into + 1] = source[from + 1];
                rgba[into + 2] = source[from];
                rgba[into + 3] = 255;
            }
        }

        CaptureFrame {
            width: out_width,
            height: out_height,
            rgba,
        }
    }

    unsafe fn read_pixels(
        memory_dc: HDC,
        bitmap: windows::Win32::Graphics::Gdi::HBITMAP,
        width: u32,
        height: u32,
    ) -> Result<Vec<u8>, String> {
        let mut info = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: width as i32,
                biHeight: height as i32,
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB.0,
                ..Default::default()
            },
            ..Default::default()
        };

        let mut pixels = vec![0u8; (width * height * 4) as usize];
        let copied = GetDIBits(
            memory_dc,
            bitmap,
            0,
            height,
            Some(pixels.as_mut_ptr() as *mut core::ffi::c_void),
            &mut info,
            DIB_RGB_COLORS,
        );
        if copied == 0 {
            return Err("The captured bitmap could not be read".into());
        }
        Ok(pixels)
    }

    pub fn capture(request: &CaptureRequest) -> Result<CaptureFrame, String> {
        unsafe {
            if request.kind == "window" {
                let raw: isize = request
                    .window_id
                    .parse()
                    .map_err(|_| "Window id is not a handle".to_string())?;
                let handle = HWND(raw as *mut _);
                if !IsWindowVisible(handle).as_bool() {
                    return Err("App not started".into());
                }

                let mut rect = RECT::default();
                GetWindowRect(handle, &mut rect).map_err(|error| error.to_string())?;
                let width = (rect.right - rect.left).max(1) as u32;
                let height = (rect.bottom - rect.top).max(1) as u32;

                let screen_dc = GetDC(None);
                let memory_dc = CreateCompatibleDC(Some(screen_dc));
                let bitmap = CreateCompatibleBitmap(screen_dc, width as i32, height as i32);
                let previous = SelectObject(memory_dc, bitmap.into());

                // RENDERFULLCONTENT also captures windows drawn by the compositor.
                let printed = PrintWindow(handle, memory_dc, PW_RENDERFULLCONTENT).as_bool();
                let pixels = if printed {
                    read_pixels(memory_dc, bitmap, width, height)
                } else {
                    Err("The window refused to be captured".to_string())
                };

                SelectObject(memory_dc, previous);
                let _ = DeleteObject(bitmap.into());
                let _ = DeleteDC(memory_dc);
                ReleaseDC(None, screen_dc);

                return pixels.map(|data| to_rgba(&data, width, height, MAX_SIDE));
            }

            let width = request.width.max(1);
            let height = request.height.max(1);
            let screen_dc = GetDC(None);
            let memory_dc = CreateCompatibleDC(Some(screen_dc));
            let bitmap = CreateCompatibleBitmap(screen_dc, width as i32, height as i32);
            let previous = SelectObject(memory_dc, bitmap.into());

            let copied = BitBlt(
                memory_dc,
                0,
                0,
                width as i32,
                height as i32,
                Some(screen_dc),
                request.x,
                request.y,
                SRCCOPY,
            );
            let pixels = if copied.is_ok() {
                read_pixels(memory_dc, bitmap, width, height)
            } else {
                Err("The screen region could not be copied".to_string())
            };

            SelectObject(memory_dc, previous);
            let _ = DeleteObject(bitmap.into());
            let _ = DeleteDC(memory_dc);
            ReleaseDC(None, screen_dc);

            let max_side = if request.picker { MAX_PICKER_SIDE } else { MAX_SIDE };
            pixels.map(|data| to_rgba(&data, width, height, max_side))
        }
    }
}

#[cfg(target_os = "windows")]
pub use windows_impl::{capture, list_windows};

#[cfg(not(target_os = "windows"))]
pub fn list_windows() -> Vec<WindowInfo> {
    Vec::new()
}

#[cfg(not(target_os = "windows"))]
pub fn capture(_request: &CaptureRequest) -> Result<CaptureFrame, String> {
    Err("Capture is only implemented on Windows".into())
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
            picker: false,
        })
        .expect("screen region capture failed");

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
