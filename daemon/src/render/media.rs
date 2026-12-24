//! Images, GIFs and videos from a theme's own folder.
//!
//! A file is decoded once. What is drawn is a copy already resized to the size
//! it lands at on the panel, made once per size with a proper filter: scaling
//! a large photo down on every frame would cost far more than the rest of the
//! frame and alias badly besides.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Instant;

use image::{imageops::FilterType, AnimationDecoder, ImageDecoder, RgbaImage};
use tiny_skia::Pixmap;

use super::canvas::pixmap_from_rgba;
use super::theme::fit_rect;
use super::video::{self, Copy, Target, Track};

/// All frames of one GIF together as they are kept, 512 MB.
const MAX_GIF_PIXELS: usize = 128 * 1024 * 1024;

/// Resized copies kept at once, 48 MB. Making one again is cheap: the decoded
/// frames are already close to the size they are drawn at.
const MAX_SIZED_PIXELS: usize = 12 * 1024 * 1024;

/// A decoded file, its frames no larger than the layers showing them need.
pub enum Media {
    Still { image: RgbaImage, size: (u32, u32) },
    /// Composited frames and their delays in ms.
    Animated { frames: Vec<(RgbaImage, f32)>, total: f32, size: (u32, u32) },
    Missing,
}

impl Media {
    /// The size of the picture in the file.
    pub fn size(&self) -> Option<(u32, u32)> {
        match self {
            Media::Still { size, .. } | Media::Animated { size, .. } => Some(*size),
            Media::Missing => None,
        }
    }

    /// Frame index at `elapsed_ms` of layer time, as the frontend's `gifFrameAt`.
    pub fn frame_at(&self, timestamp: f64, speed: f32, looping: bool) -> usize {
        let Media::Animated { frames, total, .. } = self else { return 0 };
        if frames.is_empty() {
            return 0;
        }
        let rate = if speed.is_finite() && speed > 0.0 { speed } else { 1.0 };
        let total = *total as f64;
        let elapsed = timestamp.max(0.0) * rate as f64;
        if !looping && elapsed >= total {
            return frames.len() - 1;
        }
        let offset = elapsed % total;
        let mut acc = 0.0;
        for (i, (_, delay)) in frames.iter().enumerate() {
            acc += delay;
            if offset <= acc as f64 {
                return i;
            }
        }
        0
    }

    fn frame(&self, index: usize) -> Option<&RgbaImage> {
        match self {
            Media::Still { image, .. } => Some(image),
            Media::Animated { frames, .. } => frames.get(index).map(|f| &f.0),
            Media::Missing => None,
        }
    }
}

/// What a frame is converted to before it is drawn.
#[derive(Clone, Copy, PartialEq, Eq, Hash)]
pub enum Channel {
    Colour,
    /// White kept, black cut away: a mask drawn in an image editor.
    Luminance,
}

pub struct MediaCache {
    root: PathBuf,
    /// The boxes each file is fitted into: width, height and how.
    boxes: HashMap<String, Vec<(f32, f32, String)>>,
    decoded: HashMap<String, Media>,
    sized: HashMap<(String, usize, u32, u32, Channel), Pixmap>,
    /// Prepared videos, shared by layers of the same size, and who plays them.
    copies: Vec<(String, Target, Arc<Copy>)>,
    tracks: HashMap<String, Track>,
}

impl MediaCache {
    pub fn new(theme_dir: &Path) -> Self {
        Self { root: theme_dir.to_path_buf(), boxes: HashMap::new(), decoded: HashMap::new(), sized: HashMap::new(), copies: Vec::new(), tracks: HashMap::new() }
    }

    /// Announces a layer that shows `asset`, before the file is first decoded.
    /// Frames are shrunk to the largest of these: a GIF of 200 frames of
    /// 480 × 480 takes 184 MB as it is and 82 MB at the size of the panel.
    pub fn announce(&mut self, asset: &str, width: f32, height: f32, fit: &str) {
        self.boxes.entry(asset.to_string()).or_default().push((width, height, fit.to_string()));
    }

    /// The size to keep the frames of `asset` at, given that of the file.
    fn kept_size(&self, asset: &str, (w, h): (u32, u32)) -> (u32, u32) {
        let Some(boxes) = self.boxes.get(asset) else { return (w, h) };
        let mut most = (1, 1);
        for (bw, bh, fit) in boxes {
            let (_, _, tw, th) = fit_rect(w as f32, h as f32, *bw, *bh, fit);
            most = (most.0.max(tw.round() as u32), most.1.max(th.round() as u32));
        }
        (most.0.min(w), most.1.min(h))
    }

    pub fn get(&mut self, asset: &str) -> &Media {
        if !self.decoded.contains_key(asset) {
            let media = self.load(asset);
            self.decoded.insert(asset.to_string(), media);
        }
        &self.decoded[asset]
    }

    /// The app validates asset paths as relative and inside the theme; refuse anything else.
    fn path(&self, asset: &str) -> Option<PathBuf> {
        let ok = !asset.is_empty() && !asset.contains("..") && !Path::new(asset).is_absolute();
        ok.then(|| self.root.join(asset))
    }

    /// Makes `asset` ready to play in the layer `id`.
    pub fn prepare_video(
        &mut self,
        id: &str,
        asset: &str,
        target: Target,
        channel: Channel,
        deadline: Instant,
    ) -> Result<(), String> {
        let held = self.copies.iter().find(|(a, t, _)| a == asset && *t == target).map(|c| c.2.clone());
        let copy = match held {
            Some(copy) => copy,
            None => {
                let file = self.path(asset).ok_or("bad asset path")?;
                // Themes live in <data>/themes/<id>; the copies in <data>/video-cache.
                let data = self.root.parent().and_then(Path::parent).unwrap_or(&self.root);
                let copy = Copy::prepare(&file, &data.join("video-cache"), &target, deadline, video::open_file)?;
                self.copies.push((asset.to_string(), target, copy.clone()));
                copy
            }
        };
        self.tracks.insert(id.to_string(), Track::new(copy, channel)?);
        Ok(())
    }

    #[cfg(test)]
    pub fn insert_track(&mut self, id: &str, track: Track) {
        self.tracks.insert(id.to_string(), track);
    }

    /// The video of layer `id`, once `prepare_video` has made it ready.
    pub fn track(&mut self, id: &str) -> Option<&mut Track> {
        self.tracks.get_mut(id)
    }

    fn load(&self, asset: &str) -> Media {
        let Some(path) = self.path(asset) else { return Media::Missing };
        let Ok(bytes) = std::fs::read(&path) else { return Media::Missing };
        if asset.to_ascii_lowercase().ends_with(".gif") {
            if let Ok(decoder) = image::codecs::gif::GifDecoder::new(std::io::Cursor::new(&bytes)) {
                let mut frames: Vec<(RgbaImage, f32)> = Vec::new();
                let mut shrunk = 0;
                let mut total = 0.0;
                // Stops at the first bad frame: for a file cut short the decoder
                // answers with the same error for ever.
                let mut room = MAX_GIF_PIXELS;
                let size = decoder.dimensions();
                let kept = self.kept_size(asset, size);
                let pixels = kept.0 as usize * kept.1 as usize;
                for frame in decoder.into_frames().map_while(Result::ok) {
                    if pixels > room {
                        eprintln!("[render] {} is too long; showing its first {} frames", path.display(), frames.len());
                        break;
                    }
                    room -= pixels;
                    let (num, den) = frame.delay().numer_denom_ms();
                    let ms = if den == 0 { 0.0 } else { num as f32 / den as f32 };
                    // Browsers treat a zero delay as 100 ms, and so does the frontend.
                    let delay = if ms > 0.0 { ms } else { 100.0 };
                    total += delay;
                    frames.push((frame.into_buffer(), delay));
                    if frames.len() - shrunk >= SHRINK_AT_ONCE {
                        shrink(&mut frames[shrunk..], kept);
                        shrunk = frames.len();
                    }
                }
                shrink(&mut frames[shrunk..], kept);
                if frames.len() > 1 {
                    return Media::Animated { frames, total: if total > 0.0 { total } else { 1000.0 }, size };
                }
                if let Some((image, _)) = frames.into_iter().next() {
                    return Media::Still { image, size };
                }
            }
        }
        match image::load_from_memory(&bytes) {
            Ok(img) => {
                let size = (img.width(), img.height());
                Media::Still { image: resized(img.into_rgba8(), self.kept_size(asset, size)), size }
            }
            Err(error) => {
                eprintln!("[render] cannot decode {}: {error}", path.display());
                Media::Missing
            }
        }
    }

    /// Frame `index` of `asset` resized to `w × h` pixels, converted per `channel`.
    pub fn sized(&mut self, asset: &str, index: usize, w: u32, h: u32, channel: Channel) -> Option<&Pixmap> {
        let (w, h) = (w.clamp(1, 2048), h.clamp(1, 2048));
        let key = (asset.to_string(), index, w, h, channel);
        if !self.sized.contains_key(&key) {
            let frame = self.get(asset).frame(index)?;
            let mut resized = resized(frame.clone(), (w, h));
            if channel == Channel::Luminance {
                for px in resized.pixels_mut() {
                    let l = (px[0] as f32 * 0.2126 + px[1] as f32 * 0.7152 + px[2] as f32 * 0.0722) / 255.0;
                    // A pixel the file already made transparent stays cut away.
                    px.0 = [255, 255, 255, (l * px[3] as f32).round() as u8];
                }
            }
            let pm = pixmap_from_rgba(w, h, resized.as_raw())?;
            // Bounded: an animated GIF at several sizes adds up quickly.
            if self.sized.values().map(|pm| pm.pixels().len()).sum::<usize>() > MAX_SIZED_PIXELS {
                self.sized.clear();
            }
            self.sized.insert(key.clone(), pm);
        }
        self.sized.get(&key)
    }
}

/// How many full-size frames of a GIF may wait to be shrunk.
const SHRINK_AT_ONCE: usize = 16;

/// Shrinks frames on several cores: it takes longer than decoding them, and
/// the screen waits for the whole GIF.
fn shrink(frames: &mut [(RgbaImage, f32)], size: (u32, u32)) {
    if frames.first().is_none_or(|(image, _)| image.dimensions() == size) {
        return;
    }
    let cores = std::thread::available_parallelism().map_or(1, |n| n.get()).min(4);
    let share = frames.len().div_ceil(cores);
    std::thread::scope(|scope| {
        for part in frames.chunks_mut(share) {
            scope.spawn(move || {
                for (image, _) in part {
                    *image = resized(std::mem::take(image), size);
                }
            });
        }
    });
}

fn resized(image: RgbaImage, (w, h): (u32, u32)) -> RgbaImage {
    if image.dimensions() == (w, h) {
        return image;
    }
    let filter = if image.width() > w { FilterType::Triangle } else { FilterType::CatmullRom };
    image::imageops::resize(&image, w, h, filter)
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::{Delay, Frame, Rgba};

    /// A GIF cut short used to keep the decoding loop, and the daemon, busy for ever.
    #[test]
    fn a_gif_cut_short_shows_the_frames_it_has() {
        let mut gif = Vec::new();
        {
            let mut encoder = image::codecs::gif::GifEncoder::new(&mut gif);
            for n in 0..4u32 {
                let picture = RgbaImage::from_fn(48, 48, |x, y| Rgba([(x * y + n * 9) as u8, x as u8, y as u8, 255]));
                encoder.encode_frame(Frame::from_parts(picture, 0, 0, Delay::from_numer_denom_ms(100, 1))).unwrap();
            }
        }
        let dir = std::env::temp_dir().join(format!("aio-gif-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("cut.gif"), &gif[..gif.len() / 2]).unwrap();
        let (tx, rx) = std::sync::mpsc::channel();
        let root = dir.clone();
        std::thread::spawn(move || {
            let mut cache = MediaCache::new(&root);
            let _ = tx.send(matches!(cache.get("cut.gif"), Media::Still { .. } | Media::Animated { .. }));
        });
        let shown = rx.recv_timeout(std::time::Duration::from_secs(10));
        let _ = std::fs::remove_dir_all(&dir);
        assert_eq!(shown, Ok(true));
    }

    /// Frames are kept at the size the largest layer draws them at, and the
    /// layers are still laid out by the size of the file.
    #[test]
    fn frames_are_kept_no_larger_than_they_are_drawn() {
        let dir = std::env::temp_dir().join(format!("aio-kept-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        RgbaImage::from_pixel(1200, 600, Rgba([9, 9, 9, 255])).save(dir.join("photo.png")).unwrap();
        let mut cache = MediaCache::new(&dir);
        cache.announce("photo.png", 100.0, 100.0, "contain");
        cache.announce("photo.png", 320.0, 320.0, "cover");
        let photo = cache.get("photo.png");
        let kept = photo.frame(0).map(|frame| frame.dimensions());
        let size = photo.size();
        let _ = std::fs::remove_dir_all(&dir);
        assert_eq!((kept, size), (Some((640, 320)), Some((1200, 600))));
    }
}
