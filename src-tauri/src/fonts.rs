//! Fonts the user adds in the settings.
//!
//! Each one is a file copied into `<app data>/fonts`. The window registers it
//! under the family name read here, and the daemon loads the same folder into
//! fontdb, which finds it by that same name. A theme names the family only, so
//! one that names a removed font falls back like any missing font.

use std::fs;
use std::path::PathBuf;

use serde::Serialize;
use tauri::{AppHandle, Manager};

const FONTS_DIRECTORY: &str = "fonts";
const MAX_FONT_BYTES: usize = 32 * 1024 * 1024;

#[derive(Clone, Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct UserFont {
    /// What a theme stores as its font family, and how both renderers find it.
    pub family: String,
    /// The file in the fonts folder, which is also how it is removed.
    pub file: String,
    /// The face's own weight and slant, so several files of one family each
    /// answer the bold and italic they are.
    pub weight: u16,
    pub italic: bool,
}

fn fonts_dir(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_data_dir()
        .map(|path| path.join(FONTS_DIRECTORY))
        .map_err(|error| format!("Cannot resolve the application data directory: {error}"))
}

/// The family name as fontdb takes it: the typographic family when the font
/// has one, else the plain family; English first.
fn describe(bytes: &[u8]) -> Option<(String, u16, bool)> {
    let face = ttf_parser::Face::parse(bytes, 0).ok()?;
    let name_of = |id: u16| {
        let names: Vec<_> = face.names().into_iter().filter(|n| n.name_id == id).collect();
        names
            .iter()
            .filter(|n| n.language() == ttf_parser::Language::English_UnitedStates)
            .chain(names.iter())
            .find_map(|n| n.to_string())
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
    };
    let family = name_of(ttf_parser::name_id::TYPOGRAPHIC_FAMILY).or_else(|| name_of(ttf_parser::name_id::FAMILY))?;
    Some((family, face.weight().to_number(), face.is_italic() || face.is_oblique()))
}

fn is_font_file(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    lower.ends_with(".ttf") || lower.ends_with(".otf")
}

/// A file name that is safe on disk and keeps the original's look.
fn safe_name(original: &str) -> String {
    let cleaned: String = original
        .chars()
        .map(|c| if c.is_alphanumeric() || matches!(c, '-' | '_' | '.' | ' ') { c } else { '_' })
        .collect();
    let trimmed = cleaned.trim().trim_start_matches('.');
    if trimmed.is_empty() { "font.ttf".into() } else { trimmed.to_string() }
}

/// Every family installed in Windows, for this user or for all, found the way
/// the daemon's fontdb finds them, so a family picked here is one it draws.
/// Read once: a font installed while the app runs shows after a restart.
pub fn installed_families() -> Vec<String> {
    static FAMILIES: std::sync::OnceLock<Vec<String>> = std::sync::OnceLock::new();
    FAMILIES
        .get_or_init(|| {
            let mut db = fontdb::Database::new();
            db.load_system_fonts();
            let mut families: Vec<String> = db
                .faces()
                .filter_map(|face| face.families.first().map(|(name, _)| name.trim().to_string()))
                .filter(|name| !name.is_empty() && !name.starts_with('@'))
                .collect();
            families.sort_by_key(|name| name.to_lowercase());
            families.dedup_by(|a, b| a.eq_ignore_ascii_case(b));
            families
        })
        .clone()
}

pub fn list(app: &AppHandle) -> Result<Vec<UserFont>, String> {
    let dir = fonts_dir(app)?;
    let Ok(entries) = fs::read_dir(&dir) else { return Ok(Vec::new()) };
    let mut fonts: Vec<UserFont> = entries
        .flatten()
        .filter_map(|entry| {
            let file = entry.file_name().to_string_lossy().into_owned();
            if !is_font_file(&file) {
                return None;
            }
            let bytes = fs::read(entry.path()).ok()?;
            let (family, weight, italic) = describe(&bytes)?;
            Some(UserFont { family, file, weight, italic })
        })
        .collect();
    fonts.sort_by(|a, b| a.family.to_lowercase().cmp(&b.family.to_lowercase()).then(a.weight.cmp(&b.weight)));
    Ok(fonts)
}

pub fn import(app: &AppHandle, name: &str, bytes: &[u8]) -> Result<UserFont, String> {
    if !is_font_file(name) {
        return Err("Only .ttf and .otf files can be added.".into());
    }
    if bytes.is_empty() || bytes.len() > MAX_FONT_BYTES {
        return Err("The font file must be larger than 0 bytes and at most 32 MB.".into());
    }
    let (family, weight, italic) = describe(bytes).ok_or("This file is not a font that can be read.")?;
    let dir = fonts_dir(app)?;
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let wanted = safe_name(name);
    let (stem, ext) = wanted.rsplit_once('.').unwrap_or((&wanted, "ttf"));
    let mut file = wanted.clone();
    let mut n = 2;
    while dir.join(&file).exists() {
        if fs::read(dir.join(&file)).ok().as_deref() == Some(bytes) {
            // The same font again: nothing to copy.
            return Ok(UserFont { family, file, weight, italic });
        }
        file = format!("{stem} ({n}).{ext}");
        n += 1;
    }
    fs::write(dir.join(&file), bytes).map_err(|e| e.to_string())?;
    Ok(UserFont { family, file, weight, italic })
}

fn checked_path(app: &AppHandle, file: &str) -> Result<PathBuf, String> {
    if file.is_empty() || file.contains(['/', '\\']) || file.contains("..") || !is_font_file(file) {
        return Err("Not a font file in the fonts folder.".into());
    }
    Ok(fonts_dir(app)?.join(file))
}

pub fn read(app: &AppHandle, file: &str) -> Result<Vec<u8>, String> {
    fs::read(checked_path(app, file)?).map_err(|e| e.to_string())
}

pub fn remove(app: &AppHandle, file: &str) -> Result<(), String> {
    fs::remove_file(checked_path(app, file)?).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_system_font_is_described_by_its_family() {
        let bytes = fs::read(r"C:\Windows\Fonts\bahnschrift.ttf").expect("Bahnschrift ships with Windows");
        let (family, weight, italic) = describe(&bytes).unwrap();
        assert_eq!(family, "Bahnschrift");
        assert_eq!(weight, 400);
        assert!(!italic);
    }

    #[test]
    fn installed_families_include_the_standard_ones() {
        let families = installed_families();
        for family in ["Arial", "Bahnschrift", "Segoe UI", "Times New Roman"] {
            assert!(families.iter().any(|f| f == family), "{family} missing");
        }
    }

    #[test]
    fn names_stay_inside_the_folder() {
        assert_eq!(safe_name("../evil.ttf"), "_evil.ttf");
        assert_eq!(safe_name("Orbitron-Bold.ttf"), "Orbitron-Bold.ttf");
        assert!(!is_font_file("notes.txt"));
        assert!(describe(b"not a font").is_none());
    }
}
