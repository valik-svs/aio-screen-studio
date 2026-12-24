//! Application settings: one small JSON file next to the themes, plus the
//! Windows autostart entry, which is the only setting that lives outside it.

use std::fs;
use std::path::PathBuf;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};

const SETTINGS_FILE: &str = "settings.json";
/// Marks a start made by Windows at logon. Only that one may go straight to the
/// tray: someone who opens the app by hand wants to see it.
pub const FROM_WINDOWS: &str = "--minimised";
const RUN_VALUE_NAME: &str = "AIO Screen Studio";

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
// A field added later must not reset the ones already stored.
#[serde(rename_all = "camelCase", default)]
pub struct Settings {
    pub autostart: bool,
    /// Only meaningful with autostart on; the UI nests it under that switch.
    pub start_minimised: bool,
    /// "ru" or "en".
    pub language: String,
    /// "light", "dark" or "system".
    pub appearance: String,
    pub device_auto_detect: bool,
    /// 0, 90, 180 or 270 degrees, for a panel mounted at an angle.
    pub display_rotation: u32,
    /// Panel backlight, 0-255. Kept here because the device forgets it: the
    /// daemon sets 255 on every connect, so without a stored value a dimmed
    /// panel came back at full brightness on the next run.
    pub brightness: u8,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            autostart: false,
            start_minimised: false,
            language: "en".into(),
            appearance: "system".into(),
            device_auto_detect: true,
            display_rotation: 0,
            brightness: 255,
        }
    }
}

impl Settings {
    /// Keeps stored values inside what the app understands, without complaining:
    /// a settings file is not worth an error dialog.
    fn sanitised(mut self) -> Self {
        if self.language != "ru" && self.language != "en" {
            self.language = "en".into();
        }
        if !matches!(self.appearance.as_str(), "light" | "dark" | "system") {
            self.appearance = "system".into();
        }
        if !self.autostart {
            self.start_minimised = false;
        }
        if !matches!(self.display_rotation, 0 | 90 | 180 | 270) {
            self.display_rotation = 0;
        }
        // A panel at zero looks broken rather than dim, so keep it visible.
        if self.brightness < 8 {
            self.brightness = 8;
        }
        self
    }
}

fn settings_path(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_data_dir()
        .map(|path| path.join(SETTINGS_FILE))
        .map_err(|error| format!("Cannot resolve the application data directory: {error}"))
}

pub fn load(app: &AppHandle) -> Settings {
    let Ok(path) = settings_path(app) else {
        return Settings::default();
    };
    let Ok(text) = fs::read_to_string(path) else {
        return Settings::default();
    };
    serde_json::from_str::<Settings>(&text)
        .map(Settings::sanitised)
        .unwrap_or_default()
}

pub fn save(app: &AppHandle, settings: Settings) -> Result<Settings, String> {
    let settings = settings.sanitised();
    let path = settings_path(app)?;
    let parent = path.parent().ok_or("Missing data directory")?;
    fs::create_dir_all(parent).map_err(|error| format!("Cannot create the data directory: {error}"))?;

    let bytes = serde_json::to_vec_pretty(&settings).map_err(|error| error.to_string())?;
    crate::theme_store::replace_file(&path, &bytes).map_err(|error| format!("Cannot write the settings: {error}"))?;

    // The registry entry has to follow the switch, or the setting would lie.
    if let Err(error) = apply_autostart(settings.autostart) {
        crate::diagnostics::record(app, "autostart.failed", &error);
        return Err(error);
    }
    crate::diagnostics::record(
        app,
        "settings.saved",
        &format!("autostart={} minimised={}", settings.autostart, settings.start_minimised),
    );
    Ok(settings)
}

/// Rewrites the startup entry when it is on: the app may have moved, and
/// versions before 0.2 left out `FROM_WINDOWS`.
pub fn refresh_autostart(app: &AppHandle) {
    if load(app).autostart {
        if let Err(error) = apply_autostart(true) {
            crate::diagnostics::record(app, "autostart.failed", &error);
        }
    }
}

#[cfg(target_os = "windows")]
fn apply_autostart(enabled: bool) -> Result<(), String> {
    use windows::core::{w, PCWSTR};
    use windows::Win32::System::Registry::{
        RegCloseKey, RegDeleteValueW, RegOpenKeyExW, RegSetValueExW, HKEY, HKEY_CURRENT_USER,
        KEY_SET_VALUE, REG_SZ,
    };

    let exe = std::env::current_exe().map_err(|error| format!("Cannot find the executable: {error}"))?;
    let command = format!("\"{}\" {FROM_WINDOWS}", exe.display());

    unsafe {
        let mut key = HKEY::default();
        let status = RegOpenKeyExW(
            HKEY_CURRENT_USER,
            w!("Software\\Microsoft\\Windows\\CurrentVersion\\Run"),
            Some(0),
            KEY_SET_VALUE,
            &mut key,
        );
        if status.is_err() {
            return Err("Cannot open the Windows startup list".into());
        }

        let name: Vec<u16> = RUN_VALUE_NAME.encode_utf16().chain(std::iter::once(0)).collect();
        let result = if enabled {
            let value: Vec<u16> = command.encode_utf16().chain(std::iter::once(0)).collect();
            let bytes = std::slice::from_raw_parts(value.as_ptr() as *const u8, value.len() * 2);
            RegSetValueExW(key, PCWSTR(name.as_ptr()), Some(0), REG_SZ, Some(bytes))
        } else {
            let status = RegDeleteValueW(key, PCWSTR(name.as_ptr()));
            // Deleting an entry that was never there is a success for us.
            if status.is_err() { windows::Win32::Foundation::WIN32_ERROR(0) } else { status }
        };
        let _ = RegCloseKey(key);

        if result.is_err() {
            return Err("Cannot update the Windows startup list".into());
        }
    }
    Ok(())
}

#[cfg(not(target_os = "windows"))]
fn apply_autostart(_enabled: bool) -> Result<(), String> {
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_missing_field_keeps_the_others() {
        let settings: Settings = serde_json::from_str(r#"{"language":"ru","brightness":90}"#).unwrap();
        assert_eq!((settings.language.as_str(), settings.brightness), ("ru", 90));
        assert!(settings.device_auto_detect);
    }

    #[test]
    fn unknown_values_fall_back_instead_of_failing() {
        let settings = Settings {
            autostart: false,
            start_minimised: true,
            language: "de".into(),
            appearance: "neon".into(),
            device_auto_detect: true,
            display_rotation: 45,
            brightness: 0,
        }
        .sanitised();

        assert_eq!(settings.language, "en");
        assert_eq!(settings.appearance, "system");
        assert_eq!(settings.display_rotation, 0);
        // A panel at zero reads as broken rather than dim.
        assert_eq!(settings.brightness, 8);
        // Start minimised only means something while autostart is on.
        assert!(!settings.start_minimised);
    }
}
