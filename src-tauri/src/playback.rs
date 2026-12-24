use std::sync::Mutex;
use serde::{Deserialize, Serialize};
use tauri::{Emitter, Manager};
use crate::client::PlayError;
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
    /// The daemon is drawing the applied theme by itself. While it is, the app
    /// sends no frames and its own render loop stands down.
    pub daemon: bool,
    /// The daemon could not be reached to draw the theme, so it is asked again.
    /// The window would be of no use meanwhile: its frames go to the daemon too.
    pub retry: bool,
    /// When a daemon died drawing, to tell a theme that kills it from bad luck.
    pub deaths: Vec<std::time::Instant>,
}

/// What the window needs to know about the panel: which theme is applied and
/// whether the daemon draws it, so it knows when to draw it itself.
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlaybackStatus {
    pub theme_id: Option<String>,
    pub daemon: bool,
    pub paused: bool,
}

pub fn status(playback: &PlaybackState) -> PlaybackStatus {
    PlaybackStatus {
        theme_id: playback.applied.as_ref().map(|frame| frame.theme_id.clone()),
        daemon: playback.daemon,
        paused: playback.paused,
    }
}

fn notify(app: &tauri::AppHandle, playback: &PlaybackState) {
    let _ = app.emit("playback-changed", status(playback));
    crate::window::sync(app, crate::window::needed(app, playback));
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

/// Has the daemon draw the applied theme. False when it cannot: a video it
/// cannot read, a daemon from before the player, or no panel. The caller
/// then sends the stored picture, and the window's own loop keeps it moving.
fn play_in_daemon(app: &tauri::AppHandle, state: &AppState, playback: &mut PlaybackState) -> bool {
    let Some(theme_id) = playback.applied.as_ref().map(|frame| frame.theme_id.clone()) else {
        playback.daemon = false;
        playback.retry = false;
        return false;
    };
    let settings = crate::settings::load(app);
    let played = crate::theme_store::theme_dir(app, &theme_id)
        .map_err(PlayError::Refused)
        .and_then(|dir| state.client.play_theme(&dir, &settings));
    playback.retry = matches!(played, Err(PlayError::Unreachable(_)));
    match played {
        Ok(()) => {
            // The daemon starts the encoder itself when none is running.
            playback.streaming = true;
            playback.daemon = true;
            crate::diagnostics::record(app, "daemon.play", &theme_id);
            true
        }
        Err(PlayError::Refused(error) | PlayError::Unreachable(error)) => {
            playback.daemon = false;
            crate::diagnostics::record(app, "daemon.play.fallback", &error);
            false
        }
    }
}

fn stop_daemon_player(state: &AppState, playback: &mut PlaybackState) {
    if playback.daemon {
        let _ = state.client.stop_theme();
        playback.daemon = false;
    }
}

pub fn apply(app: &tauri::AppHandle, theme_id: String, rgba: Vec<u8>) -> Result<(), String> {
    validate_frame(&rgba)?;
    crate::theme_store::load(app, &theme_id)?;
    let state = app.state::<AppState>();
    let mut output = state.playback.lock().map_err(|e| e.to_string())?;
    let applied = AppliedFrame { theme_id, rgba };
    let path = state_path(app)?;
    let bytes = serde_json::to_vec(&applied).map_err(|e| e.to_string())?;
    std::fs::create_dir_all(path.parent().ok_or("Missing data directory")?).map_err(|e| e.to_string())?;
    let previous = output.applied.replace(applied);
    if !play_in_daemon(app, &state, &mut output) {
        let rgba = output.applied.as_ref().map(|frame| frame.rgba.clone()).unwrap_or_default();
        if let Err(error) = send_locked(&state, &mut output, &rgba) {
            output.applied = previous;
            crate::diagnostics::record(app, "apply.failed", &error);
            notify(app, &output);
            return Err(error);
        }
    }
    if let Err(error) = crate::theme_store::replace_file(&path, &bytes) {
        notify(app, &output);
        return Err(format!("Theme is on the screen, but startup state could not be saved: {error}"));
    }
    output.previewing = false;
    output.paused = false;
    crate::diagnostics::record(app, "apply.ok", if output.daemon { "daemon draws it" } else { "frame sent" });
    notify(app, &output);
    Ok(())
}

pub fn preview(app: &tauri::AppHandle, rgba: Vec<u8>) -> Result<(), String> {
    validate_frame(&rgba)?;
    let state = app.state::<AppState>();
    // A frame still on its way after the window closed must not stop the
    // daemon again: the preview ended with the window.
    if state.window_closed.load(std::sync::atomic::Ordering::Relaxed) {
        return Ok(());
    }
    let mut output = state.playback.lock().map_err(|e| e.to_string())?;
    // The editor mirrors its own canvas; the daemon must not draw over it.
    let was_daemon = output.daemon;
    stop_daemon_player(&state, &mut output);
    send_locked(&state, &mut output, &rgba)?;
    output.previewing = true;
    if was_daemon {
        notify(app, &output);
    }
    Ok(())
}

/// Pushes one frame of the applied theme drawn by the window.
///
/// Only for a theme the daemon cannot draw itself: while it does, this is a
/// no-op, and so it is while the editor mirrors or the tray has paused.
pub fn keep_alive(app: &tauri::AppHandle, rgba: Vec<u8>) -> Result<(), String> {
    validate_frame(&rgba)?;
    let state = app.state::<AppState>();
    let mut output = state.playback.lock().map_err(|e| e.to_string())?;
    if output.daemon || output.previewing || output.paused {
        return Ok(());
    }
    send_locked(&state, &mut output, &rgba)
}

pub fn restore(app: &tauri::AppHandle, pause: bool) -> Result<(), String> {
    crate::diagnostics::record(app, if pause { "playback.pause" } else { "playback.play" }, "tray");
    let state = app.state::<AppState>();
    let mut output = state.playback.lock().map_err(|e| e.to_string())?;
    let drawn_by_daemon = !pause && play_in_daemon(app, &state, &mut output);
    if !drawn_by_daemon {
        stop_daemon_player(&state, &mut output);
        let rgba = if pause { black_frame() } else { output.applied.as_ref().map(|frame| frame.rgba.clone()).unwrap_or_else(black_frame) };
        if let Err(error) = send_locked(&state, &mut output, &rgba) {
            notify(app, &output);
            return Err(error);
        }
    }
    output.previewing = false;
    output.paused = pause;
    notify(app, &output);
    Ok(())
}

/// Restarts the daemon's drawing when what it draws has changed on disk or
/// the display rotation changed. Nothing happens while the editor mirrors, the
/// tray has paused, or the theme is another one.
pub fn replay(app: &tauri::AppHandle, theme_id: Option<&str>) -> Result<(), String> {
    let state = app.state::<AppState>();
    let mut output = state.playback.lock().map_err(|e| e.to_string())?;
    let same = match theme_id {
        Some(id) => output.applied.as_ref().is_some_and(|frame| frame.theme_id == id),
        None => true,
    };
    if !output.daemon || output.previewing || output.paused || !same {
        return Ok(());
    }
    play_in_daemon(app, &state, &mut output);
    notify(app, &output);
    Ok(())
}

/// The window has prepared what the daemon could not read in the applied theme.
pub fn hand_to_daemon(app: &tauri::AppHandle, theme_id: &str) -> Result<(), String> {
    let state = app.state::<AppState>();
    let mut output = state.playback.lock().map_err(|e| e.to_string())?;
    let applied = output.applied.as_ref().is_some_and(|frame| frame.theme_id == theme_id);
    // After a preview or a pause the daemon is asked anyway. One that this theme
    // keeps ending is not asked again.
    if !applied || output.daemon || output.previewing || output.paused || output.deaths.len() >= DEATHS {
        return Ok(());
    }
    play_in_daemon(app, &state, &mut output);
    notify(app, &output);
    Ok(())
}

/// Themes that ended the daemon this often within `DEATHS_WITHIN` are left to the window.
const DEATHS: usize = 3;
const DEATHS_WITHIN: std::time::Duration = std::time::Duration::from_secs(300);

/// Puts the applied theme back when the daemon is not drawing it: a new one
/// after a crash (`replaced`), or one that could not be reached before.
pub fn recover(app: &tauri::AppHandle, replaced: bool) {
    let state = app.state::<AppState>();
    let Ok(mut output) = state.playback.lock() else { return };
    if replaced {
        // The new daemon has no stream, and frames sent without one are lost.
        output.streaming = false;
        output.deaths.retain(|at| at.elapsed() < DEATHS_WITHIN);
        output.deaths.push(std::time::Instant::now());
        if output.paused {
            let _ = send_locked(&state, &mut output, &black_frame());
        }
    }
    let Some(theme_id) = output.applied.as_ref().map(|frame| frame.theme_id.clone()) else { return };
    if output.paused || output.previewing || !(output.daemon || output.retry) {
        return;
    }
    // Asked with the lock held, so a theme applied just now is not mistaken for a lost one.
    let Ok(info) = state.client.info() else { return };
    if info.get("playing").and_then(|id| id.as_str()) == Some(theme_id.as_str()) {
        if output.retry {
            // Accepted after all, only too late for the answer.
            output.retry = false;
            output.daemon = true;
            output.streaming = true;
            notify(app, &output);
        }
        return;
    }
    if replaced && output.deaths.len() >= DEATHS {
        crate::diagnostics::record(app, "daemon.gave_up", &theme_id);
        output.daemon = false;
        output.retry = false;
    } else {
        crate::diagnostics::record(app, "daemon.recover", &theme_id);
        play_in_daemon(app, &state, &mut output);
    }
    notify(app, &output);
}

/// Blanks the panel and forgets what was applied.
///
/// Deleting the applied theme used to clear only the app's own state, so the
/// panel kept displaying a picture belonging to a theme that no longer exists,
/// and the saved startup frame brought it back on the next run.
pub fn clear(app: &tauri::AppHandle) -> Result<(), String> {
    let state = app.state::<AppState>();
    let mut output = state.playback.lock().map_err(|e| e.to_string())?;
    stop_daemon_player(&state, &mut output);
    send_locked(&state, &mut output, &black_frame())?;
    output.applied = None;
    output.retry = false;
    output.previewing = false;
    output.paused = false;
    // Drop the startup frame too, or the deleted theme returns after a restart.
    if let Ok(path) = state_path(app) {
        let _ = std::fs::remove_file(path);
    }
    crate::diagnostics::record(app, "playback.clear", "theme removed");
    notify(app, &output);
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
