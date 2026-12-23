//! Reads video files with Media Foundation, the decoders Windows itself has.
//!
//! Its DLLs are loaded by hand. Windows N comes without them, and a daemon
//! linked against them would not even start there; loaded this way, only video
//! themes fall back to the app.

use std::ffi::c_void;
use std::os::windows::ffi::OsStrExt;
use std::path::Path;

use libloading::Library;
use windows::core::{Interface, GUID, HRESULT, PCWSTR};
use windows::Win32::Media::MediaFoundation::{
    IMFAttributes, IMFMediaType, IMFSample, IMFSourceReader, MFMediaType_Video, MFNominalRange_0_255,
    MFVideoArea, MFVideoFormat_NV12, MFVideoTransferMatrix_BT601, MFVideoTransferMatrix_BT709, MF_MT_DEFAULT_STRIDE,
    MF_MT_FRAME_SIZE, MF_MT_MAJOR_TYPE, MF_MT_MINIMUM_DISPLAY_APERTURE, MF_MT_PIXEL_ASPECT_RATIO, MF_MT_SUBTYPE,
    MF_MT_VIDEO_NOMINAL_RANGE, MF_MT_VIDEO_ROTATION, MF_MT_YUV_MATRIX, MF_SOURCE_READERF_CURRENTMEDIATYPECHANGED,
    MF_SOURCE_READERF_ENDOFSTREAM, MF_SOURCE_READERF_ERROR, MF_SOURCE_READER_ALL_STREAMS,
    MF_SOURCE_READER_FIRST_VIDEO_STREAM, MF_VERSION,
};
use windows::Win32::System::Com::{CoInitializeEx, CoUninitialize, COINIT_MULTITHREADED};

use super::video::{Colour, Picture, Source};

const VIDEO: u32 = MF_SOURCE_READER_FIRST_VIDEO_STREAM.0 as u32;

type Startup = unsafe extern "system" fn(u32, u32) -> HRESULT;
type Shutdown = unsafe extern "system" fn() -> HRESULT;
type CreateMediaType = unsafe extern "system" fn(*mut *mut c_void) -> HRESULT;
type CreateReader = unsafe extern "system" fn(PCWSTR, *mut c_void, *mut *mut c_void) -> HRESULT;

/// Media Foundation and COM, up for as long as this lives, on one thread.
struct Runtime {
    platform: Library,
    readwrite: Library,
}

impl Runtime {
    fn start() -> Result<Self, String> {
        let missing = |e: libloading::Error| format!("Media Foundation is not installed: {e}");
        unsafe {
            let platform = Library::new("mfplat.dll").map_err(missing)?;
            let readwrite = Library::new("mfreadwrite.dll").map_err(missing)?;
            CoInitializeEx(None, COINIT_MULTITHREADED).ok().map_err(|e| format!("COM: {e}"))?;
            let started = platform
                .get::<Startup>(b"MFStartup\0")
                .map_err(missing)
                .and_then(|f| f(MF_VERSION, 0).ok().map_err(|e| format!("Media Foundation did not start: {e}")));
            if let Err(error) = started {
                CoUninitialize();
                return Err(error);
            }
            Ok(Self { platform, readwrite })
        }
    }
}

impl Drop for Runtime {
    fn drop(&mut self) {
        unsafe {
            if let Ok(f) = self.platform.get::<Shutdown>(b"MFShutdown\0") {
                let _ = f();
            }
            CoUninitialize();
        }
    }
}

#[derive(Clone, Copy)]
struct Geometry {
    /// The decoder's frame, padded to whole macroblocks.
    height: usize,
    stride: usize,
    /// The part of it that is picture.
    left: usize,
    top: usize,
    shown_width: usize,
    shown_height: usize,
    display: (f32, f32),
    colour: Colour,
}

struct MfSource {
    // Declared before the runtime: released while Media Foundation is still up.
    reader: IMFSourceReader,
    geometry: Geometry,
    _runtime: Runtime,
}

pub fn open(path: &Path) -> Result<Box<dyn Source>, String> {
    let runtime = Runtime::start()?;
    let url: Vec<u16> = path.as_os_str().encode_wide().chain([0]).collect();
    let fail = |what: &'static str| move |e: windows::core::Error| format!("{what}: {e}");
    unsafe {
        let create = runtime.readwrite.get::<CreateReader>(b"MFCreateSourceReaderFromURL\0").map_err(|e| e.to_string())?;
        let mut raw = std::ptr::null_mut();
        create(PCWSTR(url.as_ptr()), std::ptr::null_mut(), &mut raw)
            .ok()
            .map_err(fail("Windows cannot open this file"))?;
        let reader = IMFSourceReader::from_raw(raw);

        reader.SetStreamSelection(MF_SOURCE_READER_ALL_STREAMS.0 as u32, false).map_err(fail("streams"))?;
        reader.SetStreamSelection(VIDEO, true).map_err(fail("no video stream"))?;
        let native = reader.GetNativeMediaType(VIDEO, 0).map_err(fail("no video stream"))?;
        if native.GetUINT32(&MF_MT_VIDEO_ROTATION).unwrap_or(0) != 0 {
            // A phone video filmed upright. The decoder ignores the turn.
            return Err("a rotated video".into());
        }

        let create = runtime.platform.get::<CreateMediaType>(b"MFCreateMediaType\0").map_err(|e| e.to_string())?;
        let mut raw = std::ptr::null_mut();
        create(&mut raw).ok().map_err(fail("media type"))?;
        let wanted = IMFMediaType::from_raw(raw);
        wanted.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Video).map_err(fail("media type"))?;
        // Every 8-bit decoder gives NV12. A 10-bit (HDR) one does not, and
        // the app draws that file instead.
        wanted.SetGUID(&MF_MT_SUBTYPE, &MFVideoFormat_NV12).map_err(fail("media type"))?;
        reader.SetCurrentMediaType(VIDEO, None, &wanted).map_err(fail("Windows has no decoder for this video"))?;
        let geometry = geometry(&reader)?;
        Ok(Box::new(MfSource { reader, geometry, _runtime: runtime }))
    }
}

fn pair(attributes: &IMFAttributes, key: &GUID) -> Option<(u32, u32)> {
    let v = unsafe { attributes.GetUINT64(key) }.ok()?;
    Some(((v >> 32) as u32, v as u32))
}

fn geometry(reader: &IMFSourceReader) -> Result<Geometry, String> {
    let kind = unsafe { reader.GetCurrentMediaType(VIDEO) }.map_err(|e| e.to_string())?;
    let attributes: IMFAttributes = kind.cast().map_err(|e| e.to_string())?;
    let number = |key: &GUID| unsafe { attributes.GetUINT32(key) }.ok();
    let (width, height) = pair(&attributes, &MF_MT_FRAME_SIZE).ok_or("the video has no size")?;
    let (width, height) = (width as usize, height as usize);

    let mut area = MFVideoArea::default();
    let bytes = unsafe {
        std::slice::from_raw_parts_mut(&mut area as *mut MFVideoArea as *mut u8, std::mem::size_of::<MFVideoArea>())
    };
    let cropped = unsafe { attributes.GetBlob(&MF_MT_MINIMUM_DISPLAY_APERTURE, bytes, None) }.is_ok();
    let (mut left, mut top, mut shown_width, mut shown_height) = (0, 0, width, height);
    if cropped && area.Area.cx > 0 && area.Area.cy > 0 {
        // Whole chroma samples only.
        left = area.OffsetX.value.max(0) as usize & !1;
        top = area.OffsetY.value.max(0) as usize & !1;
        shown_width = area.Area.cx as usize;
        shown_height = area.Area.cy as usize;
    }
    let shown_width = shown_width.min(width.saturating_sub(left)) & !1;
    let shown_height = shown_height.min(height.saturating_sub(top)) & !1;
    if shown_width < 2 || shown_height < 2 {
        return Err("the video has no size".into());
    }

    let stride = number(&MF_MT_DEFAULT_STRIDE).map(|s| s as i32).filter(|s| *s >= width as i32).unwrap_or(width as i32);
    let aspect = match pair(&attributes, &MF_MT_PIXEL_ASPECT_RATIO) {
        Some((n, d)) if n > 0 && d > 0 => n as f32 / d as f32,
        _ => 1.0,
    };
    let bt709 = match number(&MF_MT_YUV_MATRIX).map(|m| m as i32) {
        Some(m) if m == MFVideoTransferMatrix_BT709.0 => true,
        Some(m) if m == MFVideoTransferMatrix_BT601.0 => false,
        // Unmarked: high definition is BT.709, as browsers assume.
        _ => shown_height >= 720,
    };
    let full_range = number(&MF_MT_VIDEO_NOMINAL_RANGE).map(|r| r as i32) == Some(MFNominalRange_0_255.0);
    Ok(Geometry {
        height,
        stride: stride as usize,
        left,
        top,
        shown_width,
        shown_height,
        display: (shown_width as f32 * aspect, shown_height as f32),
        colour: Colour { bt709, full_range },
    })
}

impl Source for MfSource {
    fn display_size(&self) -> (f32, f32) {
        self.geometry.display
    }

    fn next(&mut self, sink: &mut dyn FnMut(&Picture) -> Result<(), String>) -> Result<bool, String> {
        loop {
            let mut flags = 0u32;
            let mut time = 0i64;
            let mut sample: Option<IMFSample> = None;
            unsafe { self.reader.ReadSample(VIDEO, 0, None, Some(&mut flags), Some(&mut time), Some(&mut sample)) }
                .map_err(|e| format!("decoding failed: {e}"))?;
            if flags & MF_SOURCE_READERF_ERROR.0 as u32 != 0 {
                return Err("decoding failed".into());
            }
            if flags & MF_SOURCE_READERF_CURRENTMEDIATYPECHANGED.0 as u32 != 0 {
                self.geometry = geometry(&self.reader)?;
            }
            if let Some(sample) = sample {
                self.hand_over(&sample, time, sink)?;
                return Ok(true);
            }
            if flags & MF_SOURCE_READERF_ENDOFSTREAM.0 as u32 != 0 {
                return Ok(false);
            }
        }
    }
}

impl MfSource {
    fn hand_over(
        &self,
        sample: &IMFSample,
        time: i64,
        sink: &mut dyn FnMut(&Picture) -> Result<(), String>,
    ) -> Result<(), String> {
        let g = &self.geometry;
        unsafe {
            let buffer = sample.ConvertToContiguousBuffer().map_err(|e| e.to_string())?;
            let mut data = std::ptr::null_mut();
            let mut len = 0u32;
            buffer.Lock(&mut data, None, Some(&mut len)).map_err(|e| e.to_string())?;
            let bytes = std::slice::from_raw_parts(data, len as usize);
            let chroma = g.stride * g.height;
            let result = if bytes.len() < chroma + g.stride * (g.height / 2) {
                Err(format!("a frame of {} bytes is too short", bytes.len()))
            } else {
                sink(&Picture {
                    y: &bytes[g.top * g.stride + g.left..chroma],
                    uv: &bytes[chroma + g.top / 2 * g.stride + g.left..],
                    stride: g.stride,
                    width: g.shown_width,
                    height: g.shown_height,
                    colour: g.colour,
                    pts_ms: time as f64 / 10_000.0,
                    duration_ms: sample.GetSampleDuration().map_or(0.0, |d| d as f64 / 10_000.0),
                })
            };
            let _ = buffer.Unlock();
            result
        }
    }
}

#[cfg(test)]
mod tests {
    use super::super::video::{open_file, tests::folder, Copy, Target, Track};
    use super::super::media::Channel;
    use super::*;
    use std::path::PathBuf;
    use std::time::{Duration, Instant};

    fn media(name: &str) -> PathBuf {
        Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/media").join(name)
    }

    fn read(name: &str) -> Result<(usize, f64, (f32, f32)), String> {
        let mut source = open(&media(name))?;
        let (mut frames, mut last) = (0, -1.0);
        while source.next(&mut |p| {
            assert!(p.pts_ms > last, "frame {frames} at {} ms after {last}", p.pts_ms);
            assert_eq!((p.width, p.height), (640, 360));
            last = p.pts_ms;
            frames += 1;
            Ok(())
        })? {}
        Ok((frames, last, source.display_size()))
    }

    /// The common case: H.264 High with B-frames and a sound track, which the
    /// OpenH264 in the daemon cannot read. Every frame, in display order.
    #[test]
    fn reads_an_ordinary_mp4() {
        let (frames, last, size) = read("h264.mp4").unwrap();
        assert_eq!((frames, size), (60, (640.0, 360.0)));
        assert!((last - 1966.7).abs() < 80.0, "last frame at {last} ms");
    }

    /// Not every Windows has a VP9 decoder; without one the app draws.
    #[test]
    fn a_webm_is_read_or_refused() {
        match read("vp9.webm") {
            Ok((frames, ..)) => assert_eq!(frames, 60),
            Err(error) => println!("no VP9 here: {error}"),
        }
    }

    #[test]
    fn a_file_that_is_no_video_is_refused() {
        assert!(open(&Path::new(env!("CARGO_MANIFEST_DIR")).join("Cargo.toml")).is_err());
    }

    /// From the file to the picture, as a theme does it. Set AIO_RENDER_OUT to
    /// a folder to look at a frame.
    #[test]
    fn a_file_becomes_a_picture() {
        let (dir, _) = folder("mf");
        let target = Target { width: 320.0, height: 320.0, fit: "cover".into() };
        let began = Instant::now();
        let copy = Copy::prepare(&media("h264.mp4"), &dir, &target, began + Duration::from_secs(20), open_file).unwrap();
        println!("first frame after {:.0} ms", began.elapsed().as_secs_f64() * 1000.0);
        let mut track = Track::new(copy, Channel::Colour).unwrap();
        while track.frame_at(1900.0, 1.0, false) < 57 {
            assert!(began.elapsed() < Duration::from_secs(60), "the copy never finished");
            std::thread::sleep(Duration::from_millis(10));
        }
        let pm = track.frame(30);
        let colours: std::collections::HashSet<_> =
            pm.pixels().iter().map(|p| (p.red() / 64, p.green() / 64, p.blue() / 64)).collect();
        assert!(colours.len() > 12, "a test card has many colours, not {}", colours.len());
        if let Some(out) = std::env::var_os("AIO_RENDER_OUT") {
            pm.save_png(Path::new(&out).join("video.png")).unwrap();
        }
        let _ = std::fs::remove_dir_all(dir);
    }
}
