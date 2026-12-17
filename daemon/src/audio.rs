//! System audio level for audio-reactive layers.
//!
//! Captures the default render endpoint in WASAPI loopback mode — the sound the
//! machine is playing, without a virtual cable — and keeps a smoothed level plus
//! a coarse band split. Everything stays in this module: the rest of the app
//! only reads the latest values.

use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;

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

#[derive(Default)]
pub struct AudioCapture {
    latest: Arc<Mutex<AudioLevel>>,
    started: Mutex<bool>,
}

impl AudioCapture {
    pub fn snapshot(&self) -> AudioLevel {
        self.latest.lock().map(|value| value.clone()).unwrap_or_default()
    }

    /// Starts the capture thread once; later calls just return the current values.
    pub fn ensure_started(&self) -> AudioLevel {
        let mut started = match self.started.lock() {
            Ok(guard) => guard,
            Err(_) => return self.snapshot(),
        };
        if !*started {
            *started = true;
            let shared = self.latest.clone();
            let _ = thread::Builder::new()
                .name("aio-audio".into())
                .spawn(move || capture_loop(shared));
        }
        drop(started);
        self.snapshot()
    }
}

#[cfg(target_os = "windows")]
fn capture_loop(shared: Arc<Mutex<AudioLevel>>) {
    use windows::Win32::Media::Audio::{
        eConsole, eRender, IAudioCaptureClient, IAudioClient, IMMDeviceEnumerator, MMDeviceEnumerator,
        AUDCLNT_BUFFERFLAGS_SILENT, AUDCLNT_SHAREMODE_SHARED, AUDCLNT_STREAMFLAGS_LOOPBACK,
    };
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CLSCTX_ALL, COINIT_MULTITHREADED,
    };

    unsafe {
        // The capture thread owns its own COM apartment.
        let _ = CoInitializeEx(None, COINIT_MULTITHREADED);

        let enumerator: IMMDeviceEnumerator = match CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL) {
            Ok(value) => value,
            Err(error) => {
                eprintln!("Audio: device enumerator unavailable: {error}");
                return;
            }
        };

        let device = match enumerator.GetDefaultAudioEndpoint(eRender, eConsole) {
            Ok(value) => value,
            Err(error) => {
                eprintln!("Audio: no default output device: {error}");
                return;
            }
        };

        let client: IAudioClient = match device.Activate(CLSCTX_ALL, None) {
            Ok(value) => value,
            Err(error) => {
                eprintln!("Audio: cannot open the audio client: {error}");
                return;
            }
        };

        let format = match client.GetMixFormat() {
            Ok(value) => value,
            Err(error) => {
                eprintln!("Audio: cannot read the mix format: {error}");
                return;
            }
        };

        let channels = (*format).nChannels.max(1) as usize;
        let bits = (*format).wBitsPerSample;
        // 200 ms of buffer, in 100-nanosecond units.
        let buffer_duration = 2_000_000i64;

        if let Err(error) = client.Initialize(
            AUDCLNT_SHAREMODE_SHARED,
            AUDCLNT_STREAMFLAGS_LOOPBACK,
            buffer_duration,
            0,
            format,
            None,
        ) {
            eprintln!("Audio: loopback capture refused: {error}");
            return;
        }

        let capture: IAudioCaptureClient = match client.GetService() {
            Ok(value) => value,
            Err(error) => {
                eprintln!("Audio: no capture service: {error}");
                return;
            }
        };

        if let Err(error) = client.Start() {
            eprintln!("Audio: capture did not start: {error}");
            return;
        }

        let mut smoothed = 0.0f32;
        let mut bands = vec![0.0f32; BAND_COUNT];
        let mut window: Vec<f32> = Vec::with_capacity(2048);

        loop {
            thread::sleep(Duration::from_millis(20));

            loop {
                let packet = match capture.GetNextPacketSize() {
                    Ok(value) => value,
                    Err(_) => break,
                };
                if packet == 0 {
                    break;
                }

                let mut data: *mut u8 = std::ptr::null_mut();
                let mut frames = 0u32;
                let mut flags = 0u32;
                if capture
                    .GetBuffer(&mut data, &mut frames, &mut flags, None, None)
                    .is_err()
                {
                    break;
                }

                if flags & AUDCLNT_BUFFERFLAGS_SILENT.0 as u32 == 0 && !data.is_null() && bits == 32 {
                    let samples = frames as usize * channels;
                    let slice = std::slice::from_raw_parts(data as *const f32, samples);
                    for chunk in slice.chunks(channels) {
                        let mono = chunk.iter().copied().sum::<f32>() / channels as f32;
                        window.push(mono);
                    }
                    if window.len() > 2048 {
                        let excess = window.len() - 2048;
                        window.drain(0..excess);
                    }
                }

                let _ = capture.ReleaseBuffer(frames);
            }

            if window.len() >= 256 {
                let recent = &window[window.len() - 256..];
                let rms = (recent.iter().map(|value| value * value).sum::<f32>() / recent.len() as f32).sqrt();
                // Music sits far below full scale, so lift it and clamp.
                let loud = (rms * 6.0).clamp(0.0, 1.0);
                // Fast attack, slow release: the effect follows beats but does not flicker.
                smoothed = if loud > smoothed { loud } else { smoothed * 0.88 + loud * 0.12 };
                band_energies(recent, &mut bands);
            } else {
                smoothed *= 0.9;
            }

            if let Ok(mut latest) = shared.lock() {
                latest.level = smoothed;
                latest.bands = bands.clone();
                latest.active = true;
            }
        }
    }
}

#[cfg(not(target_os = "windows"))]
fn capture_loop(_shared: Arc<Mutex<AudioLevel>>) {}

/// Goertzel energy at eight frequencies spread over the audible range. A full
/// FFT would buy nothing here: the widget only shows eight bars.
fn band_energies(samples: &[f32], bands: &mut [f32]) {
    const CENTRES: [f32; BAND_COUNT] = [60.0, 150.0, 350.0, 700.0, 1400.0, 2800.0, 5600.0, 11000.0];
    let sample_rate = 48_000.0f32;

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

    /// Hardware check: opens the real default output endpoint in loopback mode.
    /// Ignored by default because it needs an audio device; run with
    /// `cargo test --lib -- --ignored audio`.
    #[test]
    #[ignore]
    fn loopback_capture_starts_on_the_default_endpoint() {
        let capture = AudioCapture::default();
        capture.ensure_started();
        thread::sleep(Duration::from_millis(1200));
        let snapshot = capture.snapshot();
        assert!(snapshot.active, "capture thread did not report any data");
        assert_eq!(snapshot.bands.len(), BAND_COUNT);
        assert!((0.0..=1.0).contains(&snapshot.level));
    }
}
