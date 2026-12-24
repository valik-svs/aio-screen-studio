//! System audio level for audio-reactive layers.
//!
//! Captures the default render endpoint in WASAPI loopback mode — the sound the
//! machine is playing, without a virtual cable — and keeps a smoothed level plus
//! a coarse band split. Everything stays in this module: the rest of the app
//! only reads the latest values.
//!
//! The capture runs only while somebody reads it. It opens the output again
//! when it fails or when another one becomes the default, such as headphones
//! that were just plugged in.
//!
//! The app and the daemon are built from this same file.

use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use serde::Serialize;

pub const BAND_COUNT: usize = 8;

#[derive(Clone, Serialize)]
pub struct AudioLevel {
    /// Smoothed loudness in 0–1.
    pub level: f32,
    /// Coarse energy per band, quiet to loud, each 0–1.
    pub bands: Vec<f32>,
    /// False while no capture runs: the caller then leaves effects steady.
    pub active: bool,
}

impl Default for AudioLevel {
    fn default() -> Self {
        Self {
            level: 0.0,
            bands: vec![0.0; BAND_COUNT],
            active: false,
        }
    }
}

/// How long the capture goes on after the last reading was asked for.
const IDLE_AFTER: Duration = Duration::from_secs(10);

/// How long to wait before opening an output that could not be opened.
#[cfg(windows)]
const RETRY: Duration = Duration::from_secs(2);

#[derive(Default)]
struct Shared {
    latest: AudioLevel,
    read: Option<Instant>,
    running: bool,
}

#[derive(Default)]
pub struct AudioCapture {
    shared: Arc<Mutex<Shared>>,
}

impl AudioCapture {
    /// The current values. Starts the capture if it is not running.
    pub fn ensure_started(&self) -> AudioLevel {
        let mut shared = self.shared.lock().unwrap();
        shared.read = Some(Instant::now());
        if !shared.running {
            let own = self.shared.clone();
            shared.running = thread::Builder::new().name("aio-audio".into()).spawn(move || capture(&own)).is_ok();
        }
        shared.latest.clone()
    }
}

/// Whether anybody still reads the level. Once nobody does, the capture counts
/// as stopped, so the caller has to end its thread.
fn wanted(shared: &Mutex<Shared>, idle_after: Duration) -> bool {
    let mut shared = shared.lock().unwrap();
    if shared.read.is_some_and(|at| at.elapsed() <= idle_after) {
        return true;
    }
    shared.latest = AudioLevel::default();
    shared.running = false;
    false
}

/// Turns captured samples into the level and the bands.
struct Meter {
    window: Vec<f32>,
    rate: f32,
    level: f32,
    bands: Vec<f32>,
    /// Turns without a sample.
    quiet: u32,
}

/// Samples kept, and how many of the newest are measured.
const WINDOW: usize = 2048;
const MEASURED: usize = 256;

/// An output with nothing to play sends nothing at all. A gap this many turns
/// long, 100 ms, is silence and not a late packet.
const QUIET_TURNS: u32 = 5;

impl Meter {
    fn new(rate: f32) -> Self {
        Self { window: Vec::with_capacity(WINDOW), rate, level: 0.0, bands: vec![0.0; BAND_COUNT], quiet: 0 }
    }

    fn push(&mut self, samples: &[f32], channels: usize) {
        self.window.extend(samples.chunks(channels).map(|chunk| chunk.iter().sum::<f32>() / channels as f32));
        let excess = self.window.len().saturating_sub(WINDOW);
        self.window.drain(..excess);
        self.quiet = 0;
    }

    /// One turn of the capture loop, every 20 ms.
    fn turn(&mut self) {
        self.quiet += 1;
        if self.quiet > QUIET_TURNS {
            // Without this the last sound before the silence was measured for ever.
            self.window.clear();
        }
        if self.window.len() >= MEASURED {
            let recent = &self.window[self.window.len() - MEASURED..];
            let rms = (recent.iter().map(|value| value * value).sum::<f32>() / recent.len() as f32).sqrt();
            // Music sits far below full scale, so lift it and clamp.
            let loud = (rms * 6.0).clamp(0.0, 1.0);
            // Fast attack, slow release: the effect follows beats but does not flicker.
            self.level = if loud > self.level { loud } else { self.level * 0.88 + loud * 0.12 };
            band_energies(recent, self.rate, &mut self.bands);
        } else {
            self.level *= 0.88;
            for band in &mut self.bands {
                *band *= 0.6;
            }
        }
        // All the way to nothing, so a picture that follows the sound can rest.
        for value in self.bands.iter_mut().chain([&mut self.level]) {
            if *value < 0.001 {
                *value = 0.0;
            }
        }
    }
}

#[cfg(not(windows))]
fn capture(_shared: &Mutex<Shared>) {}

#[cfg(windows)]
fn capture(shared: &Mutex<Shared>) {
    use windows::Win32::System::Com::{CoInitializeEx, CoUninitialize, COINIT_MULTITHREADED};

    // SAFETY: paired with the call below; `listen` keeps no COM object.
    let com = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
    let mut reported = String::new();
    while wanted(shared, IDLE_AFTER) {
        // SAFETY: COM is initialised on this thread.
        let Err(error) = (unsafe { listen(shared) }) else { continue };
        // Once a reason: with no output at all this comes round for ever.
        let error = error.to_string();
        if error != reported {
            eprintln!("Audio: cannot capture the output: {error}");
            reported = error;
        }
        shared.lock().unwrap().latest = AudioLevel::default();
        thread::sleep(RETRY);
    }
    if com.is_ok() {
        // SAFETY: see above.
        unsafe { CoUninitialize() };
    }
}

/// Captures the default output until nobody reads it or another one becomes
/// the default. Fails when the output cannot be opened or goes away.
#[cfg(windows)]
unsafe fn listen(shared: &Mutex<Shared>) -> windows::core::Result<()> {
    use windows::Win32::Media::Audio::{
        eConsole, eRender, IAudioCaptureClient, IAudioClient, IMMDevice, IMMDeviceEnumerator, MMDeviceEnumerator,
        AUDCLNT_BUFFERFLAGS_SILENT, AUDCLNT_SHAREMODE_SHARED, AUDCLNT_STREAMFLAGS_LOOPBACK,
    };
    use windows::Win32::System::Com::{CoCreateInstance, CoTaskMemFree, CLSCTX_ALL};

    let id_of = |device: &IMMDevice| -> windows::core::Result<Vec<u16>> {
        let id = device.GetId()?;
        let copy = id.as_wide().to_vec();
        CoTaskMemFree(Some(id.0 as *const _));
        Ok(copy)
    };

    let enumerator: IMMDeviceEnumerator = CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL)?;
    let device = enumerator.GetDefaultAudioEndpoint(eRender, eConsole)?;
    let id = id_of(&device)?;
    let client: IAudioClient = device.Activate(CLSCTX_ALL, None)?;

    let format = client.GetMixFormat()?;
    let channels = (*format).nChannels.max(1) as usize;
    let bits = (*format).wBitsPerSample;
    let rate = (*format).nSamplesPerSec as f32;
    // 200 ms of buffer, in 100-nanosecond units.
    let started = client.Initialize(AUDCLNT_SHAREMODE_SHARED, AUDCLNT_STREAMFLAGS_LOOPBACK, 2_000_000, 0, format, None);
    CoTaskMemFree(Some(format as *const _));
    started?;

    let capture: IAudioCaptureClient = client.GetService()?;
    client.Start()?;

    let mut meter = Meter::new(rate);
    let mut turns = 0u32;
    loop {
        thread::sleep(Duration::from_millis(20));

        while capture.GetNextPacketSize()? > 0 {
            let mut data: *mut u8 = std::ptr::null_mut();
            let mut frames = 0u32;
            let mut flags = 0u32;
            capture.GetBuffer(&mut data, &mut frames, &mut flags, None, None)?;
            // A silent packet counts as none, which is what silence looks like.
            let silent = flags & AUDCLNT_BUFFERFLAGS_SILENT.0 as u32 != 0;
            if !silent && !data.is_null() && bits == 32 {
                meter.push(std::slice::from_raw_parts(data as *const f32, frames as usize * channels), channels);
            }
            capture.ReleaseBuffer(frames)?;
        }

        meter.turn();
        {
            let mut shared = shared.lock().unwrap();
            shared.latest = AudioLevel { level: meter.level, bands: meter.bands.clone(), active: true };
            if shared.read.is_none_or(|at| at.elapsed() > IDLE_AFTER) {
                break;
            }
        }

        turns += 1;
        if turns % 100 == 0 && id_of(&enumerator.GetDefaultAudioEndpoint(eRender, eConsole)?)? != id {
            break;
        }
    }
    let _ = client.Stop();
    Ok(())
}

/// Goertzel energy at eight frequencies spread over the audible range. A full
/// FFT would buy nothing here: the widget only shows eight bars.
fn band_energies(samples: &[f32], sample_rate: f32, bands: &mut [f32]) {
    const CENTRES: [f32; BAND_COUNT] = [60.0, 150.0, 350.0, 700.0, 1400.0, 2800.0, 5600.0, 11000.0];

    for (index, centre) in CENTRES.iter().enumerate() {
        let omega = 2.0 * std::f32::consts::PI * centre / sample_rate;
        let coefficient = 2.0 * omega.cos();
        let mut s_prev = 0.0f32;
        let mut s_prev2 = 0.0f32;
        for sample in samples {
            let s = sample + coefficient * s_prev - s_prev2;
            s_prev2 = s_prev;
            s_prev = s;
        }
        let power = s_prev2 * s_prev2 + s_prev * s_prev - coefficient * s_prev * s_prev2;
        let magnitude = (power.max(0.0).sqrt() / samples.len() as f32 * 12.0).clamp(0.0, 1.0);
        bands[index] = bands[index] * 0.6 + magnitude * 0.4;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Nothing comes from an output that has stopped playing. The level used to
    /// stay at the last sound, and the effect with it.
    #[test]
    fn the_level_falls_to_nothing_in_silence() {
        let mut meter = Meter::new(48_000.0);
        let tone: Vec<f32> = (0..960).map(|n| (n as f32 * 0.05).sin() * 0.5).collect();
        for _ in 0..10 {
            meter.push(&tone, 2);
            meter.turn();
        }
        assert!(meter.level > 0.9 && meter.bands.iter().any(|band| *band > 0.1), "{} {:?}", meter.level, meter.bands);
        for _ in 0..100 {
            meter.turn();
        }
        assert_eq!((meter.level, meter.bands), (0.0, vec![0.0; BAND_COUNT]));
    }

    #[test]
    fn the_capture_ends_when_nobody_reads() {
        let shared = Mutex::new(Shared { read: Some(Instant::now()), running: true, ..Default::default() });
        shared.lock().unwrap().latest.active = true;
        assert!(wanted(&shared, Duration::from_millis(50)));
        thread::sleep(Duration::from_millis(80));
        assert!(!wanted(&shared, Duration::from_millis(50)));
        let shared = shared.lock().unwrap();
        assert!(!shared.running && !shared.latest.active, "it has to start again when read");
    }

    /// Hardware check: opens the real default output endpoint in loopback mode.
    /// Ignored by default because it needs an audio device; run with
    /// `cargo test -- --ignored loopback`.
    #[test]
    #[ignore]
    fn loopback_capture_starts_on_the_default_endpoint() {
        let capture = AudioCapture::default();
        capture.ensure_started();
        thread::sleep(Duration::from_millis(1200));
        let level = capture.ensure_started();
        assert!(level.active, "capture thread did not report any data");
        assert_eq!(level.bands.len(), BAND_COUNT);
        assert!((0.0..=1.0).contains(&level.level));
    }
}
