mod client;
#[path = "../../daemon/src/audio.rs"]
mod audio;
mod capture;
mod commands;
mod daemon_process;
mod diagnostics;
mod fonts;
mod theme_archive;
mod theme_store;
mod playback;
mod region_picker;
mod settings;
mod supervisor;
mod window;

use tauri::{
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    Emitter, Manager,
};

struct TrayMenuItems {
    open: MenuItem<tauri::Wry>,
    playback: MenuItem<tauri::Wry>,
    exit: MenuItem<tauri::Wry>,
}

fn tray_labels(language: &str, paused: bool) -> (&'static str, &'static str, &'static str) {
    if language == "ru" {
        ("Открыть AIO Screen Studio", if paused { "Продолжить" } else { "Пауза" }, "Выход")
    } else {
        ("Open AIO Screen Studio", if paused { "Play" } else { "Pause" }, "Exit")
    }
}

#[cfg(test)]
mod tray_tests {
    use super::tray_labels;

    #[test]
    fn labels_match_language_and_playback_action() {
        assert_eq!(tray_labels("ru", false), ("Открыть AIO Screen Studio", "Пауза", "Выход"));
        assert_eq!(tray_labels("ru", true).1, "Продолжить");
        assert_eq!(tray_labels("en", false), ("Open AIO Screen Studio", "Pause", "Exit"));
        assert_eq!(tray_labels("en", true).1, "Play");
    }
}

pub(crate) fn refresh_tray_menu(app: &tauri::AppHandle) -> Result<(), String> {
    let Some(items) = app.try_state::<TrayMenuItems>() else { return Ok(()); };
    let paused = app.state::<commands::AppState>()
        .playback
        .lock()
        .map_err(|error| error.to_string())?
        .paused;
    let language = settings::load(app).language;
    let (open, playback, exit) = tray_labels(&language, paused);
    items.open.set_text(open).map_err(|error| error.to_string())?;
    items.playback.set_text(playback).map_err(|error| error.to_string())?;
    items.exit.set_text(exit).map_err(|error| error.to_string())?;
    Ok(())
}

fn show_main(app: &tauri::AppHandle) {
    window::show(app);
}

pub fn run() {
    let builder = tauri::Builder::default();
    // First of all plugins: a second copy must end before it does anything. Two
    // would both feed the panel, and either one's Exit would blank it.
    #[cfg(windows)]
    let builder = builder.plugin(tauri_plugin_single_instance::init(|app, args, _| {
        if !args.iter().any(|arg| arg == settings::FROM_WINDOWS) {
            show_main(app);
        }
    }));
    let app = builder
        .manage(commands::AppState::default())
        .manage(region_picker::PickerWindowState::default())
        .invoke_handler(tauri::generate_handler![
            commands::detect,
            commands::connect,
            commands::disconnect,
            commands::info,
            commands::set_brightness,
            commands::start_stream,
            commands::stop_stream,
            commands::stream_frame,
            commands::force_keyframe,
            commands::stop_daemon,
            commands::begin_video_copy,
            commands::add_video_frame,
            commands::finish_video_copy,
            commands::hand_to_daemon,
            commands::get_telemetry,
            commands::get_audio_level,
            commands::list_capture_windows,
            commands::screen_bounds,
            commands::begin_region_picker,
            commands::show_region_picker,
            commands::end_region_picker,
            commands::capture_source_frame,
            commands::get_settings,
            commands::read_diagnostics,
            commands::save_settings,
            commands::set_telemetry_config,
            commands::list_themes,
            commands::create_empty_theme,
            commands::load_theme,
            commands::save_theme,
            commands::duplicate_theme,
            commands::delete_theme,
            commands::export_theme,
            commands::import_theme,
            commands::apply_theme_frame,
            commands::preview_theme_frame,
            commands::preview_theme_frame_raw,
            commands::applied_theme_frame_raw,
            commands::end_theme_preview,
            commands::applied_theme_id,
            commands::playback_status,
            commands::list_fonts,
            commands::list_installed_fonts,
            commands::import_font,
            commands::read_font,
            commands::remove_font,
            commands::set_unsaved_work,
            commands::main_window_shown,
            commands::close_main_window,
            commands::quit_app,
            commands::clear_screen,
            commands::save_theme_asset,
            commands::read_theme_asset,
            commands::read_baked_layer,
            commands::write_baked_layer,
            commands::clear_baked_layers,
        ])
        .setup(|app| {
            let language = settings::load(app.handle()).language;
            let (open_label, playback_label, exit_label) = tray_labels(&language, false);
            let show = MenuItem::with_id(app, "show", open_label, true, None::<&str>)?;
            let quit = MenuItem::with_id(app, "quit", exit_label, true, None::<&str>)?;
            let playback_toggle =
                MenuItem::with_id(app, "playback", playback_label, true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&show, &playback_toggle, &quit])?;
            app.manage(TrayMenuItems { open: show.clone(), playback: playback_toggle.clone(), exit: quit.clone() });

            TrayIconBuilder::new()
                .icon(tauri::include_image!("icons/32x32.png"))
                .tooltip("AIO Screen Studio")
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_menu_event(move |app, event| match event.id.as_ref() {
                    "show" => show_main(app),
                    "quit" => {
                        if window::has_unsaved_work(app) {
                            show_main(app);
                            let _ = app.emit("main-close-requested", "quit");
                        } else {
                            app.exit(0);
                        }
                    }
                    "playback" => {
                        let app = app.clone();
                        tauri::async_runtime::spawn_blocking(move || {
                            let paused = app
                                .state::<commands::AppState>()
                                .playback
                                .lock()
                                .map(|state| state.paused)
                                .unwrap_or(false);
                            let pause = !paused;
                            match playback::restore(&app, pause) {
                                Ok(()) => {
                                    if let Err(error) = refresh_tray_menu(&app) {
                                        eprintln!("Tray label: {error}");
                                    }
                                }
                                Err(error) => eprintln!("Playback: {error}"),
                            }
                        });
                    }
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    // Right-click belongs to the native context menu; it must
                    // not bring the main window over that menu.
                    if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = event {
                        show_main(tray.app_handle());
                    }
                })
                .build(app)?;
            diagnostics::record(app.handle(), "app.start", env!("CARGO_PKG_VERSION"));

            let show_for_test = cfg!(debug_assertions);
            settings::refresh_autostart(app.handle());
            let from_windows = std::env::args().any(|arg| arg == settings::FROM_WINDOWS);
            if from_windows && settings::load(app.handle()).start_minimised && !show_for_test {
                if let Some(window) = app.get_webview_window("main") {
                    let _ = window.hide();
                    let _ = window.emit("main-window-closed", ());
                }
            }

            if let Ok(directory) = app.path().app_data_dir() {
                let _ = std::fs::create_dir_all(&directory);
                app.state::<commands::AppState>().client.process.log_to(directory);
            }
            supervisor::start(app.handle());

            let handle = app.handle().clone();
            tauri::async_runtime::spawn_blocking(move || {
                if let Err(error) = playback::startup(&handle) { eprintln!("Startup playback: {error}"); }
                // Started minimised to the tray with the daemon drawing: the
                // window has nothing to do from the first second.
                window::sync_now(&handle);
            });
            Ok(())
        })
        .on_window_event(|window, event| {
            // Close button minimizes to tray; Quit (tray menu) is the real exit.
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                if region_picker::active(window.app_handle()) {
                    let _ = region_picker::end(window.app_handle());
                    let _ = window.emit("region-picker-cancelled", ());
                    api.prevent_close();
                    return;
                }
                api.prevent_close();
                if window::has_unsaved_work(window.app_handle()) {
                    // The editor asks first; it closes the window itself once
                    // the user agrees to lose the changes.
                    let _ = window.emit("main-close-requested", "close");
                    return;
                }
                window::close_to_tray(window.app_handle());
            }
        })
        .build(tauri::generate_context!())
        .expect("error while building tauri application");

    app.run(|app_handle, event| {
        // Closing the last window is not quitting: the app lives in the tray,
        // and the window comes back from there. Exit in the tray passes a code.
        if let tauri::RunEvent::ExitRequested { code: None, api, .. } = &event {
            api.prevent_exit();
            return;
        }
        if let tauri::RunEvent::Exit = event {
            if let Some(state) = app_handle.try_state::<commands::AppState>() {
                commands::cleanup_on_exit(&state);
            }
        }
    });
}
