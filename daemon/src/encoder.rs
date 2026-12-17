//! FFmpeg (libx264) H.264 encoder, run as a long-lived subprocess.
//!
//! Raw RGBA frames are written to ffmpeg's stdin; a reader thread parses the
//! Annex-B H.264 stream on stdout into access units and sends each one to the
//! device as a 0x85 packet. `repeat-headers=1` makes ffmpeg emit SPS+PPS before
//! every IDR, so a keyframe is always a self-contained SPS+PPS+IDR unit.

use std::io::{Read, Write};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;

use crate::device::{Device, SIZE};
use crate::protocol;

pub struct FfmpegEncoder {
    stdin: Option<ChildStdin>,
    child: Child,
}

impl FfmpegEncoder {
    /// Spawn ffmpeg and a reader thread that forwards access units to the device.
    /// `last_keyframe` is updated by the reader thread (so the engine can re-send
    /// it to hold a static image when no new frames arrive).
    pub fn spawn(
        device: Arc<Mutex<Option<Device>>>,
        last_keyframe: Arc<Mutex<Vec<u8>>>,
        fps: u32,
        bitrate: u32,
        stop: Arc<AtomicBool>,
    ) -> Result<Self, String> {
        let capped = bitrate.clamp(50_000, SAFE_BITRATE);
        if capped != bitrate {
            eprintln!(
                "[aio-stream] bitrate {bitrate} exceeds the {SAFE_BITRATE} bit/s the link can carry; using {capped}"
            );
        }
        let args = ffmpeg_args(SIZE, SIZE, fps.max(1), capped);

        let mut child = Command::new("ffmpeg")
            .args(&args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|e| format!("spawn ffmpeg failed: {e} (is ffmpeg on PATH?)"))?;

        let stdin = child.stdin.take().ok_or("ffmpeg stdin unavailable")?;
        let stdout = child.stdout.take().ok_or("ffmpeg stdout unavailable")?;
        let stderr = child.stderr.take();

        // Drain stderr on a thread so ffmpeg never blocks on a full pipe (and so
        // we can log encode errors without blocking the hot path).
        if let Some(mut err) = stderr {
            thread::Builder::new()
                .name("aio-ffmpeg-err".into())
                .spawn(move || {
                    let mut buf = [0u8; 4096];
                    loop {
                        match err.read(&mut buf) {
                            Ok(0) | Err(_) => break,
                            Ok(n) => eprintln!("[ffmpeg] {}", String::from_utf8_lossy(&buf[..n]).trim_end()),
                        }
                    }
                })
                .ok();
        }

        thread::Builder::new()
            .name("aio-ffmpeg-read".into())
            .spawn(move || read_loop(stdout, device, last_keyframe, stop))
            .map_err(|e| format!("spawn reader thread: {e}"))?;

        Ok(Self {
            stdin: Some(stdin),
            child,
        })
    }

    /// Feed one RGBA8 frame. Returns Err if ffmpeg died (caller should respawn).
    pub fn encode_frame(&mut self, rgba: &[u8]) -> Result<(), String> {
        let stdin = self.stdin.as_mut().ok_or("ffmpeg stdin closed")?;
        stdin
            .write_all(rgba)
            .and_then(|_| stdin.flush())
            .map_err(|e| format!("ffmpeg stdin write failed: {e}"))
    }
}

impl Drop for FfmpegEncoder {
    fn drop(&mut self) {
        self.stdin.take(); // EOF → ffmpeg flushes and exits
        let _ = self.child.kill();
    }
}

/// Usable throughput of the link, in bits per second.
///
/// Measured, not derived: the panel is a USB CDC ACM gadget
/// (USB\VID_1F3A&PID_0007), so its 1,000,000 baud setting is nominal and the
/// bytes actually travel over a USB Full Speed bulk pipe. Writing real 0x85
/// packets to COM3 for ten seconds sustained 1.31 MB/s with the driver's
/// write queue draining to zero, both with 5 KB and 16 KB frames. An earlier
/// comment here claimed 800 kbit/s by treating the port as a physical UART;
/// that was wrong by more than a factor of ten.
pub const LINK_BITS_PER_SECOND: u32 = 10_400_000;

/// Ceiling on a requested bitrate.
///
/// Not the link, which carries 10,400 kbit/s, and not the encoder profile:
/// level 2.1 nominally allows 4,000 kbit/s and the panel plainly ignores that,
/// since the vendor application sends 5,011 kbit/s with a level 2.1 SPS and it
/// decodes cleanly. What binds is the panel itself. At 5,000 kbit/s (about
/// 640 KiB/s) the picture holds; at 6,000 (about 730 KiB/s) it falls behind,
/// the delay grows and the image breaks up within ten seconds. This sits just
/// above the rate that was seen to work, so a caller cannot ask for a stream
/// the panel is known to choke on.
pub const SAFE_BITRATE: u32 = 5_500_000;

/// What a stream asks for when the caller names no bitrate.
///
/// Measured from the vendor application, captured twice over USB. Mirroring a
/// near-static desktop it uses only 275 kbit/s, because a frame that changes
/// nothing costs 15 bytes. Playing video it uses 5,011 kbit/s, with P frames
/// of about 20 KB. The second figure is the one that matters here: the panel
/// sustains it at 32 frames a second, and the first version of this daemon to
/// use P frames asked for a tenth of it, which is why its picture stayed
/// coarse next to the vendor's.
pub const DEFAULT_BITRATE: u32 = 5_000_000;

/// Frames between keyframes.
///
/// The vendor stream is not all-intra: 4,545 of its 5,049 packets carry a lone
/// P frame of 15 to 721 bytes, and an SPS+PPS+IDR arrives every 314 ms or so,
/// roughly every tenth frame. The firmware therefore decodes P frames perfectly
/// well. The note in the reference backend about "SPS+PPS+IDR in one packet"
/// describes the keyframe packet alone; reading it as "every packet must be a
/// keyframe" is what forced `-g 1` here, and that is what made the picture
/// coarse at a low bitrate and jerky at a high one.
pub const KEYFRAME_INTERVAL: u32 = 10;

/// Names how this daemon feeds the panel. The app refuses to talk to a daemon
/// that answers with a different string: an old daemon left running from a
/// previous version would otherwise keep streaming the wrong thing, and the fix
/// would look like it had not been applied at all.
pub const STREAM_CONTRACT: &str = "h264-baseline-gop10-30fps-5m-v8";

/// Frames a second the panel is fed by default.
///
/// Thirty, just under the rate the panel itself runs at.
///
/// The panel shows its own fixed rate, about 32 frames a second, and whatever
/// is sent above that does not speed it up — it queues. Fed 60 a second the
/// picture played visibly slowly and the delay grew without limit, to 17
/// seconds; fed 30 the delay stayed under a second and stopped growing. The
/// vendor application sends 32 and has no delay at all.
///
/// A counting stream that was cut dead seemed at first to prove the panel kept
/// up with 60, since it ended on frame 599 of 600 — but it had simply drained
/// its backlog during the seconds after the cut. Arrival is not display.
pub const DEFAULT_FPS: u32 = 30;

fn ffmpeg_args(w: u32, h: u32, fps: u32, bitrate: u32) -> Vec<String> {
    vec![
        "-hide_banner".into(),
        "-loglevel".into(), "error".into(),
        "-f".into(), "rawvideo".into(),
        "-pix_fmt".into(), "rgba".into(),
        "-s".into(), format!("{w}x{h}"),
        "-r".into(), fps.to_string(),
        "-i".into(), "pipe:0".into(),
        "-an".into(),
        // Baseline, exactly like the panel's own vendor stream: its reference SPS
        // reads 67 42 c0 15 …, that is profile_idc 66 (Baseline) at level 2.1.
        // A High-profile stream uses tools this decoder does not implement.
        "-c:v".into(), "libx264".into(),
        "-profile:v".into(), "baseline".into(),
        "-level".into(), "2.1".into(),
        "-pix_fmt".into(), "yuv420p".into(),
        "-preset".into(), "veryfast".into(),
        "-tune".into(), "zerolatency".into(),
        // A keyframe every KEYFRAME_INTERVAL frames, with P frames in between,
        // which is what the vendor application sends this panel.
        "-g".into(), KEYFRAME_INTERVAL.to_string(),
        // repeat-headers puts SPS+PPS in front of every IDR, so a keyframe
        // reaches the panel as the single SPS+PPS+IDR packet it expects.
        "-b:v".into(), bitrate.to_string(),
        "-maxrate".into(), bitrate.to_string(),
        "-bufsize".into(), bitrate.to_string(),
        // sliced-threads, which -tune zerolatency turns on, cuts every frame into
        // several IDR slices. The firmware wants SPS+PPS+one IDR per 0x85 packet,
        // and read_loop emits a packet per IDR NAL, so a sliced frame arrived as
        // one short keyframe plus headerless fragments: the top of the picture
        // drew correctly and the rest was garbage until the panel was power-cycled.
        // threads=1 as well, and it is not about speed. x264 with several frame
        // threads does not emit a frame until that many later ones are in
        // flight, so it held every picture back by threads-1 frames: measured
        // at 300 ms here, against 2.3 ms on one thread. One thread encodes
        // 320x320 at 30 fps with room to spare.
        "-x264-params".into(), "repeat-headers=1:sliced-threads=0:threads=1".into(),
        "-fps_mode".into(), "passthrough".into(),
        "-flush_packets".into(), "1".into(),
        "-f".into(), "h264".into(),
        "pipe:1".into(),
    ]
}

fn read_loop(
    mut stdout: impl Read,
    device: Arc<Mutex<Option<Device>>>,
    last_keyframe: Arc<Mutex<Vec<u8>>>,
    stop: Arc<AtomicBool>,
) {
    let mut buf: Vec<u8> = Vec::new();
    let mut pending: Vec<u8> = Vec::new(); // SPS+PPS awaiting IDR
    let mut chunk = [0u8; 8192];
    loop {
        if stop.load(Ordering::Relaxed) {
            return;
        }
        match stdout.read(&mut chunk) {
            Ok(0) => return, // EOF (ffmpeg exited)
            Ok(n) => {
                buf.extend_from_slice(&chunk[..n]);
                if !process(&mut buf, &mut pending, &device, &last_keyframe) {
                    // Device write failed (unplugged?) — stop the whole stream.
                    stop.store(true, Ordering::Relaxed);
                    return;
                }
            }
            Err(_) => return,
        }
    }
}

/// Pull complete access units out of `buf` (leaving partial NALs), forwarding
/// each to the device. A keyframe (SPS+PPS+IDR) is grouped into one packet.
/// Returns false when a device write fails (device gone) so the caller stops.
fn process(
    buf: &mut Vec<u8>,
    pending: &mut Vec<u8>,
    device: &Arc<Mutex<Option<Device>>>,
    last_keyframe: &Arc<Mutex<Vec<u8>>>,
) -> bool {
    loop {
        let Some((start, clen)) = protocol::find_start(buf) else {
            if buf.len() > 1_000_000 {
                buf.clear();
            }
            return true;
        };
        if start > 0 {
            buf.drain(..start);
            continue;
        }
        let ps = clen;
        let Some((rel, _)) = protocol::find_start(&buf[ps..]) else {
            return true; // partial NAL — wait for more bytes
        };
        let pe = ps + rel;
        let nal = &buf[ps..pe];
        let t = protocol::nal_type(nal);
        match t {
            7 => {
                // SPS: flush any previous unit, begin a keyframe.
                if !pending.is_empty() {
                    if !send(device, last_keyframe, pending) {
                        return false;
                    }
                    pending.clear();
                }
                push_nal(pending, nal);
            }
            8 => push_nal(pending, nal),
            5 => {
                // IDR completes the keyframe. Without SPS+PPS ahead of it this is
                // an extra slice of a frame we already sent, and the firmware has
                // no way to decode it on its own: sending it is what wedged the
                // panel. The encoder is configured for one slice a frame, so this
                // branch should stay unreachable; drop it if it ever is not.
                if pending.is_empty() {
                    eprintln!(
                        "[aio-stream] dropping an IDR slice with no SPS/PPS: the encoder                          produced a multi-slice frame, which this panel cannot decode"
                    );
                    buf.drain(..pe);
                    continue;
                }
                push_nal(pending, nal);
                if !send(device, last_keyframe, pending) {
                    return false;
                }
                pending.clear();
            }
            1 => {
                // P-frame: a complete unit on its own.
                if !pending.is_empty() {
                    if !send(device, last_keyframe, pending) {
                        return false;
                    }
                    pending.clear();
                }
                let mut p = Vec::new();
                push_nal(&mut p, nal);
                if !send(device, last_keyframe, &p) {
                    return false;
                }
            }
            _ => {} // skip SEI/AUD/filler
        }
        buf.drain(..pe);
    }
}

fn push_nal(au: &mut Vec<u8>, nal: &[u8]) {
    au.extend_from_slice(&[0, 0, 0, 1]);
    au.extend_from_slice(nal);
}

fn send(device: &Arc<Mutex<Option<Device>>>, last_keyframe: &Arc<Mutex<Vec<u8>>>, au: &[u8]) -> bool {
    if au.is_empty() {
        return true;
    }
    if protocol::has_idr(au) {
        *last_keyframe.lock().unwrap() = au.to_vec();
    }
    let result = {
        let mut guard = device.lock().unwrap();
        match guard.as_mut() {
            Some(dev) => dev.send_frame(au).map_err(|e| e.to_string()),
            None => Err("device disconnected".to_string()),
        }
    };
    match result {
        Ok(()) => true,
        Err(e) => {
            eprintln!("[aio-stream] device write failed: {e}");
            // Drop the device so the next connect() can re-open it. The reader
            // loop stops the whole stream on a false return.
            *device.lock().unwrap() = None;
            false
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::device::{find_port, Device};
    use std::time::Duration;

    fn solid(r: u8, g: u8, b: u8) -> Vec<u8> {
        let mut rgba = vec![0u8; (SIZE * SIZE * 4) as usize];
        for px in rgba.chunks_exact_mut(4) {
            px[0] = r;
            px[1] = g;
            px[2] = b;
            px[3] = 255;
        }
        rgba
    }

    /// Full FFmpeg -> device path. Streams RED for 4s then GREEN for 2s so a
    /// human can see it on the LCD. Run: `cargo test ffmpeg_stream_smoke -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn ffmpeg_stream_smoke() {
        let port = find_port().expect("no AIO device");
        let mut dev = Device::open(&port).expect("open failed");
        dev.init(255).expect("init failed");
        println!("firmware: {:?}", dev.firmware);

        let device: Arc<Mutex<Option<Device>>> = Arc::new(Mutex::new(Some(dev)));
        let last_keyframe = Arc::new(Mutex::new(Vec::new()));
        let stop = Arc::new(AtomicBool::new(false));

        let mut enc =
            FfmpegEncoder::spawn(device, last_keyframe, 15, 2_000_000, stop).expect("spawn ffmpeg");

        let red = solid(255, 0, 0);
        let green = solid(0, 255, 0);
        let start = std::time::Instant::now();
        let mut fed = 0u32;
        while start.elapsed() < Duration::from_secs(6) {
            let frame = if start.elapsed() < Duration::from_secs(4) { &red } else { &green };
            if enc.encode_frame(frame).is_ok() {
                fed += 1;
            }
            std::thread::sleep(Duration::from_millis(66));
        }
        drop(enc);
        println!("fed {fed} frames (watch the LCD: red 4s -> green 2s)");
    }
}

#[cfg(test)]
mod budget_tests {
    use super::*;

    #[test]
    fn the_stream_is_encoded_the_way_the_panel_expects() {
        let args = ffmpeg_args(SIZE, SIZE, 15, SAFE_BITRATE);
        let joined = args.join(" ");

        // Baseline: the profile the panel's own vendor stream uses.
        assert!(joined.contains("libx264"));
        assert!(joined.contains("-profile:v baseline"));
        // Keyframes at the vendor's cadence, P frames in between.
        assert!(joined.contains("-g 10"));
        assert!(joined.contains("repeat-headers=1"));
        // One slice a frame. Sliced frames reach the panel as a short keyframe
        // plus headerless fragments, which is what drew garbage below the image.
        assert!(joined.contains("sliced-threads=0"));
        // One frame thread: more of them delay every frame by threads-1.
        assert!(joined.contains("threads=1"));
    }

    #[test]
    fn the_bitrate_never_exceeds_what_the_cable_carries() {
        // Measured on COM3: 1.31 MB/s sustained over USB CDC ACM.
        assert_eq!(LINK_BITS_PER_SECOND, 10_400_000);
        // Just above the 5,000 kbit/s the panel was seen to hold, and well
        // below the 6,000 that broke it.
        assert_eq!(SAFE_BITRATE, 5_500_000);
        assert!(DEFAULT_BITRATE < SAFE_BITRATE);
        // Measured: twelve all-intra frames a second come to about 430 kbit/s.
        assert!(SAFE_BITRATE * 10 / 8 < LINK_BITS_PER_SECOND);
        assert!(SAFE_BITRATE < LINK_BITS_PER_SECOND);
    }
}
