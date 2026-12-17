use std::sync::Mutex;
use serde::{Deserialize, Serialize};
use tauri::Manager;
use crate::commands::AppState;

const FRAME_BYTES: usize = 320 * 320 * 4;

#[derive(Clone, Serialize, Deserialize)]
pub struct AppliedFrame {
    pub theme_id: String,
    pub rgba: Vec<u8>,
}

#[derive(Default)]
pub struct PlaybackState {
    pub applied: Option<AppliedFrame>,
    pub previewing: bool,
    pub paused: bool,
    /// The daemon's encoder is running. Starting it again tears the current one
    /// down and starts a new encoder, which is what put garbage on the panel.
    pub streaming: bool,
}

pub type Playback = Mutex<PlaybackState>;

fn validate_frame(rgba: &[u8]) -> Result<(), String> {
    if rgba.len() != FRAME_BYTES { return Err("Expected a 320 × 320 RGBA frame".into()); }
    Ok(())
}

/// Thirty, just under the panel's own rate of about 32 a second. Anything
/// above that rate does not arrive sooner, it queues: at 60 the delay grew to
/// 17 seconds and the picture played slowly.
const STREAM_FPS: u32 = 30;
/// Five megabits. What binds this panel is bytes a second, not frames: at 60
/// fps this is about 643 KiB/s, which it handles, while 6,000 kbit/s put it at
/// about 732 KiB/s and the picture broke up within ten seconds.
const STREAM_BITRATE: u32 = 5_000_000;

/// Starts the encoder once and asks for a keyframe, so the panel has a full
/// picture to lock onto. Returns true when the stream was started just now.
fn ensure_stream(state: &AppState, playback: &mut PlaybackState) -> Result<bool, String> {
    if playback.streaming {
        return Ok(false);
    }
    state.client.start_stream(STREAM_FPS, STREAM_BITRATE)?;
    playback.streaming = true;
    // The encoder needs a moment before the first frame is worth sending.
    std::thread::sleep(std::time::Duration::from_millis(120));
    let _ = state.client.force_keyframe();
    Ok(true)
}

fn send_locked(state: &AppState, playback: &mut PlaybackState, rgba: &[u8]) -> Result<(), String> {
    validate_frame(rgba)?;
    let started = ensure_stream(state, playback)?;
    if let Err(error) = state.client.frame(rgba) {
        // A failed write means the stream is gone; the next call rebuilds it.
        playback.streaming = false;
        return Err(error);
    }
    if started {
        // A fresh encoder drops its first frames, so the picture is repeated.
        std::thread::sleep(std::time::Duration::from_millis(150));
        let _ = state.client.frame(rgba);
    }
    Ok(())
}

fn black_frame() -> Vec<u8> {
    let mut frame = vec![0; FRAME_BYTES];
    for alpha in frame.iter_mut().skip(3).step_by(4) { *alpha = 255; }
    frame
}

fn state_path(app: &tauri::AppHandle) -> Result<std::path::PathBuf, String> {
    app.path().app_data_dir().map(|path| path.join("applied-frame.json")).map_err(|e| e.to_string())
}

pub fn apply(app: &tauri::AppHandle, theme_id: String, rgba: Vec<u8>) -> Result<(), String> {
    validate_frame(&rgba)?;
    crate::theme_store::load(app, &theme_id)?;
    let state = app.state::<AppState>();
    let mut output = state.playback.lock().map_err(|e| e.to_string())?;
    let applied = AppliedFrame { theme_id, rgba };
    let path = state_path(app)?;
    let temporary = path.with_extension(format!("{}.tmp", uuid::Uuid::new_v4()));
    let bytes = serde_json::to_vec(&applied).map_err(|e| e.to_string())?;
    std::fs::create_dir_all(path.parent().ok_or("Missing data directory")?).map_err(|e| e.to_string())?;
    std::fs::write(&temporary, bytes).map_err(|e| e.to_string())?;
    if let Err(error) = send_locked(&state, &mut output, &applied.rgba) {
        let _ = std::fs::remove_file(&temporary);
        crate::diagnostics::record(app, "apply.failed", &error);
        return Err(error);
    }
    if let Err(error) = std::fs::rename(&temporary, &path) {
        let _ = std::fs::remove_file(&temporary);
        return Err(format!("Frame sent, but startup state could not be saved: {error}"));
    }
    output.applied = Some(applied);
    output.previewing = false;
    output.paused = false;
    crate::diagnostics::record(app, "apply.ok", "frame sent");
    Ok(())
}

pub fn preview(app: &tauri::AppHandle, rgba: Vec<u8>) -> Result<(), String> {
    validate_frame(&rgba)?;
    let state = app.state::<AppState>();
    let mut output = state.playback.lock().map_err(|e| e.to_string())?;
    send_locked(&state, &mut output, &rgba)?;
    output.previewing = true;
    Ok(())
}

/// Pushes one frame of the theme that is already applied.
///
/// `apply` sends a single picture and writes it to disk, which is all a still
/// theme needs. One with animation, a clock or a metric needs to keep being
/// drawn, and nothing did that once the editor was closed, so the panel held a
/// frozen frame. This is the push for that loop: unlike `preview` it changes no
/// state, so the applied theme stays applied and a later `end_preview` has
/// nothing to restore.
pub fn keep_alive(app: &tauri::AppHandle, rgba: Vec<u8>) -> Result<(), String> {
    validate_frame(&rgba)?;
    let state = app.state::<AppState>();
    let mut output = state.playback.lock().map_err(|e| e.to_string())?;
    if output.previewing || output.paused {
        // The editor is mirroring, or playback is paused from the tray: either
        // way this loop must not talk over it.
        return Ok(());
    }
    send_locked(&state, &mut output, &rgba)
}

pub fn restore(app: &tauri::AppHandle, pause: bool) -> Result<(), String> {
    crate::diagnostics::record(app, if pause { "playback.pause" } else { "playback.play" }, "tray");
    let state = app.state::<AppState>();
    let mut output = state.playback.lock().map_err(|e| e.to_string())?;
    let rgba = if pause { black_frame() } else { output.applied.as_ref().map(|frame| frame.rgba.clone()).unwrap_or_else(black_frame) };
    send_locked(&state, &mut output, &rgba)?;
    output.previewing = false;
    output.paused = pause;
    Ok(())
}

/// Blanks the panel and forgets what was applied.
///
/// Deleting the applied theme used to clear only the app's own state, so the
/// panel kept displaying a picture belonging to a theme that no longer exists,
/// and the saved startup frame brought it back on the next run.
pub fn clear(app: &tauri::AppHandle) -> Result<(), String> {
    let state = app.state::<AppState>();
    let mut output = state.playback.lock().map_err(|e| e.to_string())?;
    send_locked(&state, &mut output, &black_frame())?;
    output.applied = None;
    output.previewing = false;
    output.paused = false;
    // Drop the startup frame too, or the deleted theme returns after a restart.
    if let Ok(path) = state_path(app) {
        let _ = std::fs::remove_file(path);
    }
    crate::diagnostics::record(app, "playback.clear", "theme removed");
    Ok(())
}

pub fn end_preview(app: &tauri::AppHandle) -> Result<(), String> {
    let state = app.state::<AppState>();
    let output = state.playback.lock().map_err(|e| e.to_string())?;
    if !output.previewing { return Ok(()); }
    let pause = output.paused;
    drop(output);
    restore(app, pause)
}

pub fn startup(app: &tauri::AppHandle) -> Result<(), String> {
    let path = state_path(app)?;
    if !path.exists() { return Ok(()); }
    let applied: AppliedFrame = serde_json::from_slice(&std::fs::read(path).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
    validate_frame(&applied.rgba)?;
    crate::theme_store::load(app, &applied.theme_id)?;
    let state = app.state::<AppState>();
    state.playback.lock().map_err(|e| e.to_string())?.applied = Some(applied);
    restore(app, false)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn frame_contract_and_clear_are_exact() {
        assert!(validate_frame(&[]).is_err());
        assert!(validate_frame(&vec![0; FRAME_BYTES - 1]).is_err());
        let clear = black_frame();
        assert!(validate_frame(&clear).is_ok());
        assert!(clear.chunks_exact(4).all(|pixel| pixel == [0, 0, 0, 255]));
    }
}
