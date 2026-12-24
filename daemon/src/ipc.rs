//! IPC server: a local TCP socket that clients (Tauri UI, future capture tools)
//! talk to. Binary length-prefixed framing; control commands get a JSON response,
//! frames are fire-and-forget for throughput.

use std::io::{Read, Write};
use std::net::TcpStream;
use std::sync::atomic::{AtomicBool, AtomicU8, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::json;

use crate::audio::AudioCapture;
use crate::device::{self, Device, SIZE};
use crate::player::Player;
use crate::render::{theme, video::{Recording, Target}};
use crate::engine::StreamHandle;
use crate::telemetry::{Telemetry, TelemetryConfig, TelemetrySnapshot};

pub const DEFAULT_PORT: u16 = 8848;

// Client -> daemon
const CMD_CONNECT: u8 = 0x01;
const CMD_DISCONNECT: u8 = 0x02;
const CMD_INFO: u8 = 0x03;
const CMD_SET_BRIGHTNESS: u8 = 0x04;
const CMD_START_STREAM: u8 = 0x05;
const CMD_STOP_STREAM: u8 = 0x06;
const CMD_FRAME: u8 = 0x07;
const CMD_FORCE_KEYFRAME: u8 = 0x08;
const CMD_SHUTDOWN: u8 = 0x09;
const CMD_GET_TELEMETRY: u8 = 0x0a;
const CMD_SET_TELEMETRY_CONFIG: u8 = 0x0b;
const CMD_VIDEO_BEGIN: u8 = 0x0e;
const CMD_VIDEO_FRAME: u8 = 0x0f;
const CMD_VIDEO_END: u8 = 0x10;
/// Draw a saved theme in the daemon: `{"dir": ..., "rotation": 0|90|180|270, "language": "ru"|"en"}`.
const CMD_PLAY_THEME: u8 = 0x0c;
/// Stop drawing; the panel holds the last picture until frames arrive again.
const CMD_STOP_THEME: u8 = 0x0d;

// Daemon -> client
const RESP: u8 = 0x81;

/// Pause between attempts to find a lost panel again.
const REVIVE_EVERY: Duration = Duration::from_secs(2);

pub struct DaemonState {
    device: Arc<Mutex<Option<Device>>>,
    stream: Mutex<Option<StreamHandle>>,
    /// Held while the panel is opened or a stream is started or stopped, so a
    /// reconnect never undoes a command that came in meanwhile. Taken before
    /// `stream` and `device`.
    link: Mutex<()>,
    reviving: AtomicBool,
    /// Frames a second and bitrate of the stream that ought to run, whether or
    /// not there is a panel for it now. Empty after a stop on request.
    wanted: Mutex<Option<(u32, u32)>>,
    /// The last INFO about the panel, for while a write holds the device.
    last_info: Mutex<Option<serde_json::Value>>,
    /// What the user chose; a panel that comes back starts with it.
    brightness: AtomicU8,
    telemetry: Mutex<Option<Telemetry>>,
    player: Mutex<Option<Player>>,
    /// The copy of a video the window is sending, and its number.
    recording: Mutex<Option<(u32, Recording)>>,
    pub audio: AudioCapture,
    pub shutdown: AtomicBool,
}

impl Default for DaemonState {
    fn default() -> Self {
        Self {
            device: Arc::new(Mutex::new(None)),
            stream: Mutex::new(None),
            link: Mutex::new(()),
            reviving: AtomicBool::new(false),
            wanted: Mutex::new(None),
            last_info: Mutex::new(None),
            brightness: AtomicU8::new(255),
            telemetry: Mutex::new(None),
            player: Mutex::new(None),
            recording: Mutex::new(None),
            audio: AudioCapture::default(),
            shutdown: AtomicBool::new(false),
        }
    }
}

impl DaemonState {
    pub fn ensure_telemetry(&self) {
        let mut t = self.telemetry.lock().unwrap();
        if t.is_none() {
            *t = Some(Telemetry::start());
        }
    }

    /// The latest sensor readings, if telemetry has been started.
    pub fn telemetry_snapshot(&self, gpu: bool) -> Option<TelemetrySnapshot> {
        self.telemetry.lock().unwrap().as_ref().map(|t| t.snapshot(gpu))
    }

    /// Whether a frame sent now would reach the panel. When it would not, this
    /// also starts looking for the panel in the background, unless the stream
    /// was stopped on request.
    pub fn stream_ready(self: &Arc<Self>) -> bool {
        if self.stream.lock().unwrap().as_ref().is_some_and(StreamHandle::alive) {
            return true;
        }
        let wanted = self.wanted.lock().unwrap().is_some();
        if wanted && !self.reviving.swap(true, Ordering::Relaxed) {
            let state = self.clone();
            let started = std::thread::Builder::new().name("aio-reconnect".into()).spawn(move || {
                match revive_stream(&state) {
                    Ok(()) => eprintln!("[ipc] the panel is open"),
                    Err(_) => std::thread::sleep(REVIVE_EVERY),
                }
                state.reviving.store(false, Ordering::Relaxed);
            });
            if started.is_err() {
                self.reviving.store(false, Ordering::Relaxed);
            }
        }
        false
    }

    pub fn send_frame(self: &Arc<Self>, rgba: Vec<u8>) {
        if !self.stream_ready() {
            return;
        }
        if let Some(handle) = self.stream.lock().unwrap().as_ref() {
            handle.send_frame(rgba);
        }
    }

    fn stop_player(&self) {
        // Taken out of the lock first: stopping joins the thread, which may be
        // waiting on the stream lock inside send_frame.
        let player = self.player.lock().unwrap().take();
        if let Some(mut p) = player {
            p.stop();
        }
    }
}

// ---------------------------------------------------------------------------
// framing
// ---------------------------------------------------------------------------

fn read_frame(r: &mut TcpStream) -> std::io::Result<Option<(u8, Vec<u8>)>> {
    let mut header = [0u8; 8];
    match r.read_exact(&mut header) {
        Ok(()) => {}
        Err(e) if e.kind() == std::io::ErrorKind::UnexpectedEof => return Ok(None),
        Err(e) => return Err(e),
    }
    if header[0] != 0x5A || header[1] != 0xA5 {
        return Err(std::io::Error::new(std::io::ErrorKind::InvalidData, "bad magic"));
    }
    let mtype = header[2];
    let len = u32::from_le_bytes([header[4], header[5], header[6], header[7]]) as usize;
    if len > 64 * 1024 * 1024 {
        return Err(std::io::Error::new(std::io::ErrorKind::InvalidData, "frame too large"));
    }
    let mut payload = vec![0u8; len];
    r.read_exact(&mut payload)?;
    Ok(Some((mtype, payload)))
}

fn write_frame(w: &mut TcpStream, mtype: u8, payload: &[u8]) -> std::io::Result<()> {
    let mut header = [0u8; 8];
    header[0] = 0x5A;
    header[1] = 0xA5;
    header[2] = mtype;
    header[4..8].copy_from_slice(&(payload.len() as u32).to_le_bytes());
    w.write_all(&header)?;
    w.write_all(payload)?;
    w.flush()
}

// ---------------------------------------------------------------------------
// connection handling
// ---------------------------------------------------------------------------

pub fn handle_conn(mut stream: TcpStream, state: Arc<DaemonState>) {
    loop {
        let (mtype, payload) = match read_frame(&mut stream) {
            Ok(Some(v)) => v,
            Ok(None) => return, // clean disconnect
            Err(e) => {
                eprintln!("[ipc] read error: {e}");
                return;
            }
        };
        let response = dispatch(&state, mtype, &payload);
        if let Some(body) = response {
            let bytes = serde_json::to_vec(&body).unwrap_or_default();
            if write_frame(&mut stream, RESP, &bytes).is_err() {
                return;
            }
        }
    }
}

fn dispatch(state: &Arc<DaemonState>, mtype: u8, payload: &[u8]) -> Option<serde_json::Value> {
    let r = match mtype {
        CMD_CONNECT => {
            let port = serde_json::from_slice::<serde_json::Value>(payload)
                .ok()
                .and_then(|v| v.get("port").and_then(|p| p.as_str()).map(String::from));
            connect(state, port)
        }
        CMD_DISCONNECT => {
            disconnect(state);
            Ok(json!(null))
        }
        CMD_INFO => Ok(json!(snapshot(state))),
        CMD_SET_BRIGHTNESS => {
            let v = payload.first().copied().unwrap_or(255);
            set_brightness(state, v).map(|b| json!(b))
        }
        CMD_START_STREAM => {
            let (fps, bitrate) = parse_start(payload);
            start_stream(state, fps, bitrate).map(|_| json!(null))
        }
        CMD_STOP_STREAM => {
            stop_stream(state);
            Ok(json!(null))
        }
        CMD_FRAME => {
            // fire-and-forget: no response for throughput
            state.send_frame(payload.to_vec());
            return None;
        }
        CMD_FORCE_KEYFRAME => {
            if let Some(handle) = state.stream.lock().unwrap().as_ref() {
                handle.force_keyframe();
            }
            Ok(json!(null))
        }
        CMD_PLAY_THEME => play_theme(state, payload).map(|id| json!({ "theme_id": id })),
        CMD_STOP_THEME => {
            state.stop_player();
            Ok(json!(null))
        }
        CMD_VIDEO_BEGIN => video_begin(state, payload),
        CMD_VIDEO_FRAME => video_frame(state, payload),
        CMD_VIDEO_END => video_end(state, payload),
        CMD_SHUTDOWN => {
            // Graceful: stop the encoder, release the device,
            // acknowledge, then signal the main loop to exit.
            disconnect(state);
            state.shutdown.store(true, Ordering::Relaxed);
            Ok(json!(null))
        }
        CMD_GET_TELEMETRY => {
            state.ensure_telemetry();
            let asked: serde_json::Value = serde_json::from_slice(payload).unwrap_or_default();
            let snap = state.telemetry_snapshot(asked["gpu"].as_bool().unwrap_or(true)).unwrap_or_default();
            Ok(serde_json::to_value(&snap).unwrap_or(json!(null)))
        }
        CMD_SET_TELEMETRY_CONFIG => {
            state.ensure_telemetry();
            match serde_json::from_slice::<TelemetryConfig>(payload) {
                Ok(cfg) => {
                    let guard = state.telemetry.lock().unwrap();
                    if let Some(t) = guard.as_ref() {
                        t.set_config(cfg);
                    }
                    Ok(json!(null))
                }
                Err(e) => Err(e.to_string()),
            }
        }
        _ => Err(format!("unknown command 0x{mtype:02x}")),
    };

    Some(match r {
        Ok(data) => json!({ "ok": true, "error": null, "data": data }),
        Err(e) => json!({ "ok": false, "error": e, "data": null }),
    })
}

/// The window has decoded a video of a theme that the daemon cannot read, and is
/// about to send it. Answers with what it has to send, or null when there is no
/// need. Beginning another one drops one that was not finished.
fn video_begin(state: &DaemonState, payload: &[u8]) -> Result<serde_json::Value, String> {
    let asked: serde_json::Value = serde_json::from_slice(payload).map_err(|e| e.to_string())?;
    let dir = std::path::Path::new(asked["dir"].as_str().ok_or("missing dir")?);
    let side = |name: &str| asked[name].as_u64().and_then(|n| u32::try_from(n).ok()).unwrap_or(0);
    let text = std::fs::read_to_string(dir.join(crate::render::THEME_FILE)).map_err(|e| format!("cannot read the theme: {e}"))?;
    let document: theme::ThemeDocument = serde_json::from_str(&text).map_err(|e| e.to_string())?;
    let layer = document.layers.iter().find(|l| Some(l.id.as_str()) == asked["layer"].as_str()).ok_or("no such layer")?;
    let asset = theme::video_asset(layer).ok_or("the layer plays no video")?;
    if asset.contains("..") || std::path::Path::new(&asset).is_absolute() {
        return Err("bad asset path".into());
    }
    let target = Target::of(layer).ok_or("the layer has no size")?;
    let cache = dir.parent().and_then(|themes| themes.parent()).ok_or("bad dir")?.join("video-cache");
    let deadline = std::time::Instant::now() + Duration::from_millis(1500);

    let mut held = state.recording.lock().unwrap();
    let id = held.as_ref().map_or(0, |(id, _)| id.wrapping_add(1));
    *held = None;
    let Some(recording) = Recording::begin(&dir.join(asset), &cache, &target, (side("width"), side("height")), deadline)? else {
        return Ok(json!(null));
    };
    let (width, height) = recording.size();
    *held = Some((id, recording));
    Ok(json!({ "id": id, "width": width, "height": height }))
}

/// `id: u32 LE`, `pts in ms: f64 LE`, then RGBA.
fn video_frame(state: &DaemonState, payload: &[u8]) -> Result<serde_json::Value, String> {
    let (Some(id), Some(pts)) = (payload.first_chunk::<4>(), payload.get(4..12)) else { return Err("short video frame".into()) };
    let pts = f64::from_le_bytes(pts.try_into().unwrap());
    let mut held = state.recording.lock().unwrap();
    match held.as_mut() {
        Some((current, recording)) if *current == u32::from_le_bytes(*id) => recording.add(pts, &payload[12..]).map(|_| json!(null)),
        _ => Err("another video is being prepared".into()),
    }
}

fn video_end(state: &DaemonState, payload: &[u8]) -> Result<serde_json::Value, String> {
    let asked: serde_json::Value = serde_json::from_slice(payload).map_err(|e| e.to_string())?;
    let mut held = state.recording.lock().unwrap();
    match held.take_if(|(id, _)| Some(*id as u64) == asked["id"].as_u64()) {
        Some((_, recording)) => recording.finish(asked["duration"].as_f64().unwrap_or(f64::NAN)).map(|_| json!(null)),
        None => Err("another video is being prepared".into()),
    }
}

fn parse_start(payload: &[u8]) -> (u32, u32) {
    let default = (crate::encoder::DEFAULT_FPS, crate::encoder::SAFE_BITRATE);
    let Ok(v) = serde_json::from_slice::<serde_json::Value>(payload) else {
        return default;
    };
    let fps = v.get("fps").and_then(|x| x.as_u64()).unwrap_or(crate::encoder::DEFAULT_FPS as u64) as u32;
    let bitrate = v.get("bitrate").and_then(|x| x.as_u64()).unwrap_or(crate::encoder::DEFAULT_BITRATE as u64) as u32;
    (fps, bitrate)
}

// ---------------------------------------------------------------------------
// device + stream commands
// ---------------------------------------------------------------------------

fn snapshot(state: &DaemonState) -> serde_json::Value {
    let playing = playing(state);
    // A write to the panel may hold the device for a second or two. The app
    // takes a daemon that does not answer for a dead one.
    let mut tries = 0;
    let guard = loop {
        match state.device.try_lock() {
            Ok(guard) => break guard,
            Err(_) if tries < 50 => {
                tries += 1;
                std::thread::sleep(Duration::from_millis(4));
            }
            Err(_) => match state.last_info.lock().unwrap().clone() {
                Some(mut info) => {
                    info["playing"] = json!(playing);
                    return info;
                }
                None => break state.device.lock().unwrap(),
            },
        }
    };
    let info = match guard.as_ref() {
        Some(d) => json!({
            "pid": std::process::id(),
            "daemon_version": env!("CARGO_PKG_VERSION"),
            "stream_contract": crate::encoder::STREAM_CONTRACT,
            "connected": true,
            "port": d.name(),
            "firmware": d.firmware,
            "width": d.resolution.map(|r| r.0).unwrap_or(SIZE),
            "height": d.resolution.map(|r| r.1).unwrap_or(SIZE),
            "brightness": d.brightness,
            "playing": playing,
        }),
        None => json!({
            "pid": std::process::id(),
            "daemon_version": env!("CARGO_PKG_VERSION"),
            "stream_contract": crate::encoder::STREAM_CONTRACT,
            "connected": false,
            "port": device::find_port(),
            "firmware": null,
            "width": SIZE,
            "height": SIZE,
            "brightness": 255,
            "playing": playing,
        }),
    };
    *state.last_info.lock().unwrap() = Some(info.clone());
    info
}

fn playing(state: &DaemonState) -> Option<String> {
    state.player.lock().unwrap().as_ref().map(|p| p.theme_id.clone())
}

/// Opens the panel unless it is open. The caller holds `state.link`.
fn open_device(state: &DaemonState, port: Option<String>) -> Result<(), String> {
    if state.device.lock().unwrap().is_some() {
        return Ok(());
    }
    let port = port
        .or_else(device::find_port)
        .ok_or("No AIO device found (USB VID 1F3A). Connect the cooler and retry.")?;
    let mut dev = Device::open(&port).map_err(|e| format!("open {port} failed: {e}"))?;
    dev.init(state.brightness.load(Ordering::Relaxed)).map_err(|e| format!("init failed: {e}"))?;
    *state.device.lock().unwrap() = Some(dev);
    Ok(())
}

fn connect(state: &DaemonState, port: Option<String>) -> Result<serde_json::Value, String> {
    // snapshot() locks the device itself, and std's Mutex is not reentrant:
    // answering while that lock was still held here deadlocked the whole
    // daemon, INFO included, the moment anything called connect twice.
    let _link = state.link.lock().unwrap();
    open_device(state, port)?;
    Ok(snapshot(state))
}

fn disconnect(state: &DaemonState) {
    state.stop_player();
    let _link = state.link.lock().unwrap();
    *state.wanted.lock().unwrap() = None;
    end_stream(state);
    *state.device.lock().unwrap() = None;
}

fn set_brightness(state: &DaemonState, v: u8) -> Result<u8, String> {
    state.brightness.store(v, Ordering::Relaxed);
    let _link = state.link.lock().unwrap();
    open_device(state, None)?;
    let mut guard = state.device.lock().unwrap();
    let dev = guard.as_mut().ok_or("no device")?;
    dev.set_brightness(v).map_err(|e| e.to_string())?;
    Ok(v)
}

fn start_stream(state: &DaemonState, fps: u32, bitrate: u32) -> Result<(), String> {
    let _link = state.link.lock().unwrap();
    begin_stream(state, fps, bitrate)
}

/// Starts the stream that ought to run, once the panel answers.
fn revive_stream(state: &DaemonState) -> Result<(), String> {
    let _link = state.link.lock().unwrap();
    if state.stream.lock().unwrap().as_ref().is_some_and(StreamHandle::alive) {
        return Ok(());
    }
    // Stopped by a command meanwhile.
    let Some((fps, bitrate)) = *state.wanted.lock().unwrap() else { return Ok(()) };
    begin_stream(state, fps, bitrate)
}

/// The caller holds `state.link`.
fn begin_stream(state: &DaemonState, fps: u32, bitrate: u32) -> Result<(), String> {
    open_device(state, None)?;
    end_stream(state);
    let handle = StreamHandle::start(state.device.clone(), fps.max(1).min(60), bitrate.max(50_000))?;
    *state.stream.lock().unwrap() = Some(handle);
    *state.wanted.lock().unwrap() = Some((fps, bitrate));
    Ok(())
}

fn play_theme(state: &Arc<DaemonState>, payload: &[u8]) -> Result<String, String> {
    let v: serde_json::Value = serde_json::from_slice(payload).map_err(|e| e.to_string())?;
    let dir = v.get("dir").and_then(|d| d.as_str()).ok_or("dir is required")?;
    let rotation = v.get("rotation").and_then(|r| r.as_u64()).unwrap_or(0) as u16;
    let language = crate::render::Language::from_code(v.get("language").and_then(|l| l.as_str()).unwrap_or("en"));
    let brightness = v.get("brightness").and_then(|b| b.as_u64()).map(|b| b.min(255) as u8);
    let dir = std::path::PathBuf::from(dir);
    if !dir.is_absolute() || !dir.join(crate::render::THEME_FILE).is_file() {
        return Err(format!("no theme at {}", dir.display()));
    }
    state.stop_player();
    if let Some(value) = brightness {
        state.brightness.store(value, Ordering::Relaxed);
        // A panel that is not open yet gets it on opening.
        if let Some(dev) = state.device.lock().unwrap().as_mut().filter(|dev| dev.brightness != value) {
            let _ = dev.set_brightness(value);
        }
    }
    // The answer does not wait for the panel: opening one takes a second or
    // more, and there may be none yet. The player looks for it by itself.
    state.wanted.lock().unwrap().get_or_insert((crate::encoder::DEFAULT_FPS, crate::encoder::DEFAULT_BITRATE));
    let player = Player::start(state.clone(), dir, rotation, language, crate::encoder::DEFAULT_FPS)?;
    let id = player.theme_id.clone();
    *state.player.lock().unwrap() = Some(player);
    Ok(id)
}

fn stop_stream(state: &DaemonState) {
    let _link = state.link.lock().unwrap();
    *state.wanted.lock().unwrap() = None;
    end_stream(state);
}

/// Ends the stream; one that is wanted comes back by itself. The caller holds
/// `state.link`.
fn end_stream(state: &DaemonState) {
    let mut s = state.stream.lock().unwrap();
    if let Some(mut st) = s.take() {
        st.stop();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::device::Device;
    use std::sync::mpsc;
    use std::time::Duration;

    /// A theme with a video that nothing here can read: turned down at first, and
    /// played once the window has sent the pictures.
    #[test]
    fn a_video_sent_by_the_window_is_played() {
        let data = std::env::temp_dir().join(format!("aio-sent-{}", std::process::id()));
        let dir = data.join("themes").join("t");
        std::fs::create_dir_all(dir.join("assets")).unwrap();
        std::fs::write(dir.join("assets/a.webm"), b"stand-in").unwrap();
        let document = json!({ "id": "t", "layers": [{ "id": "v", "type": "media", "content": { "assetPath": "assets/a.webm", "kind": "video" },
            "transform": { "x": 0, "y": 0, "width": 64, "height": 64, "fit": "cover" } }] });
        std::fs::write(dir.join("theme.json"), document.to_string()).unwrap();

        let state = Arc::new(DaemonState::default());
        *state.device.lock().unwrap() = Some(Device::offline("COM-TEST"));
        let ask = |command: u8, payload: &[u8]| dispatch(&state, command, payload).unwrap();
        let play = json!({ "dir": dir }).to_string();
        assert_eq!(ask(CMD_PLAY_THEME, play.as_bytes())["ok"], false);

        let begin = json!({ "dir": dir, "layer": "v", "width": 640, "height": 480 }).to_string();
        let wanted = ask(CMD_VIDEO_BEGIN, begin.as_bytes())["data"].clone();
        let (w, h) = (wanted["width"].as_u64().unwrap() as usize, wanted["height"].as_u64().unwrap() as usize);
        assert_eq!((w, h), (86, 64));
        let id = wanted["id"].as_u64().unwrap() as u32;
        let frame = |id: u32, ms: f64| [&id.to_le_bytes()[..], &ms.to_le_bytes(), &[80, 90, 100, 255].repeat(w * h)].concat();
        assert_eq!(ask(CMD_VIDEO_FRAME, &frame(id + 1, 0.0))["ok"], false, "a frame of another copy");
        assert_eq!(ask(CMD_VIDEO_FRAME, &frame(id, 0.0))["ok"], true);
        assert_eq!(ask(CMD_VIDEO_FRAME, &frame(id, 33.0))["ok"], true);
        assert_eq!(ask(CMD_VIDEO_END, json!({ "id": id, "duration": 66.0 }).to_string().as_bytes())["ok"], true);

        assert_eq!(ask(CMD_VIDEO_BEGIN, begin.as_bytes()), json!({ "ok": true, "error": null, "data": null }));
        assert_eq!(ask(CMD_PLAY_THEME, play.as_bytes())["ok"], true);
        disconnect(&state);
        let _ = std::fs::remove_dir_all(&data);
    }

    /// `connect` on an already-open device used to read the device mutex and
    /// then, still holding the guard, call `snapshot`, which takes the same
    /// mutex. std's Mutex is not reentrant, so the daemon wedged: every later
    /// request, INFO included, blocked forever behind it. The app calls connect
    /// more than once as a matter of course, so this was reachable in normal
    /// use. Guarded by a timeout, since the failure mode is a hang, not a panic.
    #[test]
    fn connecting_twice_does_not_deadlock() {
        let state = Arc::new(DaemonState::default());
        *state.device.lock().unwrap() = Some(Device::offline("COM-TEST"));

        let (tx, rx) = mpsc::channel();
        let worker = state.clone();
        std::thread::spawn(move || {
            let first = connect(&worker, None);
            let second = connect(&worker, None);
            let info = dispatch(&worker, CMD_INFO, &[]);
            let _ = tx.send((first.is_ok(), second.is_ok(), info.is_some()));
        });

        match rx.recv_timeout(Duration::from_secs(5)) {
            Ok((first, second, info)) => {
                assert!(first, "connect on an open device must answer");
                assert!(second, "a repeated connect must answer too");
                assert!(info, "INFO must still be served afterwards");
            }
            Err(_) => panic!("connect deadlocked: no answer within 5 s"),
        }
    }

    /// The other half of the same bug: whatever connect returns has to describe
    /// the device that is actually open.
    #[test]
    fn connecting_to_an_open_device_reports_it() {
        let state = DaemonState::default();
        *state.device.lock().unwrap() = Some(Device::offline("COM-TEST"));
        let value = connect(&state, None).expect("connect");
        assert_eq!(value["connected"], true);
        assert_eq!(value["port"], "COM-TEST");
    }

    fn wait_for(what: &str, limit: Duration, mut done: impl FnMut() -> bool) {
        let began = std::time::Instant::now();
        while !done() {
            assert!(began.elapsed() < limit, "{what}: not within {limit:?}");
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    fn frame() -> Vec<u8> {
        vec![255; (SIZE * SIZE * 4) as usize]
    }

    /// A lost panel used to end the stream for good: the player went on drawing
    /// for nobody, and playing the theme again answered "ok" to a dark panel.
    #[test]
    fn a_stream_comes_back_with_the_panel() {
        let dir = std::env::temp_dir().join(format!("aio-reconnect-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join(crate::render::THEME_FILE), r#"{"id":"still","layers":[]}"#).unwrap();
        let state = Arc::new(DaemonState::default());
        let alive = || state.stream.lock().unwrap().as_ref().is_some_and(StreamHandle::alive);
        let plug = || *state.device.lock().unwrap() = Some(Device::offline("COM-TEST"));
        let unplug = || *state.device.lock().unwrap() = None;
        let play = || play_theme(&state, json!({ "dir": dir }).to_string().as_bytes());

        plug();
        play().expect("play");
        unplug();
        wait_for("the stream ends", Duration::from_secs(3), || !alive());
        plug();
        wait_for("the player brings it back", Duration::from_secs(6), alive);

        // Frames sent by the window bring it back too.
        state.stop_player();
        unplug();
        wait_for("the stream ends again", Duration::from_secs(3), || {
            // Without a picture to hold, a stream writes nothing to fail on.
            if alive() {
                dispatch(&state, CMD_FRAME, &frame());
            }
            !alive()
        });
        plug();
        wait_for("frames bring it back", Duration::from_secs(6), || {
            dispatch(&state, CMD_FRAME, &frame());
            alive()
        });

        // Playing a theme does not trust a stream that has ended.
        unplug();
        wait_for("the stream ends once more", Duration::from_secs(3), || !alive());
        plug();
        play().expect("play again");
        wait_for("a played theme has a stream", Duration::from_secs(6), alive);
        disconnect(&state);
        std::fs::remove_dir_all(dir).unwrap();
    }

    /// At logon the panel may come up after the app. Playing used to fail then,
    /// and the app drew the theme in a hidden window from there on.
    #[test]
    fn a_theme_is_accepted_before_there_is_a_panel() {
        let dir = std::env::temp_dir().join(format!("aio-early-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join(crate::render::THEME_FILE), r#"{"id":"early","layers":[]}"#).unwrap();
        let state = Arc::new(DaemonState::default());
        play_theme(&state, json!({ "dir": dir, "brightness": 40 }).to_string().as_bytes()).expect("play");
        assert_eq!(state.brightness.load(Ordering::Relaxed), 40);
        assert_eq!(snapshot(&state)["playing"], "early");
        *state.device.lock().unwrap() = Some(Device::offline("COM-TEST"));
        let alive = || state.stream.lock().unwrap().as_ref().is_some_and(StreamHandle::alive);
        wait_for("the stream starts with the panel", Duration::from_secs(6), alive);
        disconnect(&state);
        std::fs::remove_dir_all(dir).unwrap();
    }

    /// The app takes a daemon that is silent for three seconds for a dead one.
    #[test]
    fn info_answers_while_the_panel_is_busy() {
        let state = Arc::new(DaemonState::default());
        *state.device.lock().unwrap() = Some(Device::offline("COM-TEST"));
        snapshot(&state);
        let busy = state.device.lock().unwrap();
        let other = state.clone();
        let (tx, rx) = mpsc::channel();
        std::thread::spawn(move || tx.send(snapshot(&other)));
        let info = rx.recv_timeout(Duration::from_secs(1)).expect("INFO waits for the panel");
        assert_eq!(info["port"], "COM-TEST");
        drop(busy);
    }

    /// Only a lost panel is looked for: after DISCONNECT the port has to stay
    /// free for whatever the user disconnected it for.
    #[test]
    fn a_disconnected_panel_stays_disconnected() {
        let state = Arc::new(DaemonState::default());
        *state.device.lock().unwrap() = Some(Device::offline("COM-TEST"));
        start_stream(&state, 30, 1_000_000).unwrap();
        disconnect(&state);
        dispatch(&state, CMD_FRAME, &frame());
        assert!(!state.reviving.load(Ordering::Relaxed));
        assert!(state.stream.lock().unwrap().is_none() && state.device.lock().unwrap().is_none());
    }
}
