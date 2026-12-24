//! One picture of a window or of a part of the screen, shrunk to the size it is
//! shown at.
//!
//! GDI only. Windows shrinks the picture itself, so only the few pixels that
//! are shown are ever copied out, and the bitmaps are kept between pictures.
//!
//! The app and the daemon are built from this same file.

/// Longest side of a picture. Only a layer zoomed far past the panel needs more.
const MAX_SIDE: f32 = 1280.0;

#[derive(Clone, PartialEq, Debug)]
pub enum Source {
    /// A window, by its handle.
    Window(isize),
    /// A part of the desktop, in physical pixels; negative left of the main monitor.
    Region { x: i32, y: i32, width: u32, height: u32 },
}

pub struct Shot {
    pub width: u32,
    pub height: u32,
    pub rgba: Vec<u8>,
}

/// The size `source` is drawn at inside a box, and never more than it has.
pub fn shown_size(source: (u32, u32), (width, height): (f32, f32), fit: &str) -> (u32, u32) {
    let (sx, sy) = (width / source.0 as f32, height / source.1 as f32);
    let (sx, sy) = match fit {
        "stretch" => (sx, sy),
        "cover" => (sx.max(sy), sx.max(sy)),
        _ => (sx.min(sy), sx.min(sy)),
    };
    let (w, h) = (source.0 as f32 * sx.min(1.0), source.1 as f32 * sy.min(1.0));
    // Both sides alike: the picture is fitted again by its shape.
    let k = (MAX_SIDE / w.max(h)).min(1.0);
    let side = |length: f32| ((length * k).round() as u32).max(1);
    (side(w), side(h))
}

#[cfg(windows)]
pub use imp::Grabber;

#[cfg(not(windows))]
pub struct Grabber;

#[cfg(not(windows))]
impl Grabber {
    pub fn new() -> Self {
        Grabber
    }
    pub fn grab(&mut self, _source: &Source, _size: impl Fn((u32, u32)) -> (u32, u32)) -> Result<Option<Shot>, String> {
        Err("Capture is only implemented on Windows".into())
    }
}

#[cfg(windows)]
mod imp {
    use super::{Shot, Source};

    use windows::Win32::Foundation::{HWND, RECT};
    use windows::Win32::Graphics::Gdi::{
        BitBlt, CreateCompatibleDC, CreateDIBSection, DeleteDC, DeleteObject, GdiFlush, GetDC, ReleaseDC, SelectObject,
        SetBrushOrgEx, SetStretchBltMode, StretchBlt, BITMAPINFO, BITMAPINFOHEADER, BI_RGB, DIB_RGB_COLORS, HALFTONE,
        HBITMAP, HDC, HGDIOBJ, SRCCOPY,
    };
    // PrintWindow lives under Storage::Xps in the Windows metadata, not with the
    // other window calls.
    use windows::Win32::Storage::Xps::{PrintWindow, PRINT_WINDOW_FLAGS};
    use windows::Win32::UI::WindowsAndMessaging::{GetWindowRect, IsHungAppWindow, IsIconic, IsWindowVisible};

    /// Also captures windows drawn by the compositor. The crate only ships
    /// PW_CLIENTONLY, so it is named here.
    const PW_RENDERFULLCONTENT: PRINT_WINDOW_FLAGS = PRINT_WINDOW_FLAGS(2);

    /// A bitmap in memory whose pixels can be read directly, top row first.
    struct Canvas {
        dc: HDC,
        bitmap: HBITMAP,
        previous: HGDIOBJ,
        bits: *const u8,
        size: (u32, u32),
    }

    impl Canvas {
        unsafe fn new((width, height): (u32, u32)) -> Result<Canvas, String> {
            let info = BITMAPINFO {
                bmiHeader: BITMAPINFOHEADER {
                    biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                    biWidth: width as i32,
                    biHeight: -(height as i32),
                    biPlanes: 1,
                    biBitCount: 32,
                    biCompression: BI_RGB.0,
                    ..Default::default()
                },
                ..Default::default()
            };
            let dc = CreateCompatibleDC(None);
            if dc.is_invalid() {
                return Err("No drawing context for a capture".into());
            }
            let mut bits = std::ptr::null_mut();
            match CreateDIBSection(Some(dc), &info, DIB_RGB_COLORS, &mut bits, None, 0) {
                Ok(bitmap) if !bits.is_null() => {
                    let previous = SelectObject(dc, bitmap.into());
                    // Averages when shrinking; without the origin it may misalign.
                    SetStretchBltMode(dc, HALFTONE);
                    let _ = SetBrushOrgEx(dc, 0, 0, None);
                    Ok(Canvas { dc, bitmap, previous, bits: bits as *const u8, size: (width, height) })
                }
                failed => {
                    let _ = DeleteDC(dc);
                    Err(format!("No memory for a capture of {width} x {height}: {:?}", failed.err()))
                }
            }
        }

        /// `slot` as a canvas of `size`, made again only when that changes.
        unsafe fn at(slot: &mut Option<Canvas>, size: (u32, u32)) -> Result<&Canvas, String> {
            if slot.as_ref().is_none_or(|canvas| canvas.size != size) {
                *slot = None;
                *slot = Some(Canvas::new(size)?);
            }
            Ok(slot.as_ref().expect("made above"))
        }

        /// Copies a rectangle of `from` over the whole canvas.
        unsafe fn fill(&self, from: HDC, x: i32, y: i32, (width, height): (u32, u32)) -> Result<(), String> {
            let (w, h) = (self.size.0 as i32, self.size.1 as i32);
            let copied = if self.size == (width, height) {
                BitBlt(self.dc, 0, 0, w, h, Some(from), x, y, SRCCOPY).is_ok()
            } else {
                StretchBlt(self.dc, 0, 0, w, h, Some(from), x, y, width as i32, height as i32, SRCCOPY).as_bool()
            };
            copied.then_some(()).ok_or_else(|| "The screen could not be copied".to_string())
        }

        unsafe fn rgba(&self) -> Vec<u8> {
            // GDI may still be drawing into the bitmap.
            let _ = GdiFlush();
            let bgrx = std::slice::from_raw_parts(self.bits, self.size.0 as usize * self.size.1 as usize * 4);
            bgrx.chunks_exact(4).flat_map(|p| [p[2], p[1], p[0], 255]).collect()
        }
    }

    impl Drop for Canvas {
        fn drop(&mut self) {
            // SAFETY: all three were made by `new` and belong to this canvas.
            unsafe {
                SelectObject(self.dc, self.previous);
                let _ = DeleteObject(self.bitmap.into());
                let _ = DeleteDC(self.dc);
            }
        }
    }

    /// Takes pictures of one source. Belongs to the thread that made it.
    pub struct Grabber {
        window: Option<Canvas>,
        shown: Option<Canvas>,
    }

    impl Grabber {
        pub fn new() -> Self {
            Grabber { window: None, shown: None }
        }

        /// A picture of `source` at the size `size` gives for the size of the
        /// source. `None` while a window is minimised or not answering: what it
        /// showed last is still right. Fails when the source is gone.
        pub fn grab(&mut self, source: &Source, size: impl Fn((u32, u32)) -> (u32, u32)) -> Result<Option<Shot>, String> {
            // SAFETY: the canvases outlive every call that draws on them, and a
            // handle of a window that is gone makes the calls fail.
            unsafe {
                let canvas = match *source {
                    Source::Region { x, y, width, height } => {
                        let from = (width.max(1), height.max(1));
                        let canvas = Canvas::at(&mut self.shown, size(from))?;
                        let screen = GetDC(None);
                        let copied = canvas.fill(screen, x, y, from);
                        ReleaseDC(None, screen);
                        copied?;
                        canvas
                    }
                    Source::Window(handle) => {
                        let handle = HWND(handle as *mut _);
                        if !IsWindowVisible(handle).as_bool() {
                            return Err("App not started".into());
                        }
                        // PrintWindow waits for the window to draw itself.
                        if IsIconic(handle).as_bool() || IsHungAppWindow(handle).as_bool() {
                            return Ok(None);
                        }
                        let mut rect = RECT::default();
                        GetWindowRect(handle, &mut rect).map_err(|error| error.to_string())?;
                        let from = ((rect.right - rect.left).max(1) as u32, (rect.bottom - rect.top).max(1) as u32);
                        let whole = Canvas::at(&mut self.window, from)?;
                        if !PrintWindow(handle, whole.dc, PW_RENDERFULLCONTENT).as_bool() {
                            return Err("The window refused to be captured".into());
                        }
                        let canvas = Canvas::at(&mut self.shown, size(from))?;
                        canvas.fill(whole.dc, 0, 0, from)?;
                        canvas
                    }
                };
                Ok(Some(Shot { width: canvas.size.0, height: canvas.size.1, rgba: canvas.rgba() }))
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_picture_is_as_large_as_it_is_shown() {
        let panel = (320.0, 320.0);
        assert_eq!(shown_size((1920, 1080), panel, "cover"), (569, 320));
        assert_eq!(shown_size((1920, 1080), panel, "contain"), (320, 180));
        assert_eq!(shown_size((1920, 1080), panel, "stretch"), (320, 320));
        assert_eq!(shown_size((240, 240), panel, "cover"), (240, 240), "nothing is gained by enlarging it here");
        assert_eq!(shown_size((8000, 16), (240.0, 240.0), "cover"), (1280, 3));
    }

    /// Hardware check: needs a desktop session. Run with
    /// `cargo test -- --ignored a_part_of_the_screen`.
    #[test]
    #[ignore]
    fn a_part_of_the_screen_is_captured() {
        let source = Source::Region { x: 0, y: 0, width: 960, height: 960 };
        let shot = Grabber::new().grab(&source, |from| shown_size(from, (320.0, 320.0), "cover")).unwrap().unwrap();
        assert_eq!((shot.width, shot.height, shot.rgba.len()), (320, 320, 320 * 320 * 4));
        // A real desktop is never a single flat colour.
        assert!(shot.rgba.chunks(4).any(|pixel| pixel != &shot.rgba[..4]), "the picture has no variation at all");
    }
}
