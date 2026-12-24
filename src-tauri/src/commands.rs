//! Tauri command layer: thin client to the daemon (device/stream/telemetry).
//! The Tauri process holds no hardware state — every command forwards to the
//! daemon over the local socket and returns the JSON response.

use tauri::ipc::{InvokeBody, Request};
use tauri::{Manager, State};

use crate::client::DaemonClient;
use crate::{theme_archive, theme_store};

#[derive(Default)]
pub struct AppState {
    pub client: DaemonClient,
    pub playback: crate::playback::Playback,
    pub audio: crate::audio::AudioCapture,
    /// The editor holds changes that are not saved: closing asks first.
    pub unsaved_work: std::sync::atomic::AtomicBool,
    /// The window was closed to the tray. The live preview belongs to an open
    /// editor, so frames for it are dropped until the window is shown again.
    pub window_closed: std::sync::atomic::AtomicBool,
}

/// The window reports unsaved edits, so closing it to the tray keeps them.
#[tauri::command]
pub fn set_unsaved_work(app: tauri::AppHandle, unsaved: bool) {
    app.state::<AppState>().unsaved_work.store(unsaved, std::sync::atomic::Ordering::Relaxed);
}

/// Whether the main window is on screen: a page loaded in a hidden one cannot
/// tell by itself.
#[tauri::command]
pub fn main_window_shown(window: tauri::WebviewWindow) -> bool {
    window.is_visible().unwrap_or(true)
}

/// Closes the window to the tray after the user chose to drop unsaved edits.
#[tauri::command]
pub fn close_main_window(app: tauri::AppHandle) {
    app.state::<AppState>().unsaved_work.store(false, std::sync::atomic::Ordering::Relaxed);
    crate::window::close_to_tray(&app);
}

/// Exit from the tray, once the user chose to drop unsaved edits.
#[tauri::command]
pub fn quit_app(app: tauri::AppHandle) {
    app.exit(0);
}

#[tauri::command]
pub async fn apply_theme_frame(app: tauri::AppHandle, id: String, rgba: Vec<u8>) -> Result<(), String> {
    let work_app = app.clone();
    let result = tauri::async_runtime::spawn_blocking(move || crate::playback::apply(&work_app, id, rgba))
        .await
        .map_err(|e| e.to_string())?;
    if result.is_ok() {
        if let Err(error) = crate::refresh_tray_menu(&app) { eprintln!("Tray label: {error}"); }
    }
    result
}

#[tauri::command]
pub async fn preview_theme_frame(app: tauri::AppHandle, rgba: Vec<u8>) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || crate::playback::preview(&app, rgba)).await.map_err(|e| e.to_string())?
}

/// Same as `preview_theme_frame`, but the frame arrives as the raw request body.
/// Animated media pushes ~12 frames a second, and a 409,600-byte JSON array per
/// frame is far too heavy for that.
#[tauri::command]
pub async fn preview_theme_frame_raw(app: tauri::AppHandle, request: Request<'_>) -> Result<(), String> {
    let InvokeBody::Raw(bytes) = request.body() else {
        return Err("Expected the frame as a raw request body".into());
    };
    // Off the main thread, like preview_theme_frame beside it. As a plain `fn`
    // this ran on the UI thread, so every live frame blocked the editor while
    // it took the playback lock and wrote 409,600 bytes to the daemon - and on
    // the frame that starts the stream it also slept 150 ms there.
    let bytes = bytes.clone();
    tauri::async_runtime::spawn_blocking(move || crate::playback::preview(&app, bytes))
        .await
        .map_err(|e| e.to_string())?
}

/// One frame of the applied theme, as a raw body. Keeps an animated applied
/// theme moving while the editor is not the one feeding the panel.
#[tauri::command]
pub async fn applied_theme_frame_raw(app: tauri::AppHandle, request: Request<'_>) -> Result<(), String> {
    let InvokeBody::Raw(bytes) = request.body() else {
        return Err("Expected the frame as a raw request body".into());
    };
    let bytes = bytes.clone();
    tauri::async_runtime::spawn_blocking(move || crate::playback::keep_alive(&app, bytes))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn end_theme_preview(app: tauri::AppHandle) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || crate::playback::end_preview(&app)).await.map_err(|e| e.to_string())?
}

/// Blanks the panel, e.g. after the applied theme was deleted.
#[tauri::command]
pub async fn clear_screen(app: tauri::AppHandle) -> Result<(), String> {
    let work_app = app.clone();
    let result = tauri::async_runtime::spawn_blocking(move || crate::playback::clear(&work_app))
        .await
        .map_err(|e| e.to_string())?;
    if result.is_ok() {
        if let Err(error) = crate::refresh_tray_menu(&app) { eprintln!("Tray label: {error}"); }
    }
    result
}

#[tauri::command]
pub fn applied_theme_id(state: State<AppState>) -> Option<String> {
    state.playback.lock().ok()?.applied.as_ref().map(|frame| frame.theme_id.clone())
}

/// The applied theme and whether the daemon draws it. Changes after this are
/// announced with the `playback-changed` event.
#[tauri::command]
pub fn playback_status(state: State<AppState>) -> Result<crate::playback::PlaybackStatus, String> {
    let playback = state.playback.lock().map_err(|e| e.to_string())?;
    Ok(crate::playback::status(&playback))
}

/// The fonts added in the settings.
#[tauri::command]
pub fn list_fonts(app: tauri::AppHandle) -> Result<Vec<crate::fonts::UserFont>, String> {
    crate::fonts::list(&app)
}

/// The font families installed in Windows. The first call reads every font
/// file, so it runs off the main thread.
#[tauri::command]
pub async fn list_installed_fonts() -> Result<Vec<String>, String> {
    tauri::async_runtime::spawn_blocking(crate::fonts::installed_families)
        .await
        .map_err(|error| error.to_string())
}

/// Copies a font file into the app's fonts folder; the daemon reloads its fonts.
#[tauri::command]
pub fn import_font(app: tauri::AppHandle, name: String, bytes: Vec<u8>) -> Result<crate::fonts::UserFont, String> {
    let font = crate::fonts::import(&app, &name, &bytes)?;
    replay_in_background(&app, None);
    Ok(font)
}

/// One font's bytes, raw, for the window to register it.
#[tauri::command]
pub fn read_font(app: tauri::AppHandle, file: String) -> Result<tauri::ipc::Response, String> {
    crate::fonts::read(&app, &file).map(tauri::ipc::Response::new)
}

#[tauri::command]
pub fn remove_font(app: tauri::AppHandle, file: String) -> Result<(), String> {
    crate::fonts::remove(&app, &file)?;
    replay_in_background(&app, None);
    Ok(())
}

/// Lets the daemon pick up a change to what it is drawing, off the caller's thread.
fn replay_in_background(app: &tauri::AppHandle, theme_id: Option<String>) {
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        if let Err(error) = crate::playback::replay(&app, theme_id.as_deref()) {
            eprintln!("Replay: {error}");
        }
    });
}

/// Best-effort: end the daemon, which releases the device, on app exit.
pub fn cleanup_on_exit(state: &AppState) {
    state.client.close();
}

#[tauri::command(async)]
pub fn detect(state: State<AppState>) -> Result<Option<String>, String> {
    let info = state.client.info()?;
    Ok(info.get("port").and_then(|p| p.as_str()).map(String::from))
}

#[tauri::command(async)]
pub fn connect(state: State<AppState>, port: Option<String>) -> Result<serde_json::Value, String> {
    state.client.connect_device(port.as_deref())
}

#[tauri::command(async)]
pub fn disconnect(state: State<AppState>) -> Result<(), String> {
    state.client.disconnect().map(|_| ())
}

#[tauri::command]
pub async fn info(app: tauri::AppHandle) -> Result<serde_json::Value, String> {
    // Socket waits and daemon startup must not block the desktop event loop.
    tauri::async_runtime::spawn_blocking(move || app.state::<AppState>().client.info())
        .await
        .map_err(|error| error.to_string())?
}

#[tauri::command(async)]
pub fn set_brightness(state: State<AppState>, value: u8) -> Result<u8, String> {
    state.client.set_brightness(value)
}

#[tauri::command(async)]
pub fn start_stream(state: State<AppState>, fps: u32, bitrate: u32) -> Result<(), String> {
    state.client.start_stream(fps, bitrate)
}

#[tauri::command(async)]
pub fn stop_stream(state: State<AppState>) -> Result<(), String> {
    state.client.stop_stream()
}

/// Feed one RGBA8 frame (SIZE*SIZE*4 bytes) to the daemon. The frame arrives as
/// the raw request body (a `Uint8Array` passed positionally from JS).
#[tauri::command]
pub fn stream_frame(state: State<AppState>, request: Request) -> Result<(), String> {
    if let InvokeBody::Raw(bytes) = request.body() {
        state.client.frame(bytes)?;
    }
    Ok(())
}

#[tauri::command(async)]
pub fn force_keyframe(state: State<AppState>) -> Result<(), String> {
    state.client.force_keyframe()
}

/// Stop the daemon service entirely (releases the device and exits).
#[tauri::command(async)]
pub fn stop_daemon(state: State<AppState>) -> Result<(), String> {
    state.client.shutdown_daemon()
}

/// The window is about to send a video of a theme that the daemon cannot read.
#[tauri::command(async)]
pub fn begin_video_copy(
    app: tauri::AppHandle,
    state: State<AppState>,
    theme_id: String,
    layer_id: String,
    width: u32,
    height: u32,
) -> Result<serde_json::Value, String> {
    state.client.begin_video(&theme_store::theme_dir(&app, &theme_id)?, &layer_id, width, height)
}

#[tauri::command(async)]
pub fn add_video_frame(state: State<AppState>, request: Request<'_>) -> Result<(), String> {
    state.client.video_frame(raw_body(&request)?)
}

#[tauri::command(async)]
pub fn finish_video_copy(state: State<AppState>, id: u32, duration: f64) -> Result<(), String> {
    state.client.end_video(id, duration)
}

/// Lets the daemon try again to draw the applied theme by itself.
#[tauri::command(async)]
pub fn hand_to_daemon(app: tauri::AppHandle, theme_id: String) -> Result<(), String> {
    crate::playback::hand_to_daemon(&app, &theme_id)
}

/// Recent diagnostic events, oldest first. Support material, not telemetry:
/// nothing leaves the machine unless the person sends the file themselves.
#[tauri::command]
pub fn read_diagnostics(app: tauri::AppHandle, lines: Option<usize>) -> Vec<String> {
    crate::diagnostics::read(&app, lines.unwrap_or(200).min(2000))
}

/// Read the saved application settings, or sensible defaults on a fresh install.
#[tauri::command]
pub fn get_settings(app: tauri::AppHandle) -> crate::settings::Settings {
    crate::settings::load(&app)
}

/// Save the settings and keep the Windows startup entry in step with them.
#[tauri::command]
pub fn save_settings(
    app: tauri::AppHandle,
    settings: crate::settings::Settings,
) -> Result<crate::settings::Settings, String> {
    let before = crate::settings::load(&app);
    let saved = crate::settings::save(&app, settings)?;
    if let Err(error) = crate::refresh_tray_menu(&app) { eprintln!("Tray language: {error}"); }
    // Both change what the daemon draws: the picture's turn and the names of
    // days and months in text.
    if saved.display_rotation != before.display_rotation || saved.language != before.language {
        replay_in_background(&app, None);
    }
    Ok(saved)
}

/// The rectangle covering every monitor, so a region can be picked anywhere.
#[tauri::command]
pub fn screen_bounds() -> crate::capture::ScreenBounds {
    crate::capture::screen_bounds()
}

/// Hide the editor before taking a picker still, so it never selects itself.
#[tauri::command]
pub async fn begin_region_picker(app: tauri::AppHandle) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || crate::region_picker::begin(&app))
        .await
        .map_err(|error| error.to_string())?
}

#[tauri::command]
pub fn show_region_picker(app: tauri::AppHandle) -> Result<(), String> {
    crate::region_picker::show(&app)
}

#[tauri::command]
pub fn end_region_picker(app: tauri::AppHandle) -> Result<(), String> {
    crate::region_picker::end(&app)
}

/// Open, visible windows the capture layer can mirror.
#[tauri::command(async)]
pub fn list_capture_windows() -> Vec<crate::capture::WindowInfo> {
    crate::capture::list_windows()
}

/// One captured frame. The pixels come back as a raw response body: a JSON
/// array of a few hundred thousand numbers per frame would never keep up.
///
/// Off the main thread: a hidden window asks up to thirty times a second.
#[tauri::command(async)]
pub fn capture_source_frame(
    request: crate::capture::CaptureRequest,
) -> Result<tauri::ipc::Response, String> {
    let Some(frame) = crate::capture::capture(&request)? else {
        return Ok(tauri::ipc::Response::new(Vec::new()));
    };
    // Two little-endian u32 of size, then RGBA rows. Empty: keep the last one.
    let mut payload = Vec::with_capacity(frame.rgba.len() + 8);
    payload.extend_from_slice(&frame.width.to_le_bytes());
    payload.extend_from_slice(&frame.height.to_le_bytes());
    payload.extend_from_slice(&frame.rgba);
    Ok(tauri::ipc::Response::new(payload))
}

/// System audio level for audio-reactive layers. The first call starts the
/// capture thread; later calls just read the newest values.
#[tauri::command]
pub fn get_audio_level(state: State<AppState>) -> crate::audio::AudioLevel {
    state.audio.ensure_started()
}

/// Fetch the daemon's aggregated telemetry snapshot (real CPU/GPU values).
#[tauri::command(async)]
pub fn get_telemetry(state: State<AppState>, gpu: bool) -> Result<serde_json::Value, String> {
    state.client.get_telemetry(gpu)
}

/// Push the metric -> source mapping the frontend configured.
#[tauri::command(async)]
pub fn set_telemetry_config(
    state: State<AppState>,
    config: serde_json::Value,
) -> Result<(), String> {
    state.client.set_telemetry_config(&config)
}

/// List locally saved editable themes. This never contacts the LCD daemon.
#[tauri::command(async)]
pub fn list_themes(app: tauri::AppHandle) -> Result<Vec<theme_store::ThemeSummary>, String> {
    theme_store::list(&app)
}

/// Create one empty ThemeDocument v1 in the application's user-data directory.
/// This creates no layers, assets, LCD stream or daemon activity.
#[tauri::command]
pub fn create_empty_theme(
    app: tauri::AppHandle,
    name: Option<String>,
) -> Result<theme_store::ThemeDocument, String> {
    theme_store::create_empty(&app, name)
}

/// Load one locally saved ThemeDocument v1. This is strictly read-only and
/// never contacts the LCD daemon.
#[tauri::command(async)]
pub fn load_theme(app: tauri::AppHandle, id: String) -> Result<theme_store::ThemeDocument, String> {
    theme_store::load(&app, &id)
}

/// Atomically replace one existing local ThemeDocument v1. When the daemon is
/// drawing this very theme it reloads it, so the panel shows what was saved.
#[tauri::command(async)]
pub fn save_theme(
    app: tauri::AppHandle,
    document: theme_store::ThemeDocument,
) -> Result<theme_store::ThemeDocument, String> {
    let saved = theme_store::save(&app, document)?;
    replay_in_background(&app, Some(saved.id.clone()));
    Ok(saved)
}

/// Duplicate one existing local theme into a new UUID directory. The daemon is
/// not contacted and no LCD stream is changed.
#[tauri::command]
pub fn duplicate_theme(
    app: tauri::AppHandle,
    id: String,
    name: Option<String>,
) -> Result<theme_store::ThemeDocument, String> {
    theme_store::duplicate(&app, &id, name)
}

/// Permanently delete one local theme after a frontend confirmation dialog.
/// The caller must pass confirmed: true only after the user explicitly agrees.
#[tauri::command]
pub fn delete_theme(app: tauri::AppHandle, id: String, confirmed: bool) -> Result<(), String> {
    theme_store::delete(&app, &id, confirmed)
}

/// Save one theme with its media as an `.aiotheme` file the user picks. Returns
/// the file's name, or null when the dialog was cancelled.
#[tauri::command]
pub async fn export_theme(
    window: tauri::WebviewWindow,
    id: String,
    file_type: String,
) -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let app = window.app_handle();
        let suggested = theme_archive::suggested_file_name(app, &id)?;
        let picked = rfd::FileDialog::new()
            .set_parent(&window)
            .add_filter(file_type, &[theme_archive::FILE_EXTENSION])
            .set_file_name(suggested)
            .save_file();
        let Some(path) = picked else { return Ok(None) };
        theme_archive::export(app, &id, &path)?;
        Ok(Some(path.file_name().unwrap_or_default().to_string_lossy().into_owned()))
    })
    .await
    .map_err(|error| error.to_string())?
}

/// Add a theme from an `.aiotheme` file the user picks, always as a new theme.
/// Returns null when the dialog was cancelled.
#[tauri::command]
pub async fn import_theme(
    window: tauri::WebviewWindow,
    file_type: String,
) -> Result<Option<theme_archive::ImportedTheme>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let picked = rfd::FileDialog::new()
            .set_parent(&window)
            .add_filter(file_type, &[theme_archive::FILE_EXTENSION])
            .pick_file();
        let Some(path) = picked else { return Ok(None) };
        theme_archive::import(window.app_handle(), &path).map(Some)
    })
    .await
    .map_err(|error| error.to_string())?
}

/// Save an imported media asset directly into the theme's local storage directory.
#[tauri::command(async)]
pub fn save_theme_asset(app: tauri::AppHandle, request: Request<'_>) -> Result<theme_store::ThemeAsset, String> {
    let header = |name| header(&request, name);
    theme_store::save_asset(&app, header("theme-id")?, header("asset-id")?, header("kind")?, header("ext")?, raw_body(&request)?)
}

/// A file from the window travels as the raw body of a request, and what it is
/// in headers: as a list of numbers it takes several times the memory.
fn raw_body<'a>(request: &'a Request<'_>) -> Result<&'a [u8], String> {
    match request.body() {
        InvokeBody::Raw(bytes) => Ok(bytes),
        _ => Err("Expected a raw request body".into()),
    }
}

fn header<'a>(request: &'a Request<'_>, name: &str) -> Result<&'a str, String> {
    let value = request.headers().get(name).ok_or_else(|| format!("Missing {name}"))?;
    value.to_str().map_err(|e| format!("{name}: {e}"))
}

/// A cached picture of a layer that cannot change, raw; empty when there is none.
#[tauri::command(async)]
pub fn read_baked_layer(
    app: tauri::AppHandle,
    theme_id: String,
    key: String,
) -> Result<tauri::ipc::Response, String> {
    theme_store::read_bake(&app, &theme_id, &key).map(|picture| tauri::ipc::Response::new(picture.unwrap_or_default()))
}

/// Stores a baked layer, dropping whatever was cached for that layer before.
#[tauri::command(async)]
pub fn write_baked_layer(app: tauri::AppHandle, request: Request<'_>) -> Result<(), String> {
    let header = |name| header(&request, name);
    theme_store::write_bake(&app, header("theme-id")?, header("layer-id")?, header("key")?, raw_body(&request)?)
}

/// Throws away every cached layer picture for a theme.
#[tauri::command(async)]
pub fn clear_baked_layers(app: tauri::AppHandle, theme_id: String) -> Result<(), String> {
    theme_store::clear_bakes(&app, &theme_id)
}

/// Read an asset file, raw, from the theme's local storage directory.
#[tauri::command(async)]
pub fn read_theme_asset(
    app: tauri::AppHandle,
    theme_id: String,
    asset_path: String,
) -> Result<tauri::ipc::Response, String> {
    theme_store::read_asset(&app, &theme_id, &asset_path).map(tauri::ipc::Response::new)
}
