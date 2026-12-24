//! Video layers, played from a small copy.
//!
//! Decoding the user's 1080p file on every frame costs far more than the rest
//! of the picture together, and a panel 320 pixels wide shows a fraction of
//! it. So the file is read once, each frame is shrunk to the size the layer
//! covers, and the result is stored as H.264 that the OpenH264 already inside
//! the daemon plays back in a fraction of a millisecond.
//!
//! The copy is written on its own thread and played while it is still being
//! written: preparing normally runs ahead of playback, so nothing waits for
//! the end. If playback does catch up, it holds the newest frame.

use std::fs::File;
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::time::{Duration, Instant, SystemTime};

use openh264::decoder::{Decoder, DecoderConfig};
use openh264::encoder::{
    Complexity, Encoder, EncoderConfig, FrameRate, FrameType, IntraFramePeriod, QpRange, RateControlMode,
    UsageType,
};
use openh264::formats::{RgbaSliceU8, YUVBuffer, YUVSlices, YUVSource};
use openh264::OpenH264API;
use tiny_skia::{Pixmap, PremultipliedColorU8};

use super::media::Channel;
use super::theme::{fit_rect, Layer};

/// How the YUV of a video turns into RGB. The copy keeps the source's own.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub struct Colour {
    pub bt709: bool,
    pub full_range: bool,
}

/// One decoded NV12 picture, borrowed from the decoder.
pub struct Picture<'a> {
    pub y: &'a [u8],
    pub uv: &'a [u8],
    pub stride: usize,
    pub width: usize,
    pub height: usize,
    pub colour: Colour,
    pub pts_ms: f64,
    /// 0 when the file does not say.
    pub duration_ms: f64,
}

/// A video file being read from its start, frames in display order.
pub trait Source {
    /// The size the video is shown at: its pixels may not be square.
    fn display_size(&self) -> (f32, f32);
    /// Hands the next picture to `sink`; false at the end of the file.
    fn next(&mut self, sink: &mut dyn FnMut(&Picture) -> Result<(), String>) -> Result<bool, String>;
}

/// Frames a second kept in a copy: the panel is fed no more than this.
const COPY_FPS: f64 = 30.0;
/// Frames between keyframes: bounds what a restart or a jump has to decode.
const COPY_GOP: u32 = 30;
/// Longest side of a copy. Only a layer zoomed far past the panel needs more.
const COPY_MAX_SIDE: f32 = 1280.0;
/// Copies kept on disk, in total. The least recently played go first.
const CACHE_LIMIT: u64 = 1 << 30;

/// Quantiser of a copy: visually clean, at a few megabytes for ten seconds.
const COPY_QP: u8 = 22;

const MAGIC: &[u8; 8] = b"AIOVID01";
const HEADER: usize = 32;
const TRAILER: usize = 32;
const ENTRY: usize = 24;

#[derive(Clone, Copy, Debug)]
struct Entry {
    pts_ms: f64,
    offset: u64,
    len: u32,
    key: bool,
}

#[derive(Default)]
struct Index {
    entries: Vec<Entry>,
    /// Length of one loop; known once the whole file has been read.
    duration_ms: Option<f64>,
}

/// A prepared copy, or one still being written.
pub struct Copy {
    path: PathBuf,
    /// The name it takes once finished; the same as `path` for a stored one.
    done: PathBuf,
    width: u32,
    height: u32,
    display: (f32, f32),
    colour: Colour,
    index: Arc<Mutex<Index>>,
    cancel: Arc<AtomicBool>,
}

impl Drop for Copy {
    fn drop(&mut self) {
        self.cancel.store(true, Ordering::Relaxed);
    }
}

struct Started {
    path: PathBuf,
    width: u32,
    height: u32,
    display: (f32, f32),
    colour: Colour,
}

/// The box a layer gives its video, which decides the size of the copy.
#[derive(Clone, PartialEq, Debug)]
pub struct Target {
    pub width: f32,
    pub height: f32,
    pub fit: String,
}

impl Target {
    /// `None` for a layer too small to show anything.
    pub fn of(layer: &Layer) -> Option<Target> {
        let t = &layer.transform;
        (t.width > 0.0 && t.height > 0.0).then(|| Target { width: t.width, height: t.height, fit: t.fit.clone() })
    }
}

impl Copy {
    /// The copy of `file` for `target`: the stored one, or a new one that
    /// `open` starts reading. Returns once the first frame is ready, and fails
    /// if that has not happened by `deadline`.
    pub fn prepare(
        file: &Path,
        cache: &Path,
        target: &Target,
        deadline: Instant,
        open: impl FnOnce(&Path) -> Result<Box<dyn Source>, String> + Send + 'static,
    ) -> Result<Arc<Copy>, String> {
        let meta = std::fs::metadata(file).map_err(|e| format!("cannot read {}: {e}", file.display()))?;
        std::fs::create_dir_all(cache).map_err(|e| format!("cannot create {}: {e}", cache.display()))?;
        let done = cache.join(format!("{:016x}.aiovid", fingerprint(file, &meta, target)));
        match Copy::open(&done) {
            Ok(copy) => return Ok(Arc::new(copy)),
            Err(_) => {
                let _ = std::fs::remove_file(&done);
            }
        }
        tidy(cache);

        let index = Arc::new(Mutex::new(Index::default()));
        let cancel = Arc::new(AtomicBool::new(false));
        let (tx, rx) = mpsc::channel();
        let finished = done.clone();
        let job = Job {
            file: file.to_path_buf(),
            // Unique: the previous player's thread may still be winding down.
            temporary: temporary(&done),
            done,
            target: target.clone(),
            index: index.clone(),
            cancel: cancel.clone(),
        };
        std::thread::Builder::new()
            .name("aio-video-copy".into())
            .spawn(move || {
                // The source stays on this thread: a COM reader must not move.
                if let Err(error) = open(&job.file).and_then(|source| job.run(source, &tx)) {
                    if !job.cancel.load(Ordering::Relaxed) {
                        eprintln!("[video] {}: {error}", job.file.display());
                    }
                    let _ = std::fs::remove_file(&job.temporary);
                    let _ = tx.send(Err(error));
                }
            })
            .map_err(|e| e.to_string())?;

        match rx.recv_timeout(deadline.saturating_duration_since(Instant::now())) {
            Ok(Ok(Started { path, width, height, display, colour })) => {
                Ok(Arc::new(Copy { path, done: finished, width, height, display, colour, index, cancel }))
            }
            Ok(Err(error)) => Err(error),
            Err(_) => {
                cancel.store(true, Ordering::Relaxed);
                Err("the video did not open in time".into())
            }
        }
    }

    /// Opens a finished copy; one that was cut short has no trailer and fails.
    fn open(path: &Path) -> Result<Copy, String> {
        let read = || -> std::io::Result<Option<Copy>> {
            let mut file = File::open(path)?;
            let size = file.metadata()?.len();
            if size < (HEADER + TRAILER) as u64 {
                return Ok(None);
            }
            let mut head = [0u8; HEADER];
            file.read_exact(&mut head)?;
            let mut tail = [0u8; TRAILER];
            file.seek(SeekFrom::Start(size - TRAILER as u64))?;
            file.read_exact(&mut tail)?;
            if &head[..8] != MAGIC || &tail[24..] != MAGIC {
                return Ok(None);
            }
            let start = u64_at(&tail, 0);
            let count = u64_at(&tail, 8);
            let duration = f64::from_bits(u64_at(&tail, 16));
            let table = count.checked_mul(ENTRY as u64).and_then(|n| n.checked_add(start));
            if count == 0 || table != Some(size - TRAILER as u64) || !(duration > 0.0) {
                return Ok(None);
            }
            let mut raw = vec![0u8; count as usize * ENTRY];
            file.seek(SeekFrom::Start(start))?;
            file.read_exact(&mut raw)?;
            let entries: Vec<Entry> = raw
                .chunks_exact(ENTRY)
                .map(|e| Entry {
                    pts_ms: f64::from_bits(u64_at(e, 0)),
                    offset: u64_at(e, 8),
                    len: u32_at(e, 16),
                    key: u32_at(e, 20) != 0,
                })
                .collect();
            if !entries[0].key || entries.iter().any(|e| e.offset + e.len as u64 > start) {
                return Ok(None);
            }
            // The clean-up keeps what was played last.
            let _ = File::options().write(true).open(path).and_then(|f| f.set_modified(SystemTime::now()));
            Ok(Some(Copy {
                path: path.to_path_buf(),
                done: path.to_path_buf(),
                width: u32_at(&head, 8),
                height: u32_at(&head, 12),
                display: (f32::from_bits(u32_at(&head, 16)), f32::from_bits(u32_at(&head, 20))),
                colour: Colour { bt709: head[24] != 0, full_range: head[25] != 0 },
                index: Arc::new(Mutex::new(Index { entries, duration_ms: Some(duration) })),
                cancel: Arc::default(),
            }))
        };
        read().map_err(|e| e.to_string())?.ok_or_else(|| "not a finished copy".into())
    }

    /// Which frame shows at `ms` of layer time, as the frontend's `gifFrameAt`.
    fn frame_at(&self, ms: f64, speed: f32, looping: bool) -> usize {
        let index = self.index.lock().unwrap();
        let rate = if speed.is_finite() && speed > 0.0 { speed as f64 } else { 1.0 };
        let mut at = ms.max(0.0) * rate;
        if let (Some(duration), true) = (index.duration_ms, looping) {
            at %= duration;
        }
        index.entries.partition_point(|e| e.pts_ms <= at).saturating_sub(1)
    }

    #[cfg(test)]
    fn finished(&self) -> bool {
        self.index.lock().unwrap().duration_ms.is_some()
    }
}

static NEXT: AtomicU64 = AtomicU64::new(0);

fn temporary(done: &Path) -> PathBuf {
    done.with_extension(format!("{}-{}.tmp", std::process::id(), NEXT.fetch_add(1, Ordering::Relaxed)))
}

/// A copy made from pictures the app's window has decoded, for a video this
/// Windows has no decoder for. It is made once, under the name `Copy::prepare`
/// looks for, and from then on the daemon plays the video without the window.
pub struct Recording {
    writer: Writer,
    entries: Vec<Entry>,
    yuv: YUVBuffer,
    uv: Vec<u8>,
    first_ms: f64,
    temporary: PathBuf,
    done: PathBuf,
}

/// What `YUVBuffer` makes of RGB.
const RECORDED: Colour = Colour { bt709: false, full_range: false };

impl Recording {
    /// `size` is that of the video. `None` when the daemon can play the file by
    /// itself or has a copy; fails for a video with transparency, which a copy
    /// cannot hold.
    pub fn begin(file: &Path, cache: &Path, target: &Target, size: (u32, u32), deadline: Instant) -> Result<Option<Recording>, String> {
        if has_alpha(file) {
            return Err("a video with transparency".into());
        }
        if size.0 < 2 || size.1 < 2 {
            return Err("the video has no picture".into());
        }
        if Copy::prepare(file, cache, target, deadline, open_file).is_ok() {
            return Ok(None);
        }
        let meta = std::fs::metadata(file).map_err(|e| format!("cannot read {}: {e}", file.display()))?;
        let done = cache.join(format!("{:016x}.aiovid", fingerprint(file, &meta, target)));
        let temporary = temporary(&done);
        let display = (size.0 as f32, size.1 as f32);
        let (width, height) = copy_size(target, display, (size.0 as usize, size.1 as usize));
        let writer = Writer::create(&temporary, width, height, display, RECORDED)?;
        let yuv = YUVBuffer::new(width, height);
        Ok(Some(Recording { writer, entries: Vec::new(), yuv, uv: Vec::new(), first_ms: 0.0, temporary, done }))
    }

    /// The size the pictures have to come in.
    pub fn size(&self) -> (usize, usize) {
        (self.writer.width, self.writer.height)
    }

    /// Adds the picture shown from `pts_ms` on. One that is not later than the
    /// last is left out.
    pub fn add(&mut self, pts_ms: f64, rgba: &[u8]) -> Result<(), String> {
        let (width, height) = self.size();
        if rgba.len() != width * height * 4 || !pts_ms.is_finite() {
            return Err(format!("expected a picture of {width} x {height}"));
        }
        if self.entries.is_empty() {
            self.first_ms = pts_ms;
        }
        let pts = pts_ms - self.first_ms;
        if self.entries.last().is_some_and(|last| pts <= last.pts_ms) {
            return Ok(());
        }
        self.yuv.read_rgba8(RgbaSliceU8::new(rgba, (width, height)));
        self.uv.clear();
        self.uv.extend(self.yuv.u().iter().zip(self.yuv.v()).flat_map(|(u, v)| [*u, *v]));
        let picture = Picture { y: self.yuv.y(), uv: &self.uv, stride: width, width, height, colour: RECORDED, pts_ms, duration_ms: 0.0 };
        self.entries.push(self.writer.add(&picture, pts)?);
        Ok(())
    }

    /// Keeps the copy. `duration_ms` is the length of one loop.
    pub fn finish(mut self, duration_ms: f64) -> Result<(), String> {
        let last = self.entries.last().ok_or("the video has no frames")?.pts_ms;
        let duration = if duration_ms.is_finite() { duration_ms.max(last + 1.0) } else { last + 1000.0 / COPY_FPS };
        self.writer.finish(&self.entries, duration)?;
        std::fs::rename(&self.temporary, &self.done).map_err(|e| format!("cannot keep the copy: {e}"))
    }
}

impl Drop for Recording {
    fn drop(&mut self) {
        // Nothing is there any more once it has finished. Windows removes an
        // open file as soon as the writer lets go of it.
        let _ = std::fs::remove_file(&self.temporary);
    }
}

struct Job {
    file: PathBuf,
    temporary: PathBuf,
    done: PathBuf,
    target: Target,
    index: Arc<Mutex<Index>>,
    cancel: Arc<AtomicBool>,
}

impl Job {
    fn run(&self, mut source: Box<dyn Source>, started: &mpsc::Sender<Result<Started, String>>) -> Result<(), String> {
        let began = Instant::now();
        let mut writer: Option<Writer> = None;
        let mut first_pts = 0.0;
        let mut last_slot = -1i64;
        let mut end_ms = 0.0f64;
        let mut previous_pts = 0.0f64;
        loop {
            if self.cancel.load(Ordering::Relaxed) {
                return Err("cancelled".into());
            }
            let display = source.display_size();
            let more = source.next(&mut |picture| {
                if writer.is_none() {
                    first_pts = picture.pts_ms;
                    let (width, height) = copy_size(&self.target, display, (picture.width, picture.height));
                    writer = Some(Writer::create(&self.temporary, width, height, display, picture.colour)?);
                }
                let writer = writer.as_mut().unwrap();
                let pts = picture.pts_ms - first_pts;
                let step = if picture.duration_ms > 0.0 { picture.duration_ms } else { (pts - previous_pts).max(1.0) };
                previous_pts = pts;
                end_ms = end_ms.max(pts + step);
                // A 60 fps file keeps every other frame. The millisecond is
                // for timestamps rounded down just below their slot.
                let slot = ((pts + 1.0) * COPY_FPS / 1000.0).floor() as i64;
                if slot <= last_slot {
                    return Ok(());
                }
                last_slot = slot;
                let entry = writer.add(picture, pts)?;
                let mut index = self.index.lock().unwrap();
                index.entries.push(entry);
                if index.entries.len() == 1 {
                    let _ = started.send(Ok(Started {
                        path: self.temporary.clone(),
                        width: writer.width as u32,
                        height: writer.height as u32,
                        display,
                        colour: writer.colour,
                    }));
                }
                Ok(())
            });
            match more {
                Ok(true) => {}
                Ok(false) => break,
                Err(error) => {
                    // What is already there keeps playing, in a loop of its
                    // own, but a damaged copy is not kept for next time.
                    let mut index = self.index.lock().unwrap();
                    if !index.entries.is_empty() {
                        index.duration_ms = Some(end_ms);
                    }
                    return Err(error);
                }
            }
        }
        let Some(mut writer) = writer else { return Err("the video has no frames".into()) };
        let entries = self.index.lock().unwrap().entries.clone();
        writer.finish(&entries, end_ms)?;
        drop(writer);
        self.index.lock().unwrap().duration_ms = Some(end_ms);
        eprintln!(
            "[video] {}: {} frames prepared in {:.1} s",
            self.file.display(),
            entries.len(),
            began.elapsed().as_secs_f64()
        );
        // Players hold the file open; its name may still change under them.
        std::fs::rename(&self.temporary, &self.done).map_err(|e| format!("cannot keep the copy: {e}"))
    }
}

struct Writer {
    file: File,
    offset: u64,
    encoder: Encoder,
    width: usize,
    height: usize,
    colour: Colour,
    y: Plane,
    uv: Plane,
    u: Vec<u8>,
    v: Vec<u8>,
    bytes: Vec<u8>,
}

impl Writer {
    fn create(path: &Path, width: usize, height: usize, display: (f32, f32), colour: Colour) -> Result<Self, String> {
        let mut head = Vec::with_capacity(HEADER);
        head.extend_from_slice(MAGIC);
        head.extend_from_slice(&(width as u32).to_le_bytes());
        head.extend_from_slice(&(height as u32).to_le_bytes());
        head.extend_from_slice(&display.0.to_bits().to_le_bytes());
        head.extend_from_slice(&display.1.to_bits().to_le_bytes());
        head.extend_from_slice(&[colour.bt709 as u8, colour.full_range as u8]);
        head.resize(HEADER, 0);
        let mut file = File::create(path).map_err(|e| format!("cannot create {}: {e}", path.display()))?;
        file.write_all(&head).map_err(|e| e.to_string())?;

        // A fixed fine quality instead of a bitrate: this is the second lossy
        // pass and the panel's encoder makes a third.
        let config = EncoderConfig::new()
            .usage_type(UsageType::CameraVideoRealTime)
            .rate_control_mode(RateControlMode::Off)
            .qp(QpRange::new(COPY_QP, COPY_QP))
            .max_frame_rate(FrameRate::from_hz(COPY_FPS as f32))
            .skip_frames(false)
            .intra_frame_period(IntraFramePeriod::from_num_frames(COPY_GOP))
            .complexity(Complexity::Medium)
            .num_threads(1);
        let encoder = Encoder::with_api_config(OpenH264API::from_source(), config).map_err(|e| e.to_string())?;
        Ok(Self {
            file,
            offset: HEADER as u64,
            encoder,
            width,
            height,
            colour,
            y: Plane::new(width, height, 1),
            uv: Plane::new(width / 2, height / 2, 2),
            u: vec![0; width * height / 4],
            v: vec![0; width * height / 4],
            bytes: Vec::new(),
        })
    }

    fn add(&mut self, picture: &Picture, pts_ms: f64) -> Result<Entry, String> {
        self.y.shrink(picture.y, picture.stride, picture.width, picture.height);
        self.uv.shrink(picture.uv, picture.stride, picture.width / 2, picture.height / 2);
        for ((pair, u), v) in self.uv.out.chunks_exact(2).zip(&mut self.u).zip(&mut self.v) {
            (*u, *v) = (pair[0], pair[1]);
        }
        let (w, h) = (self.width, self.height);
        let yuv = YUVSlices::new((&self.y.out, &self.u, &self.v), (w, h), (w, w / 2, w / 2));
        self.bytes.clear();
        let key = {
            let stream = self.encoder.encode(&yuv).map_err(|e| format!("cannot encode the copy: {e}"))?;
            stream.write_vec(&mut self.bytes);
            stream.frame_type() == FrameType::IDR
        };
        if self.bytes.is_empty() {
            return Err("the encoder returned an empty frame".into());
        }
        self.file.write_all(&self.bytes).map_err(|e| format!("cannot write the copy: {e}"))?;
        let entry = Entry { pts_ms, offset: self.offset, len: self.bytes.len() as u32, key };
        self.offset += self.bytes.len() as u64;
        Ok(entry)
    }

    fn finish(&mut self, entries: &[Entry], duration_ms: f64) -> Result<(), String> {
        let mut tail = Vec::with_capacity(entries.len() * ENTRY + TRAILER);
        for e in entries {
            tail.extend_from_slice(&e.pts_ms.to_bits().to_le_bytes());
            tail.extend_from_slice(&e.offset.to_le_bytes());
            tail.extend_from_slice(&e.len.to_le_bytes());
            tail.extend_from_slice(&(e.key as u32).to_le_bytes());
        }
        tail.extend_from_slice(&self.offset.to_le_bytes());
        tail.extend_from_slice(&(entries.len() as u64).to_le_bytes());
        tail.extend_from_slice(&duration_ms.to_bits().to_le_bytes());
        tail.extend_from_slice(MAGIC);
        self.file.write_all(&tail).map_err(|e| format!("cannot write the copy: {e}"))
    }
}

/// The size a copy is stored at: what the video covers on the panel, never
/// more than the source has, and even, as 4:2:0 needs.
fn copy_size(target: &Target, display: (f32, f32), source: (usize, usize)) -> (usize, usize) {
    let (_, _, w, h) = fit_rect(display.0, display.1, target.width, target.height, &target.fit);
    let (w, h) = (w.min(source.0 as f32), h.min(source.1 as f32));
    let k = (COPY_MAX_SIDE / w.max(h)).min(1.0);
    let even = |v: f32| ((v * k / 2.0).round() as usize * 2).max(16);
    (even(w), even(h))
}

/// Shrinks one plane by averaging the area each output pixel covers.
struct Plane {
    out: Vec<u8>,
    width: usize,
    height: usize,
    channels: usize,
    row: Vec<f32>,
    sum: Vec<f32>,
}

impl Plane {
    fn new(width: usize, height: usize, channels: usize) -> Self {
        let n = width * channels;
        Self { out: vec![0; n * height], width, height, channels, row: vec![0.0; n], sum: vec![0.0; n] }
    }

    fn shrink(&mut self, src: &[u8], stride: usize, sw: usize, sh: usize) {
        let c = self.channels;
        if (sw, sh) == (self.width, self.height) {
            for (dst, src) in self.out.chunks_exact_mut(sw * c).zip(src.chunks(stride)) {
                dst.copy_from_slice(&src[..sw * c]);
            }
            return;
        }
        let kx = sw as f32 / self.width as f32;
        let ky = sh as f32 / self.height as f32;
        let mut held = usize::MAX;
        for oy in 0..self.height {
            let (top, bottom) = (oy as f32 * ky, ((oy + 1) as f32 * ky).min(sh as f32));
            self.sum.fill(0.0);
            let mut weight = 0.0;
            for sy in top as usize..(bottom.ceil() as usize).min(sh) {
                let part = bottom.min(sy as f32 + 1.0) - top.max(sy as f32);
                if part <= 0.0 {
                    continue;
                }
                // Neighbouring output rows share the source row between them.
                if held != sy {
                    shrink_row(&src[sy * stride..][..sw * c], &mut self.row, c, kx, sw);
                    held = sy;
                }
                for (s, r) in self.sum.iter_mut().zip(&self.row) {
                    *s += r * part;
                }
                weight += part;
            }
            let n = self.width * c;
            for (dst, s) in self.out[oy * n..][..n].iter_mut().zip(&self.sum) {
                *dst = (s / weight.max(1e-6) + 0.5) as u8;
            }
        }
    }
}

fn shrink_row(src: &[u8], out: &mut [f32], channels: usize, k: f32, sw: usize) {
    for (ox, dst) in out.chunks_exact_mut(channels).enumerate() {
        let (left, right) = (ox as f32 * k, ((ox + 1) as f32 * k).min(sw as f32));
        dst.fill(0.0);
        let mut weight = 0.0;
        for sx in left as usize..(right.ceil() as usize).min(sw) {
            let part = right.min(sx as f32 + 1.0) - left.max(sx as f32);
            if part <= 0.0 {
                continue;
            }
            for (d, s) in dst.iter_mut().zip(&src[sx * channels..]) {
                *d += *s as f32 * part;
            }
            weight += part;
        }
        for d in dst {
            *d /= weight.max(1e-6);
        }
    }
}

/// One layer playing a copy. Each layer has its own, so two layers showing
/// the same file at different speeds do not fight over a decoder.
pub struct Track {
    copy: Arc<Copy>,
    file: File,
    decoder: Decoder,
    channel: Channel,
    /// The frame in `pixmap`, and the last one the decoder was given.
    shown: Option<usize>,
    decoded: Option<usize>,
    pixmap: Pixmap,
    packet: Vec<u8>,
    failed: bool,
}

impl Track {
    pub fn new(copy: Arc<Copy>, channel: Channel) -> Result<Self, String> {
        // A copy being written has its temporary name, and a short one may
        // already be finished and renamed.
        let file = File::open(&copy.path).or_else(|_| File::open(&copy.done)).map_err(|e| format!("cannot open the copy: {e}"))?;
        let decoder =
            Decoder::with_api_config(OpenH264API::from_source(), DecoderConfig::new()).map_err(|e| e.to_string())?;
        let pixmap = Pixmap::new(copy.width, copy.height).ok_or("bad copy size")?;
        Ok(Self { copy, file, decoder, channel, shown: None, decoded: None, pixmap, packet: Vec::new(), failed: false })
    }

    pub fn size(&self) -> (f32, f32) {
        self.copy.display
    }

    pub fn frame_at(&self, ms: f64, speed: f32, looping: bool) -> usize {
        self.copy.frame_at(ms, speed, looping)
    }

    /// The picture of frame `index`. A frame that cannot be decoded leaves
    /// the previous one standing.
    pub fn frame(&mut self, index: usize) -> &Pixmap {
        if self.shown != Some(index) && !self.failed {
            match self.advance(index) {
                Ok(()) => self.shown = Some(index),
                Err(error) => {
                    eprintln!("[video] {}: {error}", self.copy.path.display());
                    self.failed = true;
                }
            }
        }
        &self.pixmap
    }

    fn advance(&mut self, index: usize) -> Result<(), String> {
        let packets: Vec<Entry> = {
            let held = self.copy.index.lock().unwrap();
            let entries = held.entries.get(..=index).ok_or("no such frame")?;
            let key = entries.iter().rposition(|e| e.key).unwrap_or(0);
            // On from where the decoder stands, unless a keyframe is nearer.
            let from = match self.decoded {
                Some(last) if last < index => key.max(last + 1),
                _ => key,
            };
            entries[from..].to_vec()
        };
        self.decoded = None;
        let last = packets.len() - 1;
        for (n, entry) in packets.iter().enumerate() {
            self.packet.resize(entry.len as usize, 0);
            self.file.seek(SeekFrom::Start(entry.offset)).map_err(|e| e.to_string())?;
            self.file.read_exact(&mut self.packet).map_err(|e| e.to_string())?;
            let yuv = self.decoder.decode(&self.packet).map_err(|e| e.to_string())?;
            if n == last {
                let yuv = yuv.ok_or("the decoder returned no picture")?;
                to_pixels(&yuv, self.copy.colour, self.channel, &mut self.pixmap)?;
            }
        }
        self.decoded = Some(index);
        Ok(())
    }
}

fn to_pixels(yuv: &impl YUVSource, colour: Colour, channel: Channel, out: &mut Pixmap) -> Result<(), String> {
    let (w, h) = (out.width() as usize, out.height() as usize);
    if yuv.dimensions() != (w, h) {
        return Err(format!("the copy decodes to {:?}, not {w} x {h}", yuv.dimensions()));
    }
    let (kr, kb) = if colour.bt709 { (0.2126f32, 0.0722f32) } else { (0.299, 0.114) };
    let kg = 1.0 - kr - kb;
    let (black, ky, kc) = if colour.full_range { (0, 1.0, 1.0) } else { (16, 255.0 / 219.0, 255.0 / 224.0) };
    let fixed = |v: f32| (v * 65536.0).round() as i32;
    let luma = fixed(ky);
    let r_v = fixed(2.0 * (1.0 - kr) * kc);
    let g_u = fixed(2.0 * (1.0 - kb) * kb / kg * kc);
    let g_v = fixed(2.0 * (1.0 - kr) * kr / kg * kc);
    let b_u = fixed(2.0 * (1.0 - kb) * kc);

    let (sy, su, sv) = yuv.strides();
    for (row, line) in out.pixels_mut().chunks_exact_mut(w).enumerate() {
        let y = &yuv.y()[row * sy..][..w];
        let u = &yuv.u()[row / 2 * su..][..w / 2];
        let v = &yuv.v()[row / 2 * sv..][..w / 2];
        for (((pair, y), u), v) in line.chunks_exact_mut(2).zip(y.chunks_exact(2)).zip(u).zip(v) {
            let (u, v) = (*u as i32 - 128, *v as i32 - 128);
            let (dr, dg, db) = (r_v * v, -g_u * u - g_v * v, b_u * u);
            for (px, y) in pair.iter_mut().zip(y) {
                let l = (*y as i32 - black) * luma + 32768;
                let [r, g, b] = [l + dr, l + dg, l + db].map(|c| (c >> 16).clamp(0, 255) as u8);
                *px = match channel {
                    Channel::Colour => PremultipliedColorU8::from_rgba(r, g, b, 255).unwrap(),
                    // As a mask picture: white kept, black cut away.
                    Channel::Luminance => {
                        let a = (r as f32 * 0.2126 + g as f32 * 0.7152 + b as f32 * 0.0722).round() as u8;
                        PremultipliedColorU8::from_rgba(a, a, a, a).unwrap()
                    }
                };
            }
        }
    }
    Ok(())
}

/// Names a copy by everything that shapes it, so a replaced file or a resized
/// layer gets a new one. FNV-1a, because std's hasher may change between builds.
fn fingerprint(file: &Path, meta: &std::fs::Metadata, target: &Target) -> u64 {
    let modified = meta.modified().ok().and_then(|t| t.duration_since(SystemTime::UNIX_EPOCH).ok()).unwrap_or_default();
    let text = format!("{}|{}|{}|{target:?}", file.display(), meta.len(), modified.as_nanos());
    text.bytes().fold(0xcbf2_9ce4_8422_2325, |h, b| (h ^ b as u64).wrapping_mul(0x0000_0100_0000_01b3))
}

/// Removes copies abandoned half-way and, past the limit, those played least
/// recently. Only this module's own files are touched.
fn tidy(cache: &Path) {
    let Ok(dir) = std::fs::read_dir(cache) else { return };
    let mut kept = Vec::new();
    for entry in dir.flatten() {
        let (path, Ok(meta)) = (entry.path(), entry.metadata()) else { continue };
        let modified = meta.modified().unwrap_or(SystemTime::UNIX_EPOCH);
        match path.extension().and_then(|e| e.to_str()) {
            Some("aiovid") => kept.push((modified, meta.len(), path)),
            // A day: long enough that nothing can still be writing it.
            Some("tmp") if modified.elapsed().is_ok_and(|age| age > Duration::from_secs(86_400)) => {
                let _ = std::fs::remove_file(path);
            }
            _ => {}
        }
    }
    kept.sort();
    let mut total: u64 = kept.iter().map(|k| k.1).sum();
    for (_, len, path) in kept {
        if total <= CACHE_LIMIT {
            break;
        }
        if std::fs::remove_file(path).is_ok() {
            total -= len;
        }
    }
}

fn u32_at(bytes: &[u8], at: usize) -> u32 {
    u32::from_le_bytes(bytes[at..at + 4].try_into().unwrap())
}

fn u64_at(bytes: &[u8], at: usize) -> u64 {
    u64::from_le_bytes(bytes[at..at + 8].try_into().unwrap())
}

/// Opens a video file with whatever this system decodes video with.
pub fn open_file(path: &Path) -> Result<Box<dyn Source>, String> {
    if has_alpha(path) {
        return Err("a video with transparency".into());
    }
    #[cfg(windows)]
    return super::video_mf::open(path);
    #[cfg(not(windows))]
    Err("video needs Media Foundation, which only Windows has".into())
}

/// Whether a WebM file declares an alpha channel (AlphaMode = 1). Media
/// Foundation would drop it and draw the video opaque; the app keeps it.
fn has_alpha(path: &Path) -> bool {
    let mut head = Vec::new();
    let Ok(file) = File::open(path) else { return false };
    let _ = file.take(64 * 1024).read_to_end(&mut head);
    head.starts_with(&[0x1a, 0x45, 0xdf, 0xa3]) && head.windows(4).any(|w| w == [0x53, 0xc0, 0x81, 0x01])
}

#[cfg(test)]
pub mod tests {
    use super::*;

    /// A made-up video: grey that brightens by one step a frame, with a red
    /// left half, so a picture tells which frame it is and which way round.
    pub struct Fake {
        pub width: usize,
        pub height: usize,
        pub frames: usize,
        pub fps: f64,
        pub at: usize,
        /// Slows reading down, to look at a copy that is still being written.
        pub pause: Duration,
        pub fail_at: Option<usize>,
    }

    impl Fake {
        pub fn new(width: usize, height: usize, frames: usize, fps: f64) -> Self {
            Self { width, height, frames, fps, at: 0, pause: Duration::ZERO, fail_at: None }
        }
    }

    pub fn level(frame: usize) -> u8 {
        40 + (frame * 2 % 180) as u8
    }

    impl Source for Fake {
        fn display_size(&self) -> (f32, f32) {
            (self.width as f32, self.height as f32)
        }
        fn next(&mut self, sink: &mut dyn FnMut(&Picture) -> Result<(), String>) -> Result<bool, String> {
            if self.at == self.frames {
                return Ok(false);
            }
            if self.fail_at == Some(self.at) {
                return Err("damaged".into());
            }
            if self.at > 0 {
                std::thread::sleep(self.pause);
            }
            // Rows wider than the picture, as decoders pad them.
            let stride = self.width + 32;
            let y = vec![level(self.at); stride * self.height];
            let mut uv = vec![128u8; stride * self.height / 2];
            for row in uv.chunks_exact_mut(stride) {
                for pair in row[..self.width / 2].chunks_exact_mut(2) {
                    pair.copy_from_slice(&[100, 200]);
                }
            }
            sink(&Picture {
                y: &y,
                uv: &uv,
                stride,
                width: self.width,
                height: self.height,
                colour: Colour { bt709: true, full_range: false },
                // Files often do not start at zero.
                pts_ms: 80.0 + self.at as f64 * 1000.0 / self.fps,
                duration_ms: 1000.0 / self.fps,
            })?;
            self.at += 1;
            Ok(true)
        }
    }

    /// A folder with a stand-in for the user's file.
    pub fn folder(name: &str) -> (PathBuf, PathBuf) {
        let dir = std::env::temp_dir().join(format!("aio-video-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("clip.mp4");
        std::fs::write(&file, b"stand-in").unwrap();
        (dir, file)
    }

    pub fn whole_panel() -> Target {
        Target { width: 320.0, height: 320.0, fit: "cover".into() }
    }

    fn soon() -> Instant {
        Instant::now() + Duration::from_secs(20)
    }

    fn wait(copy: &Copy) {
        let began = Instant::now();
        while !copy.finished() {
            assert!(began.elapsed() < Duration::from_secs(60), "the copy never finished");
            std::thread::sleep(Duration::from_millis(5));
        }
    }

    /// The grey a frame shows on its right half, in the source's own scale.
    fn seen(pm: &Pixmap) -> i32 {
        let p = pm.pixel(pm.width() - 8, pm.height() / 2).unwrap();
        assert!((p.red() as i32 - p.blue() as i32).abs() < 12, "the right half is grey: {p:?}");
        (p.green() as f32 * 219.0 / 255.0 + 16.0).round() as i32
    }

    fn assert_frame(pm: &Pixmap, source_frame: usize) {
        let (got, want) = (seen(pm), level(source_frame) as i32);
        assert!((got - want).abs() <= 3, "frame {source_frame}: level {got}, not {want}");
    }

    #[test]
    fn a_copy_plays_loops_and_jumps() {
        let (dir, file) = folder("plays");
        let copy = Copy::prepare(&file, &dir, &whole_panel(), soon(), |_| Ok(Box::new(Fake::new(640, 360, 75, 30.0)))).unwrap();
        wait(&copy);
        // Covering a square with 16:9 needs 569 across; stored even.
        assert_eq!((copy.width, copy.height), (568, 320));
        let mut track = Track::new(copy, Channel::Colour).unwrap();
        let at = |track: &Track, frame: f64, looping| track.frame_at(frame * 1000.0 / 30.0 + 5.0, 1.0, looping);
        for frame in [0usize, 1, 2, 40, 41, 3, 74, 29, 30, 0] {
            let index = at(&track, frame as f64, true);
            assert_eq!(index, frame);
            assert_frame(track.frame(index), frame);
        }
        assert_eq!(at(&track, 75.0, true), 0, "the loop starts over");
        assert_eq!(at(&track, 78.0, true), 3);
        assert_eq!(at(&track, 78.0, false), 74, "without looping it stands on the last frame");
        assert_eq!(track.frame_at(505.0, 2.0, true), 30, "double speed");
        let left = track.frame(0).pixel(20, 160).unwrap();
        assert!(left.red() > left.green() + 60, "the left half is red: {left:?}");
        std::fs::remove_dir_all(dir).unwrap();
    }

    /// Pictures sent by the window become a copy the daemon finds by itself.
    #[test]
    fn a_recording_is_played_like_any_copy() {
        let (dir, file) = folder("recording");
        let cache = dir.join("cache");
        let target = Target { width: 64.0, height: 64.0, fit: "contain".into() };
        let begin = || Recording::begin(&file, &cache, &target, (128, 128), soon()).unwrap();
        let mut recording = begin().expect("nothing here can read the file");
        let (w, h) = recording.size();
        assert_eq!((w, h), (64, 64));
        let shade = |n: u8| [200, n * 20, 40, 255].repeat(w * h);
        assert!(recording.add(0.0, &[0; 7]).is_err());
        for n in 0..10 {
            recording.add(500.0 + n as f64 * 40.0, &shade(n)).unwrap();
            // The same moment again.
            recording.add(500.0 + n as f64 * 40.0, &shade(0)).unwrap();
        }
        recording.finish(400.0).unwrap();
        assert!(begin().is_none(), "it is there now");

        let copy = Copy::prepare(&file, &cache, &target, soon(), |_| Err("must not be opened".into())).unwrap();
        let mut track = Track::new(copy, Channel::Colour).unwrap();
        for (ms, n) in [(0.0, 0u8), (90.0, 2), (399.0, 9), (450.0, 1)] {
            let index = track.frame_at(ms, 1.0, true);
            let p = track.frame(index).pixels()[(32 * 64 + 32) as usize];
            let off = |a: u8, b: u8| (a as i32 - b as i32).abs();
            assert!(off(p.red(), 200) < 8 && off(p.green(), n * 20) < 8 && off(p.blue(), 40) < 8, "{ms} ms: {p:?}, expected step {n}");
        }

        let mut left = Recording::begin(&file, &cache, &Target { width: 32.0, ..target.clone() }, (128, 128), soon()).unwrap().unwrap();
        let (w, h) = left.size();
        left.add(0.0, &[9, 9, 9, 255].repeat(w * h)).unwrap();
        drop(left);
        let names: Vec<_> = std::fs::read_dir(&cache).unwrap().map(|e| e.unwrap().file_name()).collect();
        assert_eq!(names.len(), 1, "an unfinished one stays behind: {names:?}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_finished_copy_is_used_again() {
        let (dir, file) = folder("again");
        let first = Copy::prepare(&file, &dir, &whole_panel(), soon(), |_| Ok(Box::new(Fake::new(320, 320, 20, 25.0)))).unwrap();
        wait(&first);
        let count = first.index.lock().unwrap().entries.len();
        drop(first);
        let stored = || std::fs::read_dir(&dir).unwrap().flatten().find(|e| e.path().extension().is_some_and(|x| x == "aiovid"));
        let began = Instant::now();
        while stored().is_none() {
            assert!(began.elapsed() < Duration::from_secs(20), "the copy was not kept");
            std::thread::sleep(Duration::from_millis(5));
        }
        let again = Copy::prepare(&file, &dir, &whole_panel(), soon(), |_| Err("read twice".into())).unwrap();
        assert_eq!(again.index.lock().unwrap().entries.len(), count);
        assert_eq!(again.index.lock().unwrap().duration_ms.map(f64::round), Some(800.0));
        assert_frame(Track::new(again, Channel::Colour).unwrap().frame(7), 7);

        // A cut-off copy is thrown away and made again, and another size is another copy.
        let path = stored().unwrap().path();
        let bytes = std::fs::read(&path).unwrap();
        std::fs::write(&path, &bytes[..bytes.len() - 10]).unwrap();
        assert!(Copy::prepare(&file, &dir, &whole_panel(), soon(), |_| Err("read twice".into())).is_err());
        let small = Target { width: 100.0, height: 100.0, fit: "contain".into() };
        let small = Copy::prepare(&file, &dir, &small, soon(), |_| Ok(Box::new(Fake::new(320, 320, 3, 25.0)))).unwrap();
        assert_eq!((small.width, small.height), (100, 100));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn it_plays_while_it_is_being_written() {
        let (dir, file) = folder("growing");
        let copy = Copy::prepare(&file, &dir, &whole_panel(), soon(), |_| {
            Ok(Box::new(Fake { pause: Duration::from_millis(20), ..Fake::new(320, 320, 60, 30.0) }))
        })
        .unwrap();
        assert!(!copy.finished());
        let mut track = Track::new(copy.clone(), Channel::Colour).unwrap();
        let far = track.frame_at(60_000.0, 1.0, true);
        assert!(far < 59, "it holds the newest frame, not {far}");
        assert_frame(track.frame(far), far);
        wait(&copy);
        assert_frame(track.frame(59), 59);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_fast_video_is_thinned_and_a_damaged_one_plays_what_it_has() {
        let (dir, file) = folder("thinned");
        let copy = Copy::prepare(&file, &dir, &whole_panel(), soon(), |_| {
            Ok(Box::new(Fake { fail_at: Some(60), ..Fake::new(320, 320, 120, 60.0) }))
        })
        .unwrap();
        wait(&copy);
        assert_eq!(copy.index.lock().unwrap().entries.len(), 30);
        assert_eq!(copy.index.lock().unwrap().duration_ms.map(f64::round), Some(1000.0));
        std::thread::sleep(Duration::from_millis(200));
        let kept = std::fs::read_dir(&dir).unwrap().flatten().filter(|e| e.path().extension().is_some_and(|x| x == "aiovid")).count();
        assert_eq!(kept, 0, "a damaged copy is not kept");
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_file_that_does_not_open_says_why() {
        let (dir, file) = folder("refused");
        let error = |r: Result<Arc<Copy>, String>| r.err().unwrap();
        assert_eq!(error(Copy::prepare(&file, &dir, &whole_panel(), soon(), |_| Err("no decoder".into()))), "no decoder");
        let began = Instant::now();
        let slow = Copy::prepare(&file, &dir, &whole_panel(), began + Duration::from_millis(50), |_| {
            std::thread::sleep(Duration::from_millis(600));
            Err("too late".into())
        });
        assert_eq!(error(slow), "the video did not open in time");
        assert!(began.elapsed() < Duration::from_millis(500));

        std::fs::write(&file, [&[0x1a, 0x45, 0xdf, 0xa3, 0, 0][..], &[0x53, 0xc0, 0x81, 0x01]].concat()).unwrap();
        assert!(has_alpha(&file));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn colours_survive_both_ranges() {
        for (colour, y, want) in [
            (Colour { bt709: true, full_range: false }, 235u8, 255i32),
            (Colour { bt709: false, full_range: false }, 16, 0),
            (Colour { bt709: true, full_range: true }, 128, 128),
        ] {
            let (y, c) = (vec![y; 256], vec![128u8; 64]);
            let mut pm = Pixmap::new(16, 16).unwrap();
            to_pixels(&YUVSlices::new((&y, &c, &c), (16, 16), (16, 8, 8)), colour, Channel::Colour, &mut pm).unwrap();
            let p = pm.pixel(3, 3).unwrap();
            assert!([p.red(), p.green(), p.blue()].iter().all(|v| (*v as i32 - want).abs() <= 1), "{colour:?}: {p:?}");
        }
    }
}
