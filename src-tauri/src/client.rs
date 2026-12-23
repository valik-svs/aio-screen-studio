//! Thin TCP client to the AIO Screen daemon (127.0.0.1:8848).
//!
//! The Tauri process no longer owns the device or the encoder — it forwards
//! every device/stream command to the daemon over a local socket and passes the
//! JSON response back up to the frontend. This keeps the UI stateless w.r.t.
//! hardware, so the daemon can serve other clients (future desktop capture).

use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::Duration;

const MAGIC: [u8; 2] = [0x5A, 0xA5];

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
const CMD_PLAY_THEME: u8 = 0x0c;
const CMD_STOP_THEME: u8 = 0x0d;
const RESP: u8 = 0x81;

const DAEMON_ADDR: &str = "127.0.0.1:8848";

fn open_stream() -> std::io::Result<TcpStream> {
    let addr: SocketAddr = DAEMON_ADDR.parse().expect("valid daemon address");
    let stream = TcpStream::connect_timeout(&addr, Duration::from_secs(2))?;
    stream.set_read_timeout(Some(Duration::from_secs(3)))?;
    stream.set_write_timeout(Some(Duration::from_secs(3)))?;
    stream.set_nodelay(true)?;
    Ok(stream)
}

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x08000000;

/// The stream contract this build of the app expects from the daemon.
/// It must match the daemons own STREAM_CONTRACT string.
const STREAM_CONTRACT: &str = "openh264-baseline-gop10-30fps-5m-v13-reconnect";

pub struct DaemonClient {
    stream: Mutex<Option<TcpStream>>,
    /// The version handshake runs once per app run.
    contract_checked: AtomicBool,
}

impl Default for DaemonClient {
    fn default() -> Self {
        Self::new()
    }
}

impl DaemonClient {
    pub fn new() -> Self {
        Self {
            stream: Mutex::new(None),
            contract_checked: AtomicBool::new(false),
        }
    }

    fn ensure_connected(&self) -> Result<(), String> {
        let mut guard = self.stream.lock().unwrap();
        if guard.is_some() {
            return Ok(());
        }
        match open_stream() {
            Ok(s) => {
                let _ = s.set_nodelay(true);
                *guard = Some(s);
                Ok(())
            }
            Err(first_err) => {
                // Daemon not running — spawn it (hidden), wait for it to bind, retry.
                if spawn_daemon() {
                    std::thread::sleep(std::time::Duration::from_millis(700));
                    match open_stream() {
                        Ok(s) => {
                            let _ = s.set_nodelay(true);
                            *guard = Some(s);
                            Ok(())
                        }
                        Err(_) => Err(format!(
                            "AIO daemon failed to start at {DAEMON_ADDR} ({first_err})"
                        )),
                    }
                } else {
                    Err(format!(
                        "Cannot reach the AIO daemon at {DAEMON_ADDR} ({first_err})"
                    ))
                }
            }
        }
    }

    /// Replaces a daemon that speaks an older stream contract.
    ///
    /// A daemon outlives the app: it keeps running after the window closes, and
    /// an installer cannot stop it. Without this check an old process would keep
    /// serving the panel and every fix in the daemon would appear to do nothing.
    fn ensure_current_daemon(&self, info: &serde_json::Value) {
        if self.contract_checked.swap(true, Ordering::Relaxed) {
            return;
        }
        let running = info.get("stream_contract").and_then(|value| value.as_str());
        if running == Some(STREAM_CONTRACT) {
            return;
        }

        eprintln!(
            "[aio] daemon speaks {:?}, this build needs {STREAM_CONTRACT}; restarting it",
            running.unwrap_or("an unknown contract")
        );
        let _ = self.shutdown_daemon();
        // The old process closes its socket as it exits; the next call spawns ours.
        *self.stream.lock().unwrap() = None;
        std::thread::sleep(std::time::Duration::from_millis(400));
    }

    /// Send a command and read its JSON response.
    fn request(&self, mtype: u8, payload: &[u8]) -> Result<serde_json::Value, String> {
        self.ensure_connected()?;
        let mut guard = self.stream.lock().unwrap();
        let response = (|| {
            let stream = guard.as_mut().ok_or("daemon disconnected")?;
            write_frame(stream, mtype, payload).map_err(|e| e.to_string())?;
            read_frame(stream).map_err(|e| e.to_string())
        })();
        let (resp_type, resp_payload) = match response {
            Ok(response) => response,
            Err(error) => {
                // A later status poll must reconnect instead of reusing a dead socket.
                *guard = None;
                return Err(error);
            }
        };
        if resp_type != RESP {
            *guard = None;
            return Err(format!("unexpected response 0x{resp_type:02x}"));
        }
        let v: serde_json::Value =
            serde_json::from_slice(&resp_payload).map_err(|e| format!("bad response: {e}"))?;
        if v.get("ok").and_then(|x| x.as_bool()) == Some(true) {
            Ok(v.get("data").cloned().unwrap_or(serde_json::Value::Null))
        } else {
            Err(v
                .get("error")
                .and_then(|x| x.as_str())
                .unwrap_or("daemon error")
                .to_string())
        }
    }

    /// Send a fire-and-forget message (used for raw frames — no response).
    fn fire(&self, mtype: u8, payload: &[u8]) -> Result<(), String> {
        self.ensure_connected()?;
        let mut guard = self.stream.lock().unwrap();
        let stream = guard.as_mut().ok_or("daemon disconnected")?;
        write_frame(stream, mtype, payload).map_err(|e| e.to_string())
    }

    // ---- typed wrappers ----

    pub fn connect_device(&self, port: Option<&str>) -> Result<serde_json::Value, String> {
        let payload = serde_json::to_vec(&serde_json::json!({ "port": port })).unwrap();
        self.request(CMD_CONNECT, &payload)
    }

    pub fn disconnect(&self) -> Result<serde_json::Value, String> {
        self.request(CMD_DISCONNECT, &[])
    }

    pub fn info(&self) -> Result<serde_json::Value, String> {
        let info = self.request(CMD_INFO, &[])?;
        self.ensure_current_daemon(&info);
        Ok(info)
    }

    pub fn set_brightness(&self, v: u8) -> Result<u8, String> {
        let data = self.request(CMD_SET_BRIGHTNESS, &[v])?;
        data.as_u64()
            .map(|x| x as u8)
            .ok_or_else(|| "bad brightness response".into())
    }

    pub fn start_stream(&self, fps: u32, bitrate: u32) -> Result<(), String> {
        let payload =
            serde_json::to_vec(&serde_json::json!({ "fps": fps, "bitrate": bitrate })).unwrap();
        self.request(CMD_START_STREAM, &payload).map(|_| ())
    }

    pub fn stop_stream(&self) -> Result<(), String> {
        self.request(CMD_STOP_STREAM, &[]).map(|_| ())
    }

    pub fn frame(&self, rgba: &[u8]) -> Result<(), String> {
        self.fire(CMD_FRAME, rgba)
    }

    pub fn force_keyframe(&self) -> Result<(), String> {
        self.request(CMD_FORCE_KEYFRAME, &[]).map(|_| ())
    }

    /// Ask the daemon to shut down gracefully (releases the device, exits).
    pub fn shutdown_daemon(&self) -> Result<(), String> {
        // The daemon closes the socket right after responding; a read error here
        // is expected and not a failure.
        let _ = self.request(CMD_SHUTDOWN, &[]);
        if let Some(s) = self.stream.lock().unwrap().take() {
            drop(s);
        }
        Ok(())
    }

    /// Has the daemon draw a saved theme on its own, with no frames from here.
    /// Fails for a theme it cannot draw (a screen capture layer, or a video
    /// this Windows has no decoder for), and then the app draws it instead.
    pub fn play_theme(&self, dir: &std::path::Path, rotation: u32, language: &str) -> Result<(), String> {
        // The contract check runs on INFO. Without it a daemon left over from a
        // build that has no player would only answer "unknown command".
        let _ = self.info();
        let payload = serde_json::to_vec(&serde_json::json!({
            "dir": dir.to_string_lossy(),
            "rotation": rotation,
            "language": language,
        }))
        .unwrap();
        self.request(CMD_PLAY_THEME, &payload).map(|_| ())
    }

    /// Stops the daemon's own drawing; the stream stays up for frames from here.
    pub fn stop_theme(&self) -> Result<(), String> {
        self.request(CMD_STOP_THEME, &[]).map(|_| ())
    }

    /// Fetch the daemon's aggregated telemetry snapshot (real CPU/GPU values,
    /// mapped per-metric by the config pushed via `set_telemetry_config`).
    pub fn get_telemetry(&self) -> Result<serde_json::Value, String> {
        self.request(CMD_GET_TELEMETRY, &[])
    }

    /// Push the metric -> source mapping the frontend configured.
    pub fn set_telemetry_config(&self, config: &serde_json::Value) -> Result<(), String> {
        let payload = serde_json::to_vec(config).unwrap();
        self.request(CMD_SET_TELEMETRY_CONFIG, &payload).map(|_| ())
    }
}

fn write_frame(w: &mut TcpStream, mtype: u8, payload: &[u8]) -> std::io::Result<()> {
    let mut header = [0u8; 8];
    header[0] = MAGIC[0];
    header[1] = MAGIC[1];
    header[2] = mtype;
    header[4..8].copy_from_slice(&(payload.len() as u32).to_le_bytes());
    w.write_all(&header)?;
    w.write_all(payload)?;
    w.flush()
}

fn read_frame(r: &mut TcpStream) -> std::io::Result<(u8, Vec<u8>)> {
    let mut header = [0u8; 8];
    r.read_exact(&mut header)?;
    if header[0] != MAGIC[0] || header[1] != MAGIC[1] {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "bad magic",
        ));
    }
    let mtype = header[2];
    let len = u32::from_le_bytes([header[4], header[5], header[6], header[7]]) as usize;
    if len > 64 * 1024 * 1024 {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "frame too large",
        ));
    }
    let mut payload = vec![0u8; len];
    r.read_exact(&mut payload)?;
    Ok((mtype, payload))
}

/// Spawn the daemon as a hidden background process. Returns true if spawned.
fn spawn_daemon() -> bool {
    for path in daemon_candidates() {
        if !path.exists() {
            continue;
        }
        let mut cmd = std::process::Command::new(&path);
        cmd.stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }
        if cmd.spawn().is_ok() {
            return true;
        }
    }
    false
}

fn daemon_candidates() -> Vec<std::path::PathBuf> {
    let mut v = Vec::new();
    if let Ok(exe) = std::env::current_exe() {
        // 1. Installed layout: bundled as a Tauri resource, or beside the app.
        if let Some(dir) = exe.parent() {
            v.push(dir.join("resources/aio-screen-daemon.exe"));
            v.push(dir.join("aio-screen-daemon.exe"));
        }
        // 2. Dev layout: <project>/daemon/target/release/aio-screen-daemon.exe
        //    exe is at <project>/src-tauri/target/release/aio-screen-studio.exe
        let mut project = exe.clone();
        for _ in 0..4 {
            project.pop(); // release -> target -> src-tauri -> project root
        }
        project.push("daemon");
        project.push("target");
        project.push("release");
        project.push("aio-screen-daemon.exe");
        v.push(project);
    }
    // 3. Relative to cwd.
    v.push(std::path::PathBuf::from(
        "daemon/target/release/aio-screen-daemon.exe",
    ));
    v
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;

    fn with_peer(
        peer: impl FnOnce(TcpStream) + Send + 'static,
    ) -> (DaemonClient, std::thread::JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let socket = TcpStream::connect(listener.local_addr().unwrap()).unwrap();
        socket
            .set_read_timeout(Some(Duration::from_millis(100)))
            .unwrap();
        let worker = std::thread::spawn(move || peer(listener.accept().unwrap().0));
        (
            DaemonClient {
                stream: Mutex::new(Some(socket)),
                contract_checked: AtomicBool::new(false),
            },
            worker,
        )
    }

    #[test]
    fn info_accepts_fragmented_response_without_device() {
        let (client, worker) = with_peer(|mut peer| {
            let (command, payload) = read_frame(&mut peer).unwrap();
            assert_eq!(command, CMD_INFO);
            assert!(payload.is_empty());
            let body = br#"{"ok":true,"error":null,"data":{"connected":false,"port":null}}"#;
            let mut header = vec![0x5a, 0xa5, RESP, 0];
            header.extend_from_slice(&(body.len() as u32).to_le_bytes());
            for byte in header.iter().chain(body) {
                peer.write_all(&[*byte]).unwrap();
            }
        });
        let info = client.info().unwrap();
        assert_eq!(info["connected"], false);
        assert!(info["port"].is_null());
        worker.join().unwrap();
    }

    #[test]
    fn a_daemon_on_an_old_contract_is_shut_down() {
        let (client, worker) = with_peer(|mut peer| {
            let (command, _) = read_frame(&mut peer).unwrap();
            assert_eq!(command, CMD_INFO);
            let body = br#"{"ok":true,"error":null,"data":{"connected":false,"stream_contract":"h264-high-allintra-15fps-2000k"}}"#;
            let mut header = vec![0x5a, 0xa5, RESP, 0];
            header.extend_from_slice(&(body.len() as u32).to_le_bytes());
            peer.write_all(&header).unwrap();
            peer.write_all(body).unwrap();

            // The client must now ask that daemon to exit.
            let (next, _) = read_frame(&mut peer).unwrap();
            assert_eq!(next, CMD_SHUTDOWN, "a stale daemon was left running");
        });

        let info = client.info().unwrap();
        assert_eq!(info["stream_contract"], "h264-high-allintra-15fps-2000k");
        // The socket is dropped so the next call starts the bundled daemon.
        assert!(client.stream.lock().unwrap().is_none());
        worker.join().unwrap();
    }

    #[test]
    fn a_daemon_on_the_current_contract_is_left_alone() {
        let (client, worker) = with_peer(|mut peer| {
            read_frame(&mut peer).unwrap();
            let body = format!(
                r#"{{"ok":true,"error":null,"data":{{"connected":false,"stream_contract":"{STREAM_CONTRACT}"}}}}"#
            );
            let mut header = vec![0x5a, 0xa5, RESP, 0];
            header.extend_from_slice(&(body.len() as u32).to_le_bytes());
            peer.write_all(&header).unwrap();
            peer.write_all(body.as_bytes()).unwrap();
        });

        assert!(client.info().is_ok());
        assert!(client.stream.lock().unwrap().is_some());
        worker.join().unwrap();
    }

    #[test]
    fn eof_discards_socket_for_next_poll() {
        let (client, worker) = with_peer(|mut peer| {
            read_frame(&mut peer).unwrap();
        });
        assert!(client.info().is_err());
        assert!(client.stream.lock().unwrap().is_none());
        worker.join().unwrap();
    }

    #[test]
    fn timeout_discards_socket_for_next_poll() {
        let (client, worker) = with_peer(|mut peer| {
            read_frame(&mut peer).unwrap();
            std::thread::sleep(Duration::from_millis(400));
        });
        assert!(client.info().is_err());
        assert!(client.stream.lock().unwrap().is_none());
        worker.join().unwrap();
    }
}
