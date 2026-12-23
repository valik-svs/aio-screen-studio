//! Theme files: one theme with its pictures, GIFs and videos in one `.aiotheme`.
//!
//! The file is a ZIP holding `manifest.json`, `theme.json` and `assets/`. It
//! comes from other people, so an import trusts nothing in it: every name, size
//! and signature is checked, names from the archive never become paths, and the
//! theme appears in the gallery only once all of it is on disk and valid.
//!
//! Export runs the same checks, so a file that was written can be read back.

use std::collections::{BTreeSet, HashSet};
use std::fs::{self, File};
use std::io::{Read, Seek, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{AppHandle, Manager};
use uuid::Uuid;
use zip::{write::SimpleFileOptions, CompressionMethod, ZipArchive, ZipWriter};

use crate::theme_store::{self, ThemeAsset, ThemeDocument, THEME_FILE};

pub const FILE_EXTENSION: &str = "aiotheme";
const FORMAT_NAME: &str = "aio-screen-studio-theme";
const FORMAT_VERSION: u32 = 1;
const MANIFEST_FILE: &str = "manifest.json";
/// Beside `themes`, not inside it: the gallery reads every folder in there, and
/// one left half-written by a crash would stop it from opening.
const STAGING_DIRECTORY: &str = "theme-import";

const MAX_MANIFEST_BYTES: u64 = 64 * 1024;
const MAX_DOCUMENT_BYTES: u64 = 2 * 1024 * 1024;
/// The editor's own limit for one picked file.
const MAX_ASSET_BYTES: u64 = 32 * 1024 * 1024;
const MAX_TOTAL_BYTES: u64 = 512 * 1024 * 1024;
/// Room for the ZIP's own records on top of what it holds.
const MAX_ARCHIVE_BYTES: u64 = MAX_TOTAL_BYTES + 8 * 1024 * 1024;
const MAX_ASSETS: usize = 256;
const MAX_LAYERS: usize = 256;
/// The canvas is 320 px. A layer far beyond this only serves to exhaust memory.
const MAX_LAYER_EXTENT: f64 = 32_768.0;
const MAX_IMAGE_SIDE: usize = 16_384;
/// Pixels of a picture, or of all frames of a GIF: both are decoded whole, and
/// the gallery decodes them on every start, so one bomb would break each start.
const MAX_DECODED_PIXELS: u64 = 512 * 1024 * 1024;

// Messages reach the window, which translates them by their exact text.
const NOT_A_THEME: &str = "This is not a theme file, or it is damaged.";
const NEWER_FORMAT: &str = "This theme file was made by a newer version of the app.";
const UNSAFE_CONTENT: &str = "The theme file holds something a theme cannot contain, so it was not imported.";
const UNSUPPORTED_VALUE: &str = "This theme has a value outside what a theme file allows, so it was not exported.";
const TOO_LARGE: &str = "The theme is too large: at most 32 MB per file, 512 MB and 256 files in total.";
const BAD_MEDIA: &str = "A picture or video in the theme is damaged, too large to draw, or not of a supported type.";
const MISSING_MEDIA: &str = "A picture or video this theme uses is missing.";
const CANNOT_READ: &str = "The theme file could not be read.";
const CANNOT_WRITE: &str = "The theme file could not be saved. Check the folder and free space.";
const CANNOT_STORE: &str = "The theme could not be stored. Check free disk space.";

/// Imports share one staging folder, so they run one at a time.
static IMPORTING: Mutex<()> = Mutex::new(());

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Manifest {
    format: String,
    format_version: u32,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportedTheme {
    pub id: String,
    pub name: String,
    /// Families the theme's text asks for that this computer does not have.
    pub missing_fonts: Vec<String>,
}

pub fn export(app: &AppHandle, id: &str, destination: &Path) -> Result<(), String> {
    export_to_file(&theme_store::themes_root(app)?, id, destination)
}

pub fn import(app: &AppHandle, source: &Path) -> Result<ImportedTheme, String> {
    let staging = app
        .path()
        .app_data_dir()
        .map_err(|error| format!("Cannot resolve the application data directory: {error}"))?
        .join(STAGING_DIRECTORY);
    let document = import_from_file(&theme_store::themes_root(app)?, &staging, source)?;

    let mut available = crate::fonts::installed_families();
    available.extend(crate::fonts::list(app).unwrap_or_default().into_iter().map(|font| font.family));
    Ok(ImportedTheme {
        missing_fonts: missing_fonts(&document, &available),
        id: document.id,
        name: document.name,
    })
}

/// A name for the save dialog, from the theme's own name.
pub fn suggested_file_name(app: &AppHandle, id: &str) -> Result<String, String> {
    Ok(file_name_for(&theme_store::load(app, id)?.name))
}

fn file_name_for(name: &str) -> String {
    let cleaned: String = name
        .chars()
        .map(|c| if c.is_control() || r#"<>:"/\|?*"#.contains(c) { '_' } else { c })
        .take(80)
        .collect();
    let cleaned = cleaned.trim_matches(|c: char| c == '.' || c.is_whitespace());
    let stem = cleaned.split('.').next().unwrap_or("").trim().to_ascii_uppercase();
    let reserved = matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        || (stem.len() == 4
            && (stem.starts_with("COM") || stem.starts_with("LPT"))
            && stem.ends_with(|c: char| c.is_ascii_digit()));
    match cleaned {
        "" => format!("theme.{FILE_EXTENSION}"),
        _ if reserved => format!("_{cleaned}.{FILE_EXTENSION}"),
        _ => format!("{cleaned}.{FILE_EXTENSION}"),
    }
}

// ---------------------------------------------------------------------------
// export
// ---------------------------------------------------------------------------

fn export_to_file(root: &Path, id: &str, destination: &Path) -> Result<(), String> {
    let mut document = theme_store::load_from_root(root, id)?;
    prepare_for_sharing(&mut document);
    check_document(&document).map_err(|error| {
        if error == UNSAFE_CONTENT { UNSUPPORTED_VALUE.into() } else { error }
    })?;

    // Written beside the target and renamed, so a failure halfway never leaves
    // a broken file or destroys the one being replaced.
    let folder = destination.parent().ok_or(CANNOT_WRITE)?;
    let temporary = folder.join(format!(".{}.tmp", Uuid::new_v4()));
    let result = write_archive(&root.join(id), &document, &temporary)
        .and_then(|()| fs::rename(&temporary, destination).map_err(|_| CANNOT_WRITE.to_string()));
    if result.is_err() {
        let _ = fs::remove_file(&temporary);
    }
    result
}

fn write_archive(directory: &Path, document: &ThemeDocument, target: &Path) -> Result<(), String> {
    let cannot_write = |_| CANNOT_WRITE.to_string();
    let text = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
    // Media is compressed already; packing it again only costs time.
    let media = SimpleFileOptions::default().compression_method(CompressionMethod::Stored);
    let manifest = Manifest { format: FORMAT_NAME.into(), format_version: FORMAT_VERSION };
    let manifest = serde_json::to_vec_pretty(&manifest).map_err(|_| CANNOT_WRITE)?;
    let theme = serde_json::to_vec_pretty(document).map_err(|_| CANNOT_WRITE)?;
    if theme.len() as u64 > MAX_DOCUMENT_BYTES {
        return Err(TOO_LARGE.into());
    }

    let file = File::options().write(true).create_new(true).open(target).map_err(cannot_write)?;
    let mut archive = ZipWriter::new(file);
    let mut add = |name: &str, options: SimpleFileOptions, bytes: &[u8]| -> Result<(), String> {
        archive.start_file(name, options).map_err(|_| CANNOT_WRITE)?;
        archive.write_all(bytes).map_err(|_| CANNOT_WRITE.to_string())
    };
    add(MANIFEST_FILE, text, &manifest)?;
    add(THEME_FILE, text, &theme)?;

    let mut total = 0;
    for asset in &document.assets {
        let path = directory.join(&asset.path);
        let metadata = fs::symlink_metadata(&path).map_err(|_| MISSING_MEDIA)?;
        if !metadata.is_file() {
            return Err(MISSING_MEDIA.into());
        }
        let bytes = read_limited(File::open(&path).map_err(|_| MISSING_MEDIA)?, MAX_ASSET_BYTES)?;
        total += bytes.len() as u64;
        if total > MAX_TOTAL_BYTES {
            return Err(TOO_LARGE.into());
        }
        check_media(&asset.path, &bytes)?;
        add(&asset.path, media, &bytes)?;
    }
    archive.finish().map_err(|_| CANNOT_WRITE)?.sync_all().map_err(cannot_write)
}

/// Leaves out what belongs to this computer rather than to the theme.
fn prepare_for_sharing(document: &mut ThemeDocument) {
    forget_captured_windows(document);
    // Replacing a picture keeps the old file in the theme. The person sees it
    // gone, so it must not travel to someone else.
    let used: HashSet<String> = document
        .layers
        .iter()
        .filter_map(|layer| layer.content.get("assetPath")?.as_str().map(String::from))
        .collect();
    document.assets.retain(|asset| used.contains(&asset.path));
}

/// A window id means nothing on another computer, and its title can be private.
fn forget_captured_windows(document: &mut ThemeDocument) {
    for layer in document.layers.iter_mut().filter(|layer| layer.layer_type == "capture") {
        for key in ["windowId", "windowTitle"] {
            if let Some(value) = layer.content.get_mut(key) {
                *value = Value::String(String::new());
            }
        }
    }
}

// ---------------------------------------------------------------------------
// import
// ---------------------------------------------------------------------------

fn import_from_file(root: &Path, staging_root: &Path, source: &Path) -> Result<ThemeDocument, String> {
    let _one_at_a_time = IMPORTING.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let file = File::open(source).map_err(|_| CANNOT_READ)?;
    if file.metadata().map_err(|_| CANNOT_READ)?.len() > MAX_ARCHIVE_BYTES {
        return Err(TOO_LARGE.into());
    }

    // Whatever a crash left behind goes before the next import starts.
    let _ = fs::remove_dir_all(staging_root);
    let result = unpack(file, staging_root).and_then(|(document, staged)| {
        fs::create_dir_all(root).map_err(|_| CANNOT_STORE)?;
        fs::rename(&staged, root.join(&document.id)).map_err(|_| CANNOT_STORE)?;
        Ok(document)
    });
    let _ = fs::remove_dir_all(staging_root);
    result
}

/// Checks the archive and writes its theme, under a new id, into a folder of
/// its own inside `staging_root`.
fn unpack(source: impl Read + Seek, staging_root: &Path) -> Result<(ThemeDocument, PathBuf), String> {
    let mut archive = ZipArchive::new(source).map_err(|_| NOT_A_THEME)?;
    if archive.len() > MAX_ASSETS + 2 {
        return Err(TOO_LARGE.into());
    }

    let manifest = read_entry(&mut archive, MANIFEST_FILE, MAX_MANIFEST_BYTES)?.ok_or(NOT_A_THEME)?;
    let manifest: Manifest = serde_json::from_slice(&manifest).map_err(|_| NOT_A_THEME)?;
    if manifest.format != FORMAT_NAME || manifest.format_version == 0 {
        return Err(NOT_A_THEME.into());
    }
    if manifest.format_version > FORMAT_VERSION {
        return Err(NEWER_FORMAT.into());
    }

    let document = read_entry(&mut archive, THEME_FILE, MAX_DOCUMENT_BYTES)?.ok_or(NOT_A_THEME)?;
    let mut document: ThemeDocument = serde_json::from_slice(&document).map_err(|_| NOT_A_THEME)?;
    // Always a new theme: a file can never replace one that is already here.
    document.id = Uuid::new_v4().to_string();
    forget_captured_windows(&mut document);
    check_document(&document)?;

    let expected: HashSet<&str> = [MANIFEST_FILE, THEME_FILE]
        .into_iter()
        .chain(document.assets.iter().map(|asset| asset.path.as_str()))
        .collect();
    if archive.file_names().any(|name| !name.is_ok_and(|name| expected.contains(name.as_ref()))) {
        return Err(UNSAFE_CONTENT.into());
    }

    let staged = staging_root.join(&document.id);
    fs::create_dir_all(staged.join("assets")).map_err(|_| CANNOT_STORE)?;
    let mut total = 0;
    for asset in &document.assets {
        let bytes = read_entry(&mut archive, &asset.path, MAX_ASSET_BYTES)?.ok_or(MISSING_MEDIA)?;
        total += bytes.len() as u64;
        if total > MAX_TOTAL_BYTES {
            return Err(TOO_LARGE.into());
        }
        check_media(&asset.path, &bytes)?;
        // The path was rebuilt from a UUID and a known extension by
        // check_document, so it cannot lead out of the staging folder.
        fs::write(staged.join(&asset.path), &bytes).map_err(|_| CANNOT_STORE)?;
    }
    theme_store::write_new_document(&staged, &document).map_err(|_| CANNOT_STORE)?;
    Ok((document, staged))
}

/// One file of the archive, or `None` when there is none by that name.
fn read_entry(
    archive: &mut ZipArchive<impl Read + Seek>,
    name: &str,
    limit: u64,
) -> Result<Option<Vec<u8>>, String> {
    let entry = match archive.by_name(name) {
        Ok(entry) => entry,
        Err(zip::result::ZipError::FileNotFound) => return Ok(None),
        Err(_) => return Err(NOT_A_THEME.into()),
    };
    if !entry.is_file() || entry.is_symlink() {
        return Err(UNSAFE_CONTENT.into());
    }
    read_limited(entry, limit).map(Some)
}

/// Counts the bytes that really come out: the size an archive states about
/// itself is the sender's word.
fn read_limited(source: impl Read, limit: u64) -> Result<Vec<u8>, String> {
    let mut bytes = Vec::new();
    source.take(limit + 1).read_to_end(&mut bytes).map_err(|_| NOT_A_THEME)?;
    if bytes.len() as u64 > limit {
        return Err(TOO_LARGE.into());
    }
    Ok(bytes)
}

// ---------------------------------------------------------------------------
// checks shared by both directions
// ---------------------------------------------------------------------------

fn check_document(document: &ThemeDocument) -> Result<(), String> {
    if document.version > 1 {
        return Err(NEWER_FORMAT.into());
    }
    theme_store::validate_document(document).map_err(|_| UNSAFE_CONTENT)?;
    if document.assets.len() > MAX_ASSETS {
        return Err(TOO_LARGE.into());
    }
    if document.layers.len() > MAX_LAYERS || !document.assets.iter().all(has_canonical_path) {
        return Err(UNSAFE_CONTENT.into());
    }

    let declared: HashSet<&str> = document.assets.iter().map(|asset| asset.path.as_str()).collect();
    for layer in &document.layers {
        let transform = &layer.transform;
        if [transform.x, transform.y, transform.width, transform.height]
            .iter()
            .any(|value| value.abs() > MAX_LAYER_EXTENT)
        {
            return Err(UNSAFE_CONTENT.into());
        }
        // The renderers open this path as it stands, so it may only name a file
        // that came with the theme. A new media layer has an empty one.
        match layer.content.get("assetPath") {
            None | Some(Value::Null) => {}
            Some(Value::String(path)) if path.is_empty() => {}
            Some(Value::String(path)) if declared.contains(path.as_str()) => {}
            Some(Value::String(path)) if theme_store::is_safe_asset_path(path) => return Err(MISSING_MEDIA.into()),
            Some(_) => return Err(UNSAFE_CONTENT.into()),
        }
    }
    Ok(())
}

/// The one shape the editor gives a file: `assets/<its uuid>.<extension>`.
fn has_canonical_path(asset: &ThemeAsset) -> bool {
    let Ok(id) = Uuid::parse_str(&asset.id) else { return false };
    let Some((_, extension)) = asset.path.rsplit_once('.') else { return false };
    media_type(extension).is_some() && asset.path == format!("assets/{id}.{extension}")
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum MediaType {
    Picture,
    Video,
}

/// The extensions the editor offers, `MEDIA_EXTENSIONS` in `mediaManager.ts`.
fn media_type(extension: &str) -> Option<MediaType> {
    match extension {
        "png" | "jpg" | "jpeg" | "webp" | "bmp" | "gif" => Some(MediaType::Picture),
        "mp4" | "webm" | "m4v" => Some(MediaType::Video),
        _ => None,
    }
}

/// Checks that a file is what its name says. Any supported picture may carry
/// any picture extension: a WebP saved as `.jpg` is common and draws fine.
fn check_media(path: &str, bytes: &[u8]) -> Result<(), String> {
    let extension = path.rsplit_once('.').map_or("", |(_, extension)| extension);
    let fits = match media_type(extension) {
        Some(MediaType::Picture) => is_drawable_picture(bytes),
        Some(MediaType::Video) => is_video(bytes),
        None => false,
    };
    if fits { Ok(()) } else { Err(BAD_MEDIA.into()) }
}

fn is_video(bytes: &[u8]) -> bool {
    let webm = bytes.starts_with(&[0x1A, 0x45, 0xDF, 0xA3]);
    // An MP4 is a list of boxes; older files may open with one other than ftyp.
    let mp4 = bytes
        .get(4..8)
        .is_some_and(|kind| [b"ftyp", b"moov", b"mdat", b"free", b"skip", b"wide"].iter().any(|known| kind == *known));
    webm || mp4
}

fn is_drawable_picture(bytes: &[u8]) -> bool {
    let Ok(size) = imagesize::blob_size(bytes) else { return false };
    if size.width == 0 || size.height == 0 || size.width > MAX_IMAGE_SIDE || size.height > MAX_IMAGE_SIDE {
        return false;
    }
    let frames = if bytes.starts_with(b"GIF8") {
        match gif_frame_count(bytes) {
            Some(frames) => frames,
            None => return false,
        }
    } else {
        1
    };
    (size.width as u64 * size.height as u64).saturating_mul(frames) <= MAX_DECODED_PIXELS
}

/// Counts frames by stepping over the blocks, without decoding any. `None` when
/// there is no frame. A file cut short counts what is there, as decoders do.
fn gif_frame_count(bytes: &[u8]) -> Option<u64> {
    let table = |flags: u8| if flags & 0x80 != 0 { 3 << ((flags & 7) + 1) } else { 0 };
    let mut at = 13 + table(*bytes.get(10)?);
    let mut frames = 0;
    loop {
        match bytes.get(at) {
            // Extension: introducer, label, then sub-blocks.
            Some(0x21) => at += 2,
            // Image: descriptor, colour table, code size, then sub-blocks.
            Some(0x2C) => {
                let Some(flags) = bytes.get(at + 9) else { break };
                frames += 1;
                at += 11 + table(*flags);
            }
            _ => break,
        }
        while let Some(&length) = bytes.get(at) {
            at += 1 + length as usize;
            if length == 0 {
                break;
            }
        }
    }
    (frames > 0).then_some(frames)
}

fn missing_fonts(document: &ThemeDocument, available: &[String]) -> Vec<String> {
    let available: HashSet<String> = available.iter().map(|family| family.to_lowercase()).collect();
    document
        .layers
        .iter()
        .filter_map(|layer| layer.content.get("fontFamily")?.as_str())
        .filter_map(|value| value.split(',').next())
        .map(|family| family.trim().trim_matches(['"', '\'']).to_string())
        .filter(|family| {
            let lower = family.to_lowercase();
            !matches!(
                lower.as_str(),
                "" | "serif" | "sans-serif" | "monospace" | "cursive" | "fantasy" | "system-ui"
            ) && !available.contains(&lower)
        })
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect()
}

#[cfg(test)]
#[path = "theme_archive_tests.rs"]
mod tests;
