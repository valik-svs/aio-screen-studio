//! Telemetry aggregation: pluggable sensor sources, mapped per-metric by a
//! config the frontend controls. Real sources where the OS exposes them
//! (sysinfo for CPU usage/freq, `nvidia-smi` for the NVIDIA GPU, Win32 for the
//! foreground app, PawnIO for the AMD CPU temperature); manual values as an
//! explicit fallback.

use std::collections::HashMap;
use std::process::Command;
use std::sync::{Arc, Condvar, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use crate::cpu_temp::CpuTemp;
use sysinfo::System;

#[derive(Serialize, Clone, Default)]
pub struct TelemetrySnapshot {
    pub cpu_usage: f32,
    pub cpu_freq: f32,
    pub cpu_temp: f32,
    pub gpu_usage: f32,
    pub gpu_freq: f32,
    pub gpu_temp: f32,
    pub gpu_power: f32,
    pub active_app: String,
    pub app_category: String,
}

/// Metric -> source name ("sysinfo" | "nvidia-smi" | "pawnio" | "manual"), plus
/// manual values.
#[derive(Deserialize, Serialize, Clone, Default)]
pub struct TelemetryConfig {
    #[serde(default)]
    pub sources: HashMap<String, String>,
    #[serde(default)]
    pub manual: HashMap<String, f32>,
}

impl TelemetryConfig {
    pub fn sensible_defaults() -> Self {
        let mut sources = HashMap::new();
        for m in ["cpu_usage", "cpu_freq"] {
            sources.insert(m.to_string(), "sysinfo".to_string());
        }
        for m in ["gpu_usage", "gpu_freq", "gpu_temp", "gpu_power"] {
            sources.insert(m.to_string(), "nvidia-smi".to_string());
        }
        sources.insert("cpu_temp".to_string(), "pawnio".to_string());
        Self {
            sources,
            manual: HashMap::new(),
        }
    }
}

/// Sensors are polled only while somebody reads them, and this long after.
const IDLE_AFTER: Duration = Duration::from_secs(10);

/// When the readings were last asked for.
struct Demand {
    last: Mutex<Instant>,
    asked: Condvar,
    idle_after: Duration,
}

impl Demand {
    fn note(&self) {
        *self.last.lock().unwrap() = Instant::now();
        self.asked.notify_all();
    }

    /// Returns at once while the readings are in use, otherwise when they are
    /// asked for again.
    fn wait(&self) {
        let last = self.last.lock().unwrap();
        drop(self.asked.wait_while(last, |last| last.elapsed() > self.idle_after).unwrap());
    }
}

pub struct Telemetry {
    snapshot: Arc<Mutex<TelemetrySnapshot>>,
    config: Arc<Mutex<TelemetryConfig>>,
    demand: Arc<Demand>,
    _handle: Option<JoinHandle<()>>,
}

impl Telemetry {
    pub fn start() -> Telemetry {
        Self::start_idling_after(IDLE_AFTER)
    }

    fn start_idling_after(idle_after: Duration) -> Telemetry {
        let demand = Arc::new(Demand { last: Mutex::new(Instant::now()), asked: Condvar::new(), idle_after });
        let snapshot = Arc::new(Mutex::new(TelemetrySnapshot::default()));
        let config = Arc::new(Mutex::new(TelemetryConfig::sensible_defaults()));
        let snap = snapshot.clone();
        let cfg = config.clone();
        let wanted = demand.clone();
        let handle = thread::Builder::new()
            .name("aio-telemetry".into())
            .spawn(move || poll_loop(snap, cfg, wanted))
            .ok();
        Telemetry {
            snapshot,
            config,
            demand,
            _handle: handle,
        }
    }

    /// The latest readings. After a pause the first ones are from before it.
    pub fn snapshot(&self) -> TelemetrySnapshot {
        self.demand.note();
        self.snapshot.lock().unwrap().clone()
    }

    pub fn set_config(&self, cfg: TelemetryConfig) {
        *self.config.lock().unwrap() = cfg;
    }
}

fn poll_loop(snapshot: Arc<Mutex<TelemetrySnapshot>>, config: Arc<Mutex<TelemetryConfig>>, demand: Arc<Demand>) {
    let mut sys = System::new();
    let mut nvidia_cache: HashMap<String, f32> = HashMap::new();
    let mut last_nvidia = Instant::now().checked_sub(Duration::from_secs(10)).unwrap_or_else(Instant::now);
    let mut cpu_temp = CpuTemp::new();

    loop {
        demand.wait();
        let cfg = config.lock().unwrap().clone();
        let uses = |name: &str| cfg.sources.values().any(|source| source == name);

        // CPU usage: two refreshes with a gap for an accurate delta. Frequency is
        // populated separately (usage-only refresh leaves `frequency()` at 0).
        sys.refresh_cpu_usage();
        thread::sleep(Duration::from_millis(300));
        sys.refresh_cpu_usage();
        let cpu_usage = sys.global_cpu_usage();
        // Frequency refreshed AFTER the usage read — refreshing it first resets the
        // usage delta and `global_cpu_usage()` returns a bogus 100%.
        sys.refresh_cpu_frequency();
        let cpu_freq = sys
            .cpus()
            .first()
            .map(|c| c.frequency() as f32)
            .unwrap_or(0.0);

        // NVIDIA GPU: subprocess spawn + GPU query is a real system hitch (~300ms),
        // so poll every 5s and cache — not every 2s.
        if uses("nvidia-smi") && last_nvidia.elapsed() >= Duration::from_secs(5) {
            nvidia_cache = poll_nvidia_smi();
            last_nvidia = Instant::now();
        }

        let (active_app, app_category) = foreground_app();

        let pawnio_vals: HashMap<String, f32> =
            if uses("pawnio") {
                cpu_temp
                    .read()
                    .map(|t| ("cpu_temp".to_string(), t))
                    .into_iter()
                    .collect()
            } else {
                HashMap::new()
            };
        let sysinfo_vals: HashMap<String, f32> = [
            ("cpu_usage".to_string(), cpu_usage),
            ("cpu_freq".to_string(), cpu_freq),
        ]
        .into_iter()
        .collect();

        let mut s = TelemetrySnapshot {
            active_app,
            app_category,
            ..TelemetrySnapshot::default()
        };
        let resolve = |m: &str| -> f32 {
            match cfg.sources.get(m).map(|x| x.as_str()) {
                Some("sysinfo") => *sysinfo_vals.get(m).unwrap_or(&0.0),
                Some("nvidia-smi") => *nvidia_cache.get(m).unwrap_or(&0.0),
                Some("pawnio") => *pawnio_vals.get(m).unwrap_or(&0.0),
                _ => *cfg.manual.get(m).unwrap_or(&0.0),
            }
        };
        s.cpu_usage = resolve("cpu_usage");
        s.cpu_freq = resolve("cpu_freq");
        s.cpu_temp = resolve("cpu_temp");
        s.gpu_usage = resolve("gpu_usage");
        s.gpu_freq = resolve("gpu_freq");
        s.gpu_temp = resolve("gpu_temp");
        s.gpu_power = resolve("gpu_power");

        *snapshot.lock().unwrap() = s;
        thread::sleep(Duration::from_millis(500));
    }
}

/// Poll the NVIDIA GPU via `nvidia-smi`. Returns {} on any failure (no NVIDIA
/// GPU, driver tool missing, etc.) so the caller falls back gracefully.
fn poll_nvidia_smi() -> HashMap<String, f32> {
    let out = match Command::new("nvidia-smi")
        .args([
            "--query-gpu=temperature.gpu,utilization.gpu,clocks.gr,power.draw",
            "--format=csv,noheader,nounits",
        ])
        .output()
    {
        Ok(o) if o.status.success() => o.stdout,
        _ => return HashMap::new(),
    };
    let line = String::from_utf8_lossy(&out);
    let fields: Vec<&str> = line.trim().split(',').map(|s| s.trim()).collect();
    if fields.len() < 4 {
        return HashMap::new();
    }
    let mut m = HashMap::new();
    if let Ok(v) = fields[0].parse::<f32>() {
        m.insert("gpu_temp".to_string(), v);
    }
    if let Ok(v) = fields[1].parse::<f32>() {
        m.insert("gpu_usage".to_string(), v);
    }
    if let Ok(v) = fields[2].parse::<f32>() {
        m.insert("gpu_freq".to_string(), v);
    }
    if let Ok(v) = fields[3].parse::<f32>() {
        m.insert("gpu_power".to_string(), v);
    }
    m
}

#[cfg(target_os = "windows")]
fn foreground_app() -> (String, String) {
    use windows::Win32::UI::WindowsAndMessaging::{
        GetForegroundWindow, GetWindowTextLengthW, GetWindowTextW,
    };

    unsafe {
        let hwnd = GetForegroundWindow();
        if hwnd.0.is_null() {
            return (String::new(), "idle".to_string());
        }
        let len = GetWindowTextLengthW(hwnd);
        if len <= 0 {
            return (String::new(), "idle".to_string());
        }
        let mut buf = vec![0u16; (len + 1) as usize];
        let n = GetWindowTextW(hwnd, &mut buf);
        let title = String::from_utf16_lossy(&buf[..n as usize]);
        (title.clone(), categorize(&title))
    }
}

#[cfg(not(target_os = "windows"))]
fn foreground_app() -> (String, String) {
    (String::new(), "idle".to_string())
}

fn categorize(title: &str) -> String {
    let t = title.to_lowercase();
    const GAME: &[&str] = &[
        "steam", "cyberpunk", "fortnite", "elden ring", "minecraft", "league of legends",
        "valorant", "counter-strike", "cs2", "rocket league", "overwatch", "witcher",
        "gta", "call of duty", "apex legends", "dota", "world of warcraft", "escape from tarkov",
    ];
    const CODING: &[&str] = &[
        "visual studio", "code", "intellij", "pycharm", "sublime", "notepad", "vim", "emacs",
        "terminal", "powershell", "command prompt", "github", "sourcetree", "git", "clion",
        "webstorm", "android studio", "xcode",
    ];
    const MUSIC: &[&str] = &[
        "spotify", "itunes", "apple music", "foobar", "vlc", "youtube music", "soundcloud",
        "tidal", "musicbee", "audirvana", "roon",
    ];
    for k in GAME {
        if t.contains(k) {
            return "game".to_string();
        }
    }
    for k in CODING {
        if t.contains(k) {
            return "coding".to_string();
        }
    }
    for k in MUSIC {
        if t.contains(k) {
            return "music".to_string();
        }
    }
    "idle".to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Once anything had asked for the sensors they were polled for the life of
    /// the daemon, `nvidia-smi` every five seconds included.
    #[test]
    fn polling_stops_when_nobody_reads() {
        let telemetry = Telemetry::start_idling_after(Duration::from_millis(500));
        telemetry.set_config(TelemetryConfig::default());
        // One round takes 0.8 s, so by now the last one has ended.
        thread::sleep(Duration::from_millis(2000));
        let mark = || telemetry.snapshot.lock().unwrap().active_app = "untouched".into();
        let polled = || telemetry.snapshot.lock().unwrap().active_app != "untouched";
        mark();
        thread::sleep(Duration::from_millis(1500));
        assert!(!polled(), "still polling with nobody reading");

        telemetry.snapshot();
        let began = Instant::now();
        while !polled() {
            assert!(began.elapsed() < Duration::from_secs(5), "reading did not start it again");
            thread::sleep(Duration::from_millis(20));
        }
    }
}
