//! In-process H.264 encoder (OpenH264, built from source into the daemon).
//!
//! RGBA frames go in; each frame comes out as Annex-B NAL units, which are
//! grouped into the packets the panel expects (an SPS+PPS+IDR keyframe in one
//! packet, a P frame on its own) and written straight to the device.
//!
//! This replaced a long-lived ffmpeg/libx264 subprocess: no 100 MB download
//! shipped with the app, no second process, no pipes, and a frame is on the
//! wire as soon as it is encoded instead of when ffmpeg flushes its output.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use openh264::encoder::{
    BitRate, Complexity, Encoder, EncoderConfig, FrameRate, IntraFramePeriod, Level, Profile, RateControlMode,
    UsageType,
};
use openh264::formats::{RgbaSliceU8, YUVBuffer};
use openh264::OpenH264API;

use crate::device::{Device, SIZE};
use crate::protocol;

pub struct H264Encoder {
    encoder: Encoder,
    yuv: YUVBuffer,
    device: Arc<Mutex<Option<Device>>>,
    last_keyframe: Arc<Mutex<Vec<u8>>>,
    stop: Arc<AtomicBool>,
    /// Annex-B bytes not yet cut into packets, and SPS/PPS waiting for their IDR.
    buf: Vec<u8>,
    pending: Vec<u8>,
}

impl H264Encoder {
    pub fn new(
        device: Arc<Mutex<Option<Device>>>,
        last_keyframe: Arc<Mutex<Vec<u8>>>,
        fps: u32,
        bitrate: u32,
        stop: Arc<AtomicBool>,
    ) -> Result<Self, String> {
        let capped = bitrate.clamp(50_000, SAFE_BITRATE);
        if capped != bitrate {
            eprintln!(
                "[aio-stream] bitrate {bitrate} exceeds the {SAFE_BITRATE} bit/s the panel holds; using {capped}"
            );
        }
        let encoder = Encoder::with_api_config(OpenH264API::from_source(), encoder_config(fps.max(1), capped))
            .map_err(|e| format!("OpenH264 init failed: {e}"))?;
        Ok(Self {
            encoder,
            yuv: YUVBuffer::new(SIZE as usize, SIZE as usize),
            device,
            last_keyframe,
            stop,
            buf: Vec::with_capacity(64 * 1024),
            pending: Vec::new(),
        })
    }

    /// Encode one RGBA8 frame and send it to the panel. Err when the encoder
    /// failed (the caller makes a new one) or the device is gone (the stream
    /// is also stopped).
    pub fn encode_frame(&mut self, rgba: &[u8]) -> Result<(), String> {
        let side = SIZE as usize;
        if rgba.len() != side * side * 4 {
            return Err(format!("expected a {side} x {side} RGBA frame, got {} bytes", rgba.len()));
        }
        // `read_rgb` takes a pixel at a time and is 18 times slower.
        self.yuv.read_rgba8(RgbaSliceU8::new(rgba, (side, side)));
        let stream = self.encoder.encode(&self.yuv).map_err(|e| format!("OpenH264 encode failed: {e}"))?;
        stream.write_vec(&mut self.buf);
        // Every access unit is complete when encode returns; a sentinel start
        // code lets the splitter see the end of the last NAL.
        self.buf.extend_from_slice(&[0, 0, 0, 1]);
        let ok = process(&mut self.buf, &mut self.pending, &self.device, &self.last_keyframe);
        self.buf.clear();
        if !self.pending.is_empty() {
            // A keyframe whose IDR never came: nothing the panel could decode.
            self.pending.clear();
        }
        if !ok {
            self.stop.store(true, Ordering::Relaxed);
            return Err("device write failed".into());
        }
        Ok(())
    }

    /// The next frame is encoded as SPS+PPS+IDR.
    pub fn force_keyframe(&mut self) {
        self.encoder.force_intra_frame();
    }
}

/// Mirrors what libx264 was told before, and what the vendor stream uses.
fn encoder_config(fps: u32, bitrate: u32) -> EncoderConfig {
    EncoderConfig::new()
        // Baseline at level 2.1, like the panel's own vendor stream (SPS 67 42 c0 15).
        // A High-profile stream uses tools this decoder does not implement.
        .profile(Profile::Baseline)
        .level(Level::Level_2_1)
        .usage_type(UsageType::CameraVideoRealTime)
        .rate_control_mode(RateControlMode::Bitrate)
        .bitrate(BitRate::from_bps(bitrate))
        .max_frame_rate(FrameRate::from_hz(fps as f32))
        // Allowed to skip a frame to stay under the rate. Without skipping,
        // OpenH264 cannot hold the bitrate at all, and above about 5,500 kbit/s
        // the panel falls behind and breaks up. A skipped frame only holds the
        // previous picture for 33 ms.
        .skip_frames(true)
        // A keyframe every KEYFRAME_INTERVAL frames, P frames in between.
        .intra_frame_period(IntraFramePeriod::from_num_frames(KEYFRAME_INTERVAL))
        // One thread and (by the crate's default) one slice a frame. A sliced
        // keyframe reaches the panel as a short keyframe plus headerless
        // fragments, which drew garbage below the top of the picture.
        .num_threads(1)
        .complexity(Complexity::Low)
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

/// level_idc written into every SPS: 21, that is level 2.1.
///
/// OpenH264 raises the level to 3.0 on its own, because 5,000 kbit/s is over
/// what level 2.1 nominally allows. The vendor application sends the same
/// 5,011 kbit/s marked 2.1 and the panel decodes it, so the field is put back to
/// the value the panel is known to take. It is a fixed eight-bit field and 0x15
/// cannot form a start code, so rewriting it changes nothing else in the stream.
pub const PANEL_LEVEL_IDC: u8 = 21;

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
pub const STREAM_CONTRACT: &str = "openh264-baseline-gop10-30fps-5m-v14-background-open";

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

/// Sends every packet `split` cuts from `buf` to the device. Returns false
/// when a device write fails (device gone) so the caller stops.
fn process(
    buf: &mut Vec<u8>,
    pending: &mut Vec<u8>,
    device: &Arc<Mutex<Option<Device>>>,
    last_keyframe: &Arc<Mutex<Vec<u8>>>,
) -> bool {
    split(buf, pending, &mut |au| send(device, last_keyframe, au))
}

/// Pulls complete access units out of `buf` (leaving a partial NAL) and hands
/// each to `sink`: a keyframe (SPS+PPS+IDR) as one packet, a P frame alone.
/// Stops and returns false as soon as `sink` does.
fn split(buf: &mut Vec<u8>, pending: &mut Vec<u8>, sink: &mut dyn FnMut(&[u8]) -> bool) -> bool {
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
            return true; // partial NAL: wait for more bytes
        };
        let pe = ps + rel;
        let nal = &buf[ps..pe];
        match protocol::nal_type(nal) {
            7 => {
                // SPS: flush any previous unit, begin a keyframe.
                if !pending.is_empty() {
                    if !sink(pending) {
                        return false;
                    }
                    pending.clear();
                }
                let mut sps = nal.to_vec();
                if sps.len() > 3 {
                    sps[3] = PANEL_LEVEL_IDC;
                }
                push_nal(pending, &sps);
            }
            8 => push_nal(pending, nal),
            5 => {
                // IDR completes the keyframe. Without SPS+PPS ahead of it this is
                // an extra slice of a frame already sent, and the firmware cannot
                // decode it on its own: sending it is what wedged the panel. The
                // encoder makes one slice a frame, so this should stay
                // unreachable; drop it if it ever is not.
                if pending.is_empty() {
                    eprintln!("[aio-stream] dropping an IDR slice with no SPS/PPS: a multi-slice frame");
                    buf.drain(..pe);
                    continue;
                }
                push_nal(pending, nal);
                if !sink(pending) {
                    return false;
                }
                pending.clear();
            }
            1 => {
                // P frame: a complete unit on its own.
                if !pending.is_empty() {
                    if !sink(pending) {
                        return false;
                    }
                    pending.clear();
                }
                let mut p = Vec::new();
                push_nal(&mut p, nal);
                if !sink(&p) {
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
    use crate::device::find_port;
    use std::time::{Duration, Instant};

    fn solid(r: u8, g: u8, b: u8) -> Vec<u8> {
        let mut rgba = vec![0u8; (SIZE * SIZE * 4) as usize];
        for px in rgba.chunks_exact_mut(4) {
            px.copy_from_slice(&[r, g, b, 255]);
        }
        rgba
    }

    fn moving(frame: u32) -> Vec<u8> {
        let mut rgba = solid(10, 10, 30);
        for y in 0..SIZE {
            for x in 0..SIZE {
                if (x + frame * 4) % 64 < 32 && (y / 40) % 2 == 0 {
                    let o = ((y * SIZE + x) * 4) as usize;
                    rgba[o..o + 3].copy_from_slice(&[255, 180, 40]);
                }
            }
        }
        rgba
    }

    fn nal_types(au: &[u8]) -> Vec<u8> {
        let mut types = Vec::new();
        let mut i = 0;
        while let Some((start, clen)) = protocol::find_start(&au[i..]) {
            let ps = i + start + clen;
            types.push(protocol::nal_type(&au[ps..]));
            i = ps;
        }
        types
    }

    /// Encodes without a device and checks the packets are what the panel
    /// takes: the first a single SPS+PPS+IDR, then lone P frames, a keyframe
    /// again every KEYFRAME_INTERVAL frames, one slice each.
    #[test]
    fn packets_match_what_the_panel_decodes() {
        let device = Arc::new(Mutex::new(Some(Device::offline("test"))));
        let keyframe = Arc::new(Mutex::new(Vec::new()));
        let stop = Arc::new(AtomicBool::new(false));
        let mut enc = H264Encoder::new(device, keyframe.clone(), 30, DEFAULT_BITRATE, stop).unwrap();

        let mut packets: Vec<Vec<u8>> = Vec::new();
        for frame in 0..25 {
            enc.yuv.read_rgb(RgbaSliceU8::new(&moving(frame), (SIZE as usize, SIZE as usize)));
            let stream = enc.encoder.encode(&enc.yuv).unwrap();
            let mut bytes = stream.to_vec();
            bytes.extend_from_slice(&[0, 0, 0, 1]);
            let mut pending = Vec::new();
            let mut out = Vec::new();
            split(&mut bytes, &mut pending, &mut |au| {
                out.push(au.to_vec());
                true
            });
            assert!(pending.is_empty());
            assert_eq!(out.len(), 1, "frame {frame} became {} packets", out.len());
            packets.extend(out);
        }
        let types: Vec<Vec<u8>> = packets.iter().map(|p| nal_types(p)).collect();
        assert_eq!(types[0], vec![7, 8, 5], "first packet is SPS+PPS+IDR");
        let sps = &packets[0][4..8];
        assert_eq!(sps[0] & 0x1f, 7);
        assert_eq!(sps[1], 66, "Baseline profile");
        assert_eq!(sps[3], PANEL_LEVEL_IDC, "level 2.1, SPS {:02x?}", &packets[0][4..12]);
        for (n, t) in types.iter().enumerate() {
            if n as u32 % KEYFRAME_INTERVAL == 0 {
                assert_eq!(t, &vec![7, 8, 5], "keyframe expected at frame {n}");
            } else {
                assert_eq!(t, &vec![1], "lone P frame expected at frame {n}");
            }
        }
    }

    /// The worst case for the rate: every pixel new in every frame. Two
    /// seconds of noise must stay within what the panel holds.
    #[test]
    fn noise_stays_under_the_panel_ceiling() {
        let device = Arc::new(Mutex::new(Some(Device::offline("test"))));
        let mut enc = H264Encoder::new(device, Arc::default(), 30, DEFAULT_BITRATE, Arc::default()).unwrap();
        let mut seed: u32 = 1;
        let mut total = 0usize;
        for _ in 0..60 {
            let mut rgba = vec![255u8; (SIZE * SIZE * 4) as usize];
            for px in rgba.chunks_exact_mut(4) {
                seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
                px[..3].copy_from_slice(&seed.to_le_bytes()[1..4]);
            }
            enc.yuv.read_rgb(RgbaSliceU8::new(&rgba, (SIZE as usize, SIZE as usize)));
            total += enc.encoder.encode(&enc.yuv).unwrap().to_vec().len();
        }
        let bits_per_second = total * 8 / 2;
        println!("noise: {} kbit/s", bits_per_second / 1000);
        assert!(bits_per_second < SAFE_BITRATE as usize, "{bits_per_second} bit/s");
    }

    /// Encoding a frame must stay far inside the 33 ms a frame has.
    #[test]
    fn encoding_is_fast() {
        let device = Arc::new(Mutex::new(Some(Device::offline("test"))));
        let mut enc = H264Encoder::new(device, Arc::default(), 30, DEFAULT_BITRATE, Arc::default()).unwrap();
        let frames: Vec<Vec<u8>> = (0..60).map(moving).collect();
        let start = Instant::now();
        for f in &frames {
            enc.encode_frame(f).unwrap();
        }
        let per_frame = start.elapsed() / frames.len() as u32;
        println!("OpenH264: {per_frame:?} a frame");
        assert!(per_frame < Duration::from_millis(15), "{per_frame:?} a frame");
    }

    /// Full path to the real panel: a moving stripe pattern for 6 s.
    /// Run: `cargo test encoder_stream_smoke -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn encoder_stream_smoke() {
        let port = find_port().expect("no AIO device");
        let mut dev = Device::open(&port).expect("open failed");
        dev.init(255).expect("init failed");
        println!("firmware: {:?}", dev.firmware);
        let device = Arc::new(Mutex::new(Some(dev)));
        let mut enc = H264Encoder::new(device, Arc::default(), 30, DEFAULT_BITRATE, Arc::default()).unwrap();
        let start = Instant::now();
        let mut frame = 0;
        while start.elapsed() < Duration::from_secs(6) {
            enc.encode_frame(&moving(frame)).expect("encode/send");
            frame += 1;
            std::thread::sleep(Duration::from_millis(33));
        }
        println!("sent {frame} frames (watch the LCD: moving orange stripes)");
    }
}

#[cfg(test)]
mod budget_tests {
    use super::*;

    #[test]
    fn the_bitrate_never_exceeds_what_the_cable_carries() {
        // Measured on COM3: 1.31 MB/s sustained over USB CDC ACM.
        assert_eq!(LINK_BITS_PER_SECOND, 10_400_000);
        // Just above the 5,000 kbit/s the panel was seen to hold, and well
        // below the 6,000 that broke it.
        assert_eq!(SAFE_BITRATE, 5_500_000);
        assert!(DEFAULT_BITRATE < SAFE_BITRATE);
        assert!(SAFE_BITRATE < LINK_BITS_PER_SECOND);
    }
}
