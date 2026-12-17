//! IPC server: a local TCP socket that clients (Tauri UI, future capture tools)
//! talk to. Binary length-prefixed framing; control commands get a JSON response,
//! frames are fire-and-forget for throughput.

use std::io::{Read, Write};
use std::net::TcpStream;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use serde_json::json;

use crate::audio::AudioCapture;
use crate::device::{self, Device, SIZE};
use crate::player::Player;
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
/// Draw a saved theme in the daemon: `{"dir": ..., "rotation": 0|90|180|270, "language": "ru"|"en"}`.
const CMD_PLAY_THEME: u8 = 0x0c;
/// Stop drawing; the panel holds the last picture until frames arrive again.
const CMD_STOP_THEME: u8 = 0x0d;

// Daemon -> client
const RESP: u8 = 0x81;

pub struct DaemonState {
    device: Arc<Mutex<Option<Device>>>,
    stream: Mutex<Option<StreamHandle>>,
    telemetry: Mutex<Option<Telemetry>>,
    player: Mutex<Option<Player>>,
    pub audio: AudioCapture,
    pub shutdown: AtomicBool,
}

impl Default for DaemonState {
    fn default() -> Self {
        Self {
            device: Arc::new(Mutex::new(None)),
            stream: Mutex::new(None),
            telemetry: Mutex::new(None),
            player: Mutex::new(None),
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
    pub fn telemetry_snapshot(&self) -> Option<TelemetrySnapshot> {
        self.telemetry.lock().unwrap().as_ref().map(|t| t.snapshot())
    }

    pub fn send_frame(&self, rgba: Vec<u8>) {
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
            if let Some(handle) = state.stream.lock().unwrap().as_ref() {
                handle.send_frame(payload.to_vec());
            }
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
        CMD_SHUTDOWN => {
            // Graceful: stop the encoder, release the device,
            // acknowledge, then signal the main loop to exit.
            state.stop_player();
            stop_stream(state);
            *state.device.lock().unwrap() = None;
            state.shutdown.store(true, Ordering::Relaxed);
            Ok(json!(null))
        }
        CMD_GET_TELEMETRY => {
            state.ensure_telemetry();
            let guard = state.telemetry.lock().unwrap();
            let snap: TelemetrySnapshot = guard.as_ref().map(|t| t.snapshot()).unwrap_or_default();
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
    let guard = state.device.lock().unwrap();
    match guard.as_ref() {
        Some(d) => json!({
            "daemon_version": env!("CARGO_PKG_VERSION"),
            "stream_contract": crate::encoder::STREAM_CONTRACT,
            "connected": true,
            "port": d.name(),
            "firmware": d.firmware,
            "width": d.resolution.map(|r| r.0).unwrap_or(SIZE),
            "height": d.resolution.map(|r| r.1).unwrap_or(SIZE),
            "brightness": d.brightness,
            "playing": playing(state),
        }),
        None => json!({
            "daemon_version": env!("CARGO_PKG_VERSION"),
            "stream_contract": crate::encoder::STREAM_CONTRACT,
            "connected": false,
            "port": device::find_port(),
            "firmware": null,
            "width": SIZE,
            "height": SIZE,
            "brightness": 255,
            "playing": playing(state),
        }),
    }
}

fn playing(state: &DaemonState) -> Option<String> {
    state.player.lock().unwrap().as_ref().map(|p| p.theme_id.clone())
}

fn ensure_connected(state: &DaemonState) -> Result<(), String> {
    {
        let guard = state.device.lock().unwrap();
        if guard.is_some() {
            return Ok(());
        }
    }
    let port = device::find_port().ok_or("No AIO device found (USB VID 1F3A). Connect the cooler and retry.")?;
    let mut dev = Device::open(&port).map_err(|e| format!("open {port} failed: {e}"))?;
    dev.init(255).map_err(|e| format!("init failed: {e}"))?;
    *state.device.lock().unwrap() = Some(dev);
    Ok(())
}

fn connect(state: &DaemonState, port: Option<String>) -> Result<serde_json::Value, String> {
    // Read the flag and release the lock before answering. snapshot() takes the
    // same mutex, and std's Mutex is not reentrant: calling it while the guard
    // below was still alive deadlocked the whole daemon, INFO included, the
    // moment anything called connect twice.
    let already_open = state.device.lock().unwrap().is_some();
    if already_open {
        return Ok(snapshot(state));
    }
    let port = port.or_else(device::find_port).ok_or("No AIO device found (USB VID 1F3A)")?;
    let mut dev = Device::open(&port).map_err(|e| format!("open {port} failed: {e}"))?;
    dev.init(255).map_err(|e| format!("init failed: {e}"))?;
    *state.device.lock().unwrap() = Some(dev);
    Ok(snapshot(state))
}

fn disconnect(state: &DaemonState) {
    state.stop_player();
    stop_stream(state);
    *state.device.lock().unwrap() = None;
}

fn set_brightness(state: &DaemonState, v: u8) -> Result<u8, String> {
    let v = v.min(255);
    ensure_connected(state)?;
    let mut guard = state.device.lock().unwrap();
    let dev = guard.as_mut().ok_or("no device")?;
    dev.set_brightness(v).map_err(|e| e.to_string())?;
    Ok(v)
}

fn start_stream(state: &DaemonState, fps: u32, bitrate: u32) -> Result<(), String> {
    ensure_connected(state)?;
    stop_stream(state);
    let handle = StreamHandle::start(state.device.clone(), fps.max(1).min(60), bitrate.max(50_000))?;
    *state.stream.lock().unwrap() = Some(handle);
    Ok(())
}

fn play_theme(state: &Arc<DaemonState>, payload: &[u8]) -> Result<String, String> {
    let v: serde_json::Value = serde_json::from_slice(payload).map_err(|e| e.to_string())?;
    let dir = v.get("dir").and_then(|d| d.as_str()).ok_or("dir is required")?;
    let rotation = v.get("rotation").and_then(|r| r.as_u64()).unwrap_or(0) as u16;
    let language = crate::render::Language::from_code(v.get("language").and_then(|l| l.as_str()).unwrap_or("en"));
    let dir = std::path::PathBuf::from(dir);
    if !dir.is_absolute() || !dir.join(crate::render::THEME_FILE).is_file() {
        return Err(format!("no theme at {}", dir.display()));
    }
    state.stop_player();
    let running = state.stream.lock().unwrap().is_some();
    if !running {
        start_stream(state, crate::encoder::DEFAULT_FPS, crate::encoder::DEFAULT_BITRATE)?;
    }
    let player = Player::start(state.clone(), dir, rotation, language, crate::encoder::DEFAULT_FPS)?;
    let id = player.theme_id.clone();
    *state.player.lock().unwrap() = Some(player);
    Ok(id)
}

fn stop_stream(state: &DaemonState) {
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
}
