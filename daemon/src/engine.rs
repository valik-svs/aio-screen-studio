//! Streaming engine: owns the H.264 encoder and pumps RGBA frames into it.
//!
//! Frames arrive from the IPC layer; this thread encodes them at
//! a fixed cadence. When no fresh frame arrives (window minimized, paused), the
//! last keyframe is re-sent so the panel doesn't blank.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver, SyncSender, TryRecvError};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use crate::device::Device;
use crate::encoder::H264Encoder;

pub enum StreamMsg {
    Frame(Vec<u8>),    // RGBA8, SIZE*SIZE*4 bytes
    ForceKeyframe,     // next frame is SPS/PPS/IDR
}

pub struct StreamHandle {
    tx: SyncSender<StreamMsg>,
    stop: Arc<AtomicBool>,
    handle: Option<JoinHandle<()>>,
    pub fps: u32,
    pub bitrate: u32,
}

impl StreamHandle {
    pub fn start(
        device: Arc<Mutex<Option<Device>>>,
        fps: u32,
        bitrate: u32,
    ) -> Result<StreamHandle, String> {
        let (tx, rx) = mpsc::sync_channel::<StreamMsg>(4);
        let stop = Arc::new(AtomicBool::new(false));
        let s = stop.clone();
        let handle = thread::Builder::new()
            .name("aio-stream".into())
            .spawn(move || run(rx, device, s, fps, bitrate))
            .map_err(|e| format!("spawn stream thread: {e}"))?;
        Ok(StreamHandle {
            tx,
            stop,
            handle: Some(handle),
            fps,
            bitrate,
        })
    }

    /// False once the panel was lost: the thread has ended or is about to, and
    /// only a new stream shows anything again.
    pub fn alive(&self) -> bool {
        !self.stop.load(Ordering::Relaxed) && self.handle.as_ref().is_some_and(|h| !h.is_finished())
    }

    pub fn send_frame(&self, rgba: Vec<u8>) {
        // Drop if the pipe is full — the freshest frame wins next tick.
        let _ = self.tx.try_send(StreamMsg::Frame(rgba));
    }

    pub fn force_keyframe(&self) {
        let _ = self.tx.try_send(StreamMsg::ForceKeyframe);
    }

    pub fn stop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
        if let Some(h) = self.handle.take() {
            let _ = h.join();
        }
    }
}

fn run(
    rx: Receiver<StreamMsg>,
    device: Arc<Mutex<Option<Device>>>,
    stop: Arc<AtomicBool>,
    fps: u32,
    bitrate: u32,
) {
    let period = Duration::from_secs_f64(1.0 / fps.max(1) as f64);
    // Paced against a fixed clock, not by sleeping a period after each turn.
    // Sleeping afterwards adds the time the turn took to every interval, so the
    // loop ran at 29.7 fps while the editor supplied 30, and the difference was
    // paid by dropping a frame every few seconds.
    let mut next = Instant::now();
    let last_keyframe: Arc<Mutex<Vec<u8>>> = Arc::new(Mutex::new(Vec::new()));
    let mut encoder: Option<H264Encoder> = None;
    // The most recent picture, re-encoded on an idle tick to hold the image.
    let mut last_frame: Option<Vec<u8>> = None;

    let make_encoder = |device: &Arc<Mutex<Option<Device>>>,
                        last_keyframe: &Arc<Mutex<Vec<u8>>>,
                        stop: &Arc<AtomicBool>|
     -> Option<H264Encoder> {
        match H264Encoder::new(device.clone(), last_keyframe.clone(), fps, bitrate, stop.clone()) {
            Ok(e) => Some(e),
            Err(e) => {
                eprintln!("[aio-stream] encoder init failed: {e}");
                None
            }
        }
    };

    loop {
        // Drain to the most recent message so stale frames don't pile up.
        let mut latest: Option<StreamMsg> = None;
        loop {
            match rx.try_recv() {
                Ok(m) => latest = Some(m),
                Err(TryRecvError::Empty) => break,
                Err(TryRecvError::Disconnected) => return,
            }
        }
        if stop.load(Ordering::Relaxed) {
            return;
        }

        match latest {
            Some(StreamMsg::Frame(rgba)) => {
                if encoder.is_none() {
                    encoder = make_encoder(&device, &last_keyframe, &stop);
                }
                if let Some(enc) = encoder.as_mut() {
                    if let Err(e) = enc.encode_frame(&rgba) {
                        eprintln!("[aio-stream] encode failed: {e}");
                        encoder = None; // a fresh encoder on the next frame
                    }
                }
                last_frame = Some(rgba);
            }
            Some(StreamMsg::ForceKeyframe) => {
                if let Some(enc) = encoder.as_mut() {
                    enc.force_keyframe();
                }
            }
            None => {
                // No fresh frame: encode the previous one again, so the panel
                // keeps receiving a stream and the picture holds.
                //
                // This deliberately does not re-send the stored keyframe. The
                // stream carries P frames now, and each one is coded against
                // whatever the decoder displayed last; pushing an older
                // keyframe in between would leave the panel predicting from a
                // picture the encoder never had. Re-encoding the same image
                // costs almost nothing — in the vendor's own traffic a frame
                // that changed nothing is 15 bytes.
                if let (Some(rgba), Some(enc)) = (last_frame.as_ref(), encoder.as_mut()) {
                    if let Err(e) = enc.encode_frame(rgba) {
                        eprintln!("[aio-stream] encode failed (hold): {e}");
                        encoder = None;
                    }
                }
            }
        }

        next += period;
        let now = Instant::now();
        if next > now {
            thread::sleep(next - now);
        } else {
            // Fell behind (a slow encode, a stalled write): resynchronise
            // instead of trying to catch up with a burst of frames.
            next = now;
        }
    }
}
