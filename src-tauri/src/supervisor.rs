//! Keeps the applied theme on the panel while no window is open.
//!
//! The daemon draws on its own, so when it dies or hangs nobody else notices:
//! the status poll lives in the window, and the window is closed. This thread
//! asks for a sign of life, replaces a daemon that gives none, and has the new
//! one draw what the old one drew.

use std::time::Duration;

use tauri::{AppHandle, Manager};

use crate::commands::AppState;

const EVERY: Duration = Duration::from_secs(5);
/// Silences in a row before a daemon is taken for hung.
const PATIENCE: u32 = 3;

pub fn start(app: &AppHandle) {
    let app = app.clone();
    let _ = std::thread::Builder::new().name("aio-supervisor".into()).spawn(move || run(&app));
}

fn run(app: &AppHandle) {
    let state = app.state::<AppState>();
    let mut known: Option<u32> = None;
    let mut silences = 0;
    loop {
        std::thread::sleep(EVERY);
        // With nothing on the panel the daemon is the window's business.
        if !state.playback.lock().is_ok_and(|playback| playback.applied.is_some()) {
            silences = 0;
            continue;
        }
        state.client.process.trim_log();
        // The first failure may only be a connection to a daemon that is gone.
        match state.client.info().or_else(|_| state.client.info()) {
            Ok(info) => {
                silences = 0;
                let pid = info.get("pid").and_then(|pid| pid.as_u64()).map(|pid| pid as u32);
                let replaced = known.is_some() && pid != known;
                known = pid;
                crate::playback::recover(app, replaced);
            }
            Err(_) => {
                silences += 1;
                if silences >= PATIENCE {
                    silences = 0;
                    if state.client.process.kill(known) {
                        crate::diagnostics::record(app, "daemon.killed", "it did not answer");
                    }
                }
            }
        }
    }
}
