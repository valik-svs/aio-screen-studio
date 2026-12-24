//! AIO Screen Studio daemon — owns the F1C200s LCD and the H.264 encoder, and
//! serves a local IPC socket. The Tauri UI (and future capture tools) connect as
//! clients; the daemon is the single owner of the serial port and the encoder.

mod cpu_temp;
mod device;
mod engine;
mod gpu;
mod encoder;
mod ipc;
mod protocol;
mod render;
mod audio;
mod player;
mod telemetry;

use std::io::ErrorKind;
use std::net::TcpListener;
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::Duration;

fn main() {
    let state = Arc::new(ipc::DaemonState::default());
    let addr = format!("127.0.0.1:{}", ipc::DEFAULT_PORT);

    let listener = match TcpListener::bind(&addr) {
        Ok(l) => l,
        Err(e) => {
            eprintln!("[daemon] bind {addr} failed: {e}");
            std::process::exit(1);
        }
    };
    // Non-blocking so we can poll the shutdown flag between connections.
    let _ = listener.set_nonblocking(true);

    println!("[daemon] AIO Screen daemon listening on {addr}");
    loop {
        if state.shutdown.load(Ordering::Relaxed) {
            println!("[daemon] shutdown requested — exiting");
            break;
        }
        match listener.accept() {
            Ok((stream, _)) => {
                // Accepted conns must be BLOCKING (they inherit the listener's
                // non-blocking mode, which makes read_exact fail with WSAEWOULDBLOCK).
                let _ = stream.set_nonblocking(false);
                let state = state.clone();
                std::thread::spawn(move || ipc::handle_conn(stream, state));
            }
            Err(e) if e.kind() == ErrorKind::WouldBlock => {
                std::thread::sleep(Duration::from_millis(100));
            }
            Err(e) => {
                eprintln!("[daemon] accept failed: {e}");
                std::thread::sleep(Duration::from_secs(1));
            }
        }
    }
}
