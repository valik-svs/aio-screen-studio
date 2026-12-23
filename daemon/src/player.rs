//! Plays a saved theme on the panel from inside the daemon: a thread that
//! draws the theme at the stream's frame rate and hands each frame to the
//! encoder. While it runs, the app needs no window at all.

use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use crate::ipc::DaemonState;
use crate::render::{theme, AudioInput, History, Inputs, Renderer};

/// How long the first frames of a theme's videos may take. The app gives up on
/// an answer after three seconds, and would then draw over the daemon.
const VIDEO_WAIT: Duration = Duration::from_millis(2000);

/// How often a player without a panel checks whether it is back.
const IDLE: Duration = Duration::from_millis(250);

pub struct Player {
    stop: Arc<AtomicBool>,
    thread: Option<JoinHandle<()>>,
    pub theme_id: String,
}

impl Player {
    /// Loads the theme now, so a broken one is reported to the caller instead
    /// of failing quietly in the thread.
    pub fn start(state: Arc<DaemonState>, dir: PathBuf, rotation: u16, language: crate::render::Language, fps: u32) -> Result<Player, String> {
        let mut renderer = Renderer::load(&dir, rotation)?;
        renderer.set_language(language);
        if let Some(reason) = theme::unsupported_reason(renderer.theme()) {
            return Err(format!("unsupported: {reason}"));
        }
        renderer.prepare_videos(Instant::now() + VIDEO_WAIT).map_err(|e| format!("unsupported: {e}"))?;
        let theme_id = renderer.theme().id.clone();
        let stop = Arc::new(AtomicBool::new(false));
        let flag = stop.clone();
        let thread = thread::Builder::new()
            .name("aio-player".into())
            .spawn(move || run(state, renderer, fps.clamp(1, 60), flag))
            .map_err(|e| e.to_string())?;
        Ok(Player { stop, thread: Some(thread), theme_id })
    }

    pub fn stop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
        if let Some(t) = self.thread.take() {
            let _ = t.join();
        }
    }
}

impl Drop for Player {
    fn drop(&mut self) {
        self.stop();
    }
}

fn run(state: Arc<DaemonState>, mut renderer: Renderer, fps: u32, stop: Arc<AtomicBool>) {
    let period = Duration::from_secs_f64(1.0 / fps as f64);
    let start = Instant::now();
    let mut next = start;
    let mut history = History::new();
    let uses_audio = renderer.uses_audio();
    let uses_telemetry = renderer.uses_telemetry();
    if uses_telemetry {
        state.ensure_telemetry();
    }
    let mut previous: Vec<u8> = Vec::new();
    let mut slow_frames = 0u32;
    let mut last_sent: Option<Instant> = None;

    while !stop.load(Ordering::Relaxed) {
        if !state.stream_ready() {
            // No panel to draw for. The picture is sent whole when it is back.
            last_sent = None;
            thread::sleep(IDLE);
            next = Instant::now();
            continue;
        }
        // Asked for only when shown: asking is what keeps the sensors polled.
        let telemetry = if uses_telemetry { state.telemetry_snapshot() } else { None };
        history.record(telemetry.as_ref());
        let audio = if uses_audio {
            let level = state.audio.ensure_started();
            AudioInput { level: if level.active { level.level } else { 0.0 }, bands: level.bands, active: level.active }
        } else {
            AudioInput { level: 1.0, bands: Vec::new(), active: false }
        };
        let inputs = Inputs { telemetry: telemetry.as_ref(), history: &history, audio };

        let began = Instant::now();
        let ms = start.elapsed().as_secs_f64() * 1000.0;
        let frame = renderer.render(ms, &inputs);
        let took = began.elapsed();
        if took > period {
            slow_frames += 1;
            if slow_frames == 1 || slow_frames % 300 == 0 {
                eprintln!("[player] frame took {:.1} ms ({slow_frames} slow so far)", took.as_secs_f64() * 1000.0);
            }
        }

        // An unchanged picture is not sent: the encoder repeats the last frame
        // on its own. Once a second it goes anyway, so a stream restarted under
        // a still theme gets a picture.
        let stale = last_sent.is_none_or(|t| t.elapsed() >= Duration::from_secs(1));
        if stale || frame != previous.as_slice() {
            last_sent = Some(Instant::now());
            previous.clear();
            previous.extend_from_slice(frame);
            state.send_frame(previous.clone());
        }

        next += period;
        let now = Instant::now();
        if next > now {
            thread::sleep(next - now);
        } else {
            next = now;
        }
    }
}
