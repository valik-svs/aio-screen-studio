//! A small diagnostic log: what the app did, never what the user has.
//!
//! One line of JSON per event in `diagnostics.log` beside the themes. Theme
//! names, file paths of imported media, window titles and captured pixels never
//! reach it — only the event, a short code and numbers.

use std::fs::{self, OpenOptions};
use std::io::Write;
use std::time::{SystemTime, UNIX_EPOCH};

use tauri::{AppHandle, Manager};

const LOG_FILE: &str = "diagnostics.log";
/// Roughly a few thousand lines; the log rotates by truncation, not by archive.
const MAX_BYTES: u64 = 256 * 1024;

fn seconds_since_epoch() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|value| value.as_secs())
        .unwrap_or(0)
}

/// Records one event. Failures here are swallowed on purpose: diagnostics must
/// never be the reason an action fails.
pub fn record(app: &AppHandle, event: &str, detail: &str) {
    let Ok(directory) = app.path().app_data_dir() else {
        return;
    };
    if fs::create_dir_all(&directory).is_err() {
        return;
    }
    let path = directory.join(LOG_FILE);

    if let Ok(metadata) = fs::metadata(&path) {
        if metadata.len() > MAX_BYTES {
            let _ = fs::remove_file(&path);
        }
    }

    let line = format!(
        "{{\"at\":{},\"event\":\"{}\",\"detail\":\"{}\"}}\n",
        seconds_since_epoch(),
        event.replace('"', "'"),
        detail.replace('"', "'").replace('\n', " ")
    );

    if let Ok(mut file) = OpenOptions::new().create(true).append(true).open(&path) {
        let _ = file.write_all(line.as_bytes());
    }
}

/// Reads the log back for support purposes, newest lines last.
pub fn read(app: &AppHandle, max_lines: usize) -> Vec<String> {
    let Ok(directory) = app.path().app_data_dir() else {
        return Vec::new();
    };
    let Ok(text) = fs::read_to_string(directory.join(LOG_FILE)) else {
        return Vec::new();
    };
    let lines: Vec<String> = text.lines().map(|line| line.to_string()).collect();
    let start = lines.len().saturating_sub(max_lines);
    lines[start..].to_vec()
}
