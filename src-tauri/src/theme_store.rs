//! Local storage for editable theme source documents.
//!
//! Theme storage intentionally has no connection to the LCD daemon. A theme is
//! only a user document here; rendering and Apply are later stages.

use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Component, Path, PathBuf};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};
use uuid::Uuid;

const THEME_DOCUMENT_VERSION: u32 = 1;
const LCD_CANVAS_SIZE: u32 = 320;
const THEMES_DIRECTORY: &str = "themes";
pub(crate) const THEME_FILE: &str = "theme.json";
const DEFAULT_THEME_NAME: &str = "Untitled theme";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
#[serde(deny_unknown_fields)]
pub struct ThemeSummary {
    pub id: String,
    pub name: String,
    pub version: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
#[serde(deny_unknown_fields)]
pub struct ThemeDocument {
    pub id: String,
    pub name: String,
    pub version: u32,
    pub canvas: Canvas,
    pub layers: Vec<ThemeLayer>,
    pub assets: Vec<ThemeAsset>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct Canvas {
    pub width: u32,
    pub height: u32,
    pub background: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct ThemeLayer {
    pub id: String,
    #[serde(rename = "type")]
    pub layer_type: String,
    pub name: String,
    pub visible: bool,
    pub locked: bool,
    pub transform: LayerTransform,
    pub content: serde_json::Map<String, serde_json::Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct LayerTransform {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
    pub rotation: f64,
    pub opacity: f64,
    pub fit: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct ThemeAsset {
    pub id: String,
    pub kind: String,
    pub path: String,
}

pub fn list(app: &AppHandle) -> Result<Vec<ThemeSummary>, String> {
    let (themes, damaged) = list_from_root(&themes_root(app)?)?;
    for error in damaged {
        crate::diagnostics::record(app, "theme.skipped", &error);
    }
    Ok(themes)
}

/// The themes in a folder, and what is wrong with the folders that hold none:
/// one damaged theme, or a copy cut short by a crash, must not hide the others.
fn list_from_root(root: &Path) -> Result<(Vec<ThemeSummary>, Vec<String>), String> {
    let (mut themes, mut damaged) = (Vec::new(), Vec::new());
    if !root.exists() {
        return Ok((themes, damaged));
    }

    let entries = fs::read_dir(root)
        .map_err(|error| format!("Cannot read theme directory {}: {error}", root.display()))?;
    for entry in entries {
        let entry = entry.map_err(|error| format!("Cannot read theme directory entry: {error}"))?;
        if !entry.file_type().is_ok_and(|kind| kind.is_dir()) {
            continue;
        }
        let directory_id = entry.file_name().to_string_lossy().into_owned();
        match load_from_root(root, &directory_id) {
            Ok(document) => themes.push(ThemeSummary {
                id: document.id,
                name: document.name,
                version: document.version,
            }),
            // The id only: the log never holds names or paths.
            Err(_) => damaged.push(directory_id),
        }
    }

    // Deliberately preserve filesystem order. The product must not introduce
    // sorting before a separate product decision.
    Ok((themes, damaged))
}

/// Read one existing document without mutating the filesystem.
pub fn load(app: &AppHandle, id: &str) -> Result<ThemeDocument, String> {
    load_from_root(&themes_root(app)?, id)
}

/// Persist an edit of one previously created theme without creating new paths.
pub fn save(app: &AppHandle, document: ThemeDocument) -> Result<ThemeDocument, String> {
    save_to_root(&themes_root(app)?, document)
}

/// Create a new independent copy of one existing theme and its declared assets.
pub fn duplicate(
    app: &AppHandle,
    id: &str,
    requested_name: Option<String>,
) -> Result<ThemeDocument, String> {
    duplicate_from_root(&themes_root(app)?, id, requested_name)
}

/// Permanently remove one existing theme after an explicit frontend confirmation.
pub fn delete(app: &AppHandle, id: &str, confirmed: bool) -> Result<(), String> {
    delete_from_root(&themes_root(app)?, id, confirmed)
}

pub fn create_empty(
    app: &AppHandle,
    requested_name: Option<String>,
) -> Result<ThemeDocument, String> {
    let name = validated_name(requested_name.as_deref().unwrap_or(DEFAULT_THEME_NAME))?;
    let root = themes_root(app)?;
    fs::create_dir_all(&root)
        .map_err(|error| format!("Cannot create theme directory {}: {error}", root.display()))?;

    for _ in 0..5 {
        let id = Uuid::new_v4().to_string();
        let directory = root.join(&id);
        match fs::create_dir(&directory) {
            Ok(()) => {
                let document = empty_document(id, name.clone());
                if let Err(error) = write_new_document(&directory, &document) {
                    let _ = fs::remove_dir_all(&directory);
                    return Err(error);
                }
                return Ok(document);
            }
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(error) => {
                return Err(format!(
                    "Cannot create theme directory {}: {error}",
                    directory.display()
                ));
            }
        }
    }

    Err("Cannot allocate a unique identifier for a new theme".into())
}

pub fn save_asset(
    app: &AppHandle,
    theme_id: &str,
    asset_id: &str,
    kind: &str,
    ext: &str,
    bytes: &[u8],
) -> Result<ThemeAsset, String> {
    validate_identifier(theme_id, "theme")?;
    validate_identifier(asset_id, "asset")?;
    if !matches!(kind, "image" | "video" | "animation" | "font" | "mask") {
        return Err(format!("Unsupported asset kind {kind}"));
    }
    let sanitized_ext = ext.trim_start_matches('.').to_lowercase();
    let relative_path = format!("assets/{asset_id}.{sanitized_ext}");
    validate_asset_path(&relative_path)?;

    let root = themes_root(app)?;
    let theme_dir = root.join(theme_id);
    if !theme_dir.exists() {
        return Err(format!("Theme directory {theme_id} does not exist"));
    }

    let assets_dir = theme_dir.join("assets");
    fs::create_dir_all(&assets_dir)
        .map_err(|e| format!("Cannot create assets directory: {e}"))?;

    let asset_file = theme_dir.join(&relative_path);
    fs::write(&asset_file, bytes).map_err(|e| format!("Cannot write asset file: {e}"))?;

    Ok(ThemeAsset {
        id: asset_id.to_string(),
        kind: kind.to_string(),
        path: relative_path,
    })
}

pub fn read_asset(app: &AppHandle, theme_id: &str, asset_path: &str) -> Result<Vec<u8>, String> {
    validate_identifier(theme_id, "theme")?;
    validate_asset_path(asset_path)?;
    let root = themes_root(app)?;
    let file_path = root.join(theme_id).join(asset_path);
    fs::read(&file_path).map_err(|e| format!("Cannot read asset {}: {e}", file_path.display()))
}

/// Where one theme lives on disk, for the daemon to read it from.
pub fn theme_dir(app: &AppHandle, id: &str) -> Result<PathBuf, String> {
    validate_identifier(id, "theme")?;
    Ok(themes_root(app)?.join(id))
}

pub(crate) fn themes_root(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_data_dir()
        .map(|path| path.join(THEMES_DIRECTORY))
        .map_err(|error| format!("Cannot resolve the application data directory: {error}"))
}

pub(crate) fn load_from_root(root: &Path, id: &str) -> Result<ThemeDocument, String> {
    validate_identifier(id, "theme")?;
    let document_path = root.join(id).join(THEME_FILE);
    let document = read_document(&document_path)?;
    validate_document(&document)?;
    if document.id != id {
        return Err(format!(
            "Theme document {} has an id different from its directory",
            document_path.display()
        ));
    }
    Ok(document)
}

fn save_to_root(root: &Path, document: ThemeDocument) -> Result<ThemeDocument, String> {
    validate_document(&document)?;
    // Load first: this proves the UUID folder and its current document already
    // exist and are valid before an edit is allowed to replace anything.
    load_from_root(root, &document.id)?;
    let directory = root.join(&document.id);
    write_document_atomically(&directory, &document)?;
    Ok(document)
}

fn duplicate_from_root(
    root: &Path,
    source_id: &str,
    requested_name: Option<String>,
) -> Result<ThemeDocument, String> {
    let source = load_from_root(root, source_id)?;
    let name = match requested_name {
        Some(name) => validated_name(&name)?,
        None => validated_name(&format!("{} copy", source.name))?,
    };
    let source_directory = root.join(source_id);

    for _ in 0..5 {
        let id = Uuid::new_v4().to_string();
        let directory = root.join(&id);
        let staging = root.join(format!(".{id}.copy.tmp"));
        if directory.exists() || staging.exists() {
            continue;
        }

        fs::create_dir(&staging).map_err(|error| {
            format!(
                "Cannot create temporary duplicate directory {}: {error}",
                staging.display()
            )
        })?;

        let mut duplicate = source.clone();
        duplicate.id = id;
        duplicate.name = name.clone();
        let result = (|| -> Result<(), String> {
            copy_declared_assets(&source_directory, &staging, &source.assets)?;
            write_new_document(&staging, &duplicate)?;
            fs::rename(&staging, &directory).map_err(|error| {
                format!(
                    "Cannot finalize duplicate theme directory {}: {error}",
                    directory.display()
                )
            })?;
            Ok(())
        })();

        if let Err(error) = result {
            let _ = fs::remove_dir_all(&staging);
            return Err(error);
        }
        return Ok(duplicate);
    }

    Err("Cannot allocate a unique identifier for a duplicated theme".into())
}

fn delete_from_root(root: &Path, id: &str, confirmed: bool) -> Result<(), String> {
    if !confirmed {
        return Err("Theme deletion requires explicit confirmation".into());
    }

    // Reading and validation happen before removal, so a damaged or mismatched
    // directory is never removed silently.
    load_from_root(root, id)?;
    let directory = root.join(id);
    let metadata = fs::symlink_metadata(&directory).map_err(|error| {
        format!(
            "Cannot inspect theme directory {} before deletion: {error}",
            directory.display()
        )
    })?;
    if metadata.file_type().is_symlink() || !metadata.is_dir() {
        return Err(format!(
            "Theme directory {} must be a real directory",
            directory.display()
        ));
    }

    fs::remove_dir_all(&directory).map_err(|error| {
        format!(
            "Cannot permanently delete theme directory {}: {error}",
            directory.display()
        )
    })
}

fn copy_declared_assets(
    source_directory: &Path,
    destination_directory: &Path,
    assets: &[ThemeAsset],
) -> Result<(), String> {
    for asset in assets {
        let source = source_directory.join(&asset.path);
        let metadata = fs::symlink_metadata(&source).map_err(|error| {
            format!(
                "Cannot read declared asset {} while duplicating: {error}",
                source.display()
            )
        })?;
        if metadata.file_type().is_symlink() || !metadata.is_file() {
            return Err(format!(
                "Declared asset {} must be a regular file",
                source.display()
            ));
        }

        let destination = destination_directory.join(&asset.path);
        let parent = destination
            .parent()
            .ok_or_else(|| "Asset path has no parent directory".to_string())?;
        fs::create_dir_all(parent).map_err(|error| {
            format!(
                "Cannot create duplicate asset directory {}: {error}",
                parent.display()
            )
        })?;
        fs::copy(&source, &destination).map_err(|error| {
            format!(
                "Cannot copy asset {} to {}: {error}",
                source.display(),
                destination.display()
            )
        })?;
    }
    Ok(())
}

fn empty_document(id: String, name: String) -> ThemeDocument {
    ThemeDocument {
        id,
        name,
        version: THEME_DOCUMENT_VERSION,
        canvas: Canvas {
            width: LCD_CANVAS_SIZE,
            height: LCD_CANVAS_SIZE,
            background: "transparent".into(),
        },
        layers: Vec::new(),
        assets: Vec::new(),
    }
}

pub(crate) fn write_new_document(directory: &Path, document: &ThemeDocument) -> Result<(), String> {
    let destination = directory.join(THEME_FILE);
    if destination.exists() {
        return Err(format!(
            "Refusing to replace an existing theme document {}",
            destination.display()
        ));
    }
    write_document_atomically(directory, document)
}

fn write_document_atomically(directory: &Path, document: &ThemeDocument) -> Result<(), String> {
    let bytes = serde_json::to_vec_pretty(document)
        .map_err(|error| format!("Cannot serialize theme document: {error}"))?;
    replace_file(&directory.join(THEME_FILE), &bytes)
        .map_err(|error| format!("Cannot write theme document: {error}"))
}

/// Replaces a file so that a crash or a power cut leaves the old one or the new
/// one, never a part. The temporary name is new every time: two saves at once
/// must not meet in one file.
pub(crate) fn replace_file(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let name = path.file_name().unwrap_or_default().to_string_lossy();
    let temporary = path.with_file_name(format!(".{name}.{}.tmp", Uuid::new_v4()));
    let result = (|| {
        let mut file = OpenOptions::new().write(true).create_new(true).open(&temporary)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        drop(file);
        fs::rename(&temporary, path)
    })();
    if result.is_err() {
        let _ = fs::remove_file(&temporary);
    }
    result
}

fn read_document(path: &Path) -> Result<ThemeDocument, String> {
    let bytes = fs::read(path)
        .map_err(|error| format!("Cannot read theme document {}: {error}", path.display()))?;
    serde_json::from_slice(&bytes)
        .map_err(|error| format!("Invalid theme document {}: {error}", path.display()))
}

pub(crate) fn validate_document(document: &ThemeDocument) -> Result<(), String> {
    Uuid::parse_str(&document.id).map_err(|_| "Theme id must be a UUID".to_string())?;
    validated_name(&document.name)?;
    if document.version != THEME_DOCUMENT_VERSION {
        return Err(format!(
            "Unsupported ThemeDocument version {}; expected {}",
            document.version, THEME_DOCUMENT_VERSION
        ));
    }
    if document.canvas.width != LCD_CANVAS_SIZE
        || document.canvas.height != LCD_CANVAS_SIZE
        || document.canvas.background != "transparent"
    {
        return Err("Theme canvas must be a transparent 320×320 surface".into());
    }

    let mut identifiers = std::collections::HashSet::new();
    identifiers.insert(document.id.as_str());
    for layer in &document.layers {
        validate_identifier(&layer.id, "layer")?;
        validated_name(&layer.name)?;
        if !matches!(
            layer.layer_type.as_str(),
            "media" | "metrics" | "text" | "mask" | "correction" | "animation" | "capture"
        ) {
            return Err(format!("Unsupported layer type {}", layer.layer_type));
        }
        if layer.layer_type == "text" {
            validate_text_content(&layer.content)?;
        }
        validate_transform(&layer.transform)?;
        if !identifiers.insert(layer.id.as_str()) {
            return Err(format!("Duplicate layer id {}", layer.id));
        }
    }
    for asset in &document.assets {
        validate_identifier(&asset.id, "asset")?;
        if !matches!(
            asset.kind.as_str(),
            "image" | "video" | "animation" | "font" | "mask"
        ) {
            return Err(format!("Unsupported asset kind {}", asset.kind));
        }
        if !identifiers.insert(asset.id.as_str()) {
            return Err(format!("Duplicate asset or layer id {}", asset.id));
        }
        validate_asset_path(&asset.path)?;
    }
    Ok(())
}

fn validated_name(name: &str) -> Result<String, String> {
    let trimmed = name.trim();
    if trimmed.is_empty() || trimmed.chars().count() > 120 {
        return Err("Theme name must contain 1–120 characters".into());
    }
    Ok(trimmed.into())
}

fn validate_identifier(identifier: &str, kind: &str) -> Result<(), String> {
    Uuid::parse_str(identifier).map_err(|_| format!("{kind} id must be a UUID"))?;
    Ok(())
}

fn validate_transform(transform: &LayerTransform) -> Result<(), String> {
    if !transform.x.is_finite()
        || !transform.y.is_finite()
        || !transform.width.is_finite()
        || !transform.height.is_finite()
        || !transform.rotation.is_finite()
        || !transform.opacity.is_finite()
        || transform.width <= 0.0
        || transform.height <= 0.0
        || !(0.0..=1.0).contains(&transform.opacity)
        || !matches!(transform.fit.as_str(), "contain" | "cover" | "stretch")
    {
        return Err("Invalid layer transform".into());
    }
    Ok(())
}

fn validate_text_content(
    content: &serde_json::Map<String, serde_json::Value>,
) -> Result<(), String> {
    let Some(text) = content.get("text").and_then(serde_json::Value::as_str) else {
        return Err("Text layer content must include a text string".into());
    };
    if text.trim().is_empty() || text.chars().count() > 1_000 {
        return Err("Text layer content must contain 1–1000 characters".into());
    }
    Ok(())
}

pub(crate) fn is_safe_asset_path(path: &str) -> bool {
    validate_asset_path(path).is_ok()
}

fn validate_asset_path(path: &str) -> Result<(), String> {
    let path = Path::new(path);
    if path.as_os_str().is_empty()
        || path.is_absolute()
        || path.components().any(|component| {
            matches!(
                component,
                Component::ParentDir | Component::RootDir | Component::Prefix(_)
            )
        })
    {
        return Err(
            "Asset path must be a non-empty relative path inside its theme directory".into(),
        );
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn empty_document_is_a_valid_v1_theme() {
        let id = "8c6d55be-c0d5-45df-8581-3280d630c93d".to_string();
        let document = empty_document(id, "  Example  ".into());
        assert_eq!(document.canvas.width, 320);
        assert!(document.layers.is_empty());
        assert!(document.assets.is_empty());
        assert!(validate_document(&document).is_ok());
    }

    #[test]
    fn a_damaged_theme_does_not_hide_the_others() {
        let root = std::env::temp_dir().join(format!("aio-screen-studio-test-{}", Uuid::new_v4()));
        let ids: Vec<String> = (0..2).map(|_| Uuid::new_v4().to_string()).collect();
        for id in &ids {
            fs::create_dir_all(root.join(id)).unwrap();
            write_new_document(&root.join(id), &empty_document(id.clone(), "Example".into())).unwrap();
        }
        fs::write(root.join(&ids[0]).join(THEME_FILE), "{ cut sho").unwrap();
        // Left behind by a copy that a crash cut short.
        fs::create_dir(root.join(format!(".{}.copy.tmp", Uuid::new_v4()))).unwrap();

        let (themes, damaged) = list_from_root(&root).unwrap();
        fs::remove_dir_all(&root).unwrap();
        assert_eq!(themes.iter().map(|theme| &theme.id).collect::<Vec<_>>(), [&ids[1]]);
        assert_eq!(damaged.len(), 2);
    }

    #[test]
    fn unsafe_asset_path_is_rejected() {
        assert!(validate_asset_path("../outside.png").is_err());
        assert!(validate_asset_path("C:\\outside.png").is_err());
        assert!(validate_asset_path("assets/image.png").is_ok());
    }

    #[test]
    fn empty_document_is_written_and_read_back() {
        let root = std::env::temp_dir().join(format!("aio-screen-studio-test-{}", Uuid::new_v4()));
        let directory = root.join("8c6d55be-c0d5-45df-8581-3280d630c93d");
        fs::create_dir_all(&directory).unwrap();

        let document = empty_document(
            "8c6d55be-c0d5-45df-8581-3280d630c93d".into(),
            "Example".into(),
        );
        write_new_document(&directory, &document).unwrap();
        let restored = read_document(&directory.join(THEME_FILE)).unwrap();

        assert_eq!(restored, document);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn load_reads_only_the_document_matching_its_directory_uuid() {
        let id = "8c6d55be-c0d5-45df-8581-3280d630c93d";
        let root = std::env::temp_dir().join(format!("aio-screen-studio-test-{}", Uuid::new_v4()));
        let directory = root.join(id);
        fs::create_dir_all(&directory).unwrap();

        let document = empty_document(id.into(), "Example".into());
        write_new_document(&directory, &document).unwrap();

        assert_eq!(load_from_root(&root, id).unwrap(), document);
        assert!(load_from_root(&root, "not-a-uuid").is_err());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn save_atomically_replaces_only_an_existing_theme_document() {
        let id = "8c6d55be-c0d5-45df-8581-3280d630c93d";
        let root = std::env::temp_dir().join(format!("aio-screen-studio-test-{}", Uuid::new_v4()));
        let directory = root.join(id);
        fs::create_dir_all(&directory).unwrap();

        let original = empty_document(id.into(), "Original".into());
        write_new_document(&directory, &original).unwrap();
        let edited = empty_document(id.into(), "Edited".into());

        assert_eq!(save_to_root(&root, edited.clone()).unwrap(), edited);
        assert_eq!(load_from_root(&root, id).unwrap(), edited);
        assert!(fs::read_dir(&directory).unwrap().all(|entry| !entry
            .unwrap()
            .file_name()
            .to_string_lossy()
            .ends_with(".tmp")));

        let missing_root = root.join("missing");
        assert!(save_to_root(&missing_root, original).is_err());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn duplicate_creates_an_independent_document_and_declared_asset() {
        let source_id = "8c6d55be-c0d5-45df-8581-3280d630c93d";
        let asset_id = "fafdf5a6-71d3-41e3-94ca-5aec7334b47c";
        let root = std::env::temp_dir().join(format!("aio-screen-studio-test-{}", Uuid::new_v4()));
        let source_directory = root.join(source_id);
        fs::create_dir_all(source_directory.join("assets")).unwrap();
        fs::write(source_directory.join("assets/example.txt"), "source asset").unwrap();

        let mut source = empty_document(source_id.into(), "Example".into());
        source.assets.push(ThemeAsset {
            id: asset_id.into(),
            kind: "image".into(),
            path: "assets/example.txt".into(),
        });
        write_new_document(&source_directory, &source).unwrap();

        let duplicate = duplicate_from_root(&root, source_id, None).unwrap();
        assert_ne!(duplicate.id, source.id);
        assert_eq!(duplicate.name, "Example copy");
        assert_eq!(load_from_root(&root, &duplicate.id).unwrap(), duplicate);
        assert_eq!(
            fs::read_to_string(root.join(&duplicate.id).join("assets/example.txt")).unwrap(),
            "source asset"
        );

        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn delete_requires_confirmation_and_removes_only_the_selected_theme() {
        let id = "8c6d55be-c0d5-45df-8581-3280d630c93d";
        let root = std::env::temp_dir().join(format!("aio-screen-studio-test-{}", Uuid::new_v4()));
        let directory = root.join(id);
        let unrelated = root.join("unrelated");
        fs::create_dir_all(&directory).unwrap();
        fs::create_dir_all(&unrelated).unwrap();
        fs::write(unrelated.join("keep.txt"), "keep").unwrap();
        write_new_document(&directory, &empty_document(id.into(), "Example".into())).unwrap();

        assert!(delete_from_root(&root, id, false).is_err());
        assert!(directory.exists());
        delete_from_root(&root, id, true).unwrap();
        assert!(!directory.exists());
        assert_eq!(
            fs::read_to_string(unrelated.join("keep.txt")).unwrap(),
            "keep"
        );

        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn text_layer_requires_non_empty_text_content() {
        let mut document = empty_document(
            "8c6d55be-c0d5-45df-8581-3280d630c93d".into(),
            "Example".into(),
        );
        document.layers.push(ThemeLayer {
            id: "fafdf5a6-71d3-41e3-94ca-5aec7334b47c".into(),
            layer_type: "text".into(),
            name: "Text #1".into(),
            visible: true,
            locked: false,
            transform: LayerTransform {
                x: 0.0,
                y: 0.0,
                width: 320.0,
                height: 64.0,
                rotation: 0.0,
                opacity: 1.0,
                fit: "contain".into(),
            },
            content: serde_json::Map::from_iter([(
                "text".into(),
                serde_json::Value::String("Text".into()),
            )]),
        });

        assert!(validate_document(&document).is_ok());
        document.layers[0].name = "   ".into();
        assert!(validate_document(&document).is_err());
        document.layers[0].name = "Text #1".into();
        document.layers[0].content.clear();
        assert!(validate_document(&document).is_err());
        document.layers[0]
            .content
            .insert("text".into(), serde_json::Value::String("   ".into()));
        assert!(validate_document(&document).is_err());
    }
}

// ---------------------------------------------------------------------------
// baked layers
// ---------------------------------------------------------------------------

/// Where a theme keeps pictures of layers that cannot change.
///
/// These are derived files, never sources: deleting the whole directory costs
/// one slower frame and nothing else. They live beside the theme so removing a
/// theme takes its cache with it.
const BAKE_DIRECTORY: &str = "cache";

/// A cache key is a layer id and a fingerprint of everything that draws it,
/// both produced by the frontend. Only those two shapes are allowed to become
/// a path, so a key can never walk out of the directory.
fn bake_path(app: &AppHandle, theme_id: &str, key: &str) -> Result<PathBuf, String> {
    validate_identifier(theme_id, "theme")?;
    if key.is_empty()
        || key.len() > 120
        || !key.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        return Err("A cache key may only hold letters, digits, dashes and underscores".into());
    }
    Ok(themes_root(app)?
        .join(theme_id)
        .join(BAKE_DIRECTORY)
        .join(format!("{key}.png")))
}

/// The stored picture for a key, or `None` when nothing was cached for it.
pub fn read_bake(app: &AppHandle, theme_id: &str, key: &str) -> Result<Option<Vec<u8>>, String> {
    let path = bake_path(app, theme_id, key)?;
    match fs::read(&path) {
        Ok(bytes) => Ok(Some(bytes)),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(format!("Cannot read the cached layer: {error}")),
    }
}

/// Stores one baked layer, replacing whatever was cached for the same layer.
///
/// `layer_id` is the prefix every key for that layer starts with: when a layer
/// changes, its fingerprint changes, and the picture under the old key would
/// otherwise sit there for good.
pub fn write_bake(
    app: &AppHandle,
    theme_id: &str,
    layer_id: &str,
    key: &str,
    bytes: &[u8],
) -> Result<(), String> {
    let path = bake_path(app, theme_id, key)?;
    // A picture still on its way when its theme was deleted must not bring the
    // folder back: one without a document stops the gallery from opening.
    if !theme_dir(app, theme_id)?.join(THEME_FILE).is_file() {
        return Err("The theme is no longer there".into());
    }
    let directory = path.parent().ok_or("Cannot resolve the cache directory")?;
    fs::create_dir_all(directory).map_err(|e| format!("Cannot create the cache directory: {e}"))?;

    if let Ok(entries) = fs::read_dir(directory) {
        for entry in entries.flatten() {
            let name = entry.file_name();
            let name = name.to_string_lossy();
            if name.starts_with(layer_id) && entry.path() != path {
                let _ = fs::remove_file(entry.path());
            }
        }
    }

    fs::write(&path, bytes).map_err(|e| format!("Cannot write the cached layer: {e}"))
}

/// Drops every cached picture for a theme. Used when a cache is not worth
/// trusting — after the renderer changes, say — and it is cheaper to rebuild.
pub fn clear_bakes(app: &AppHandle, theme_id: &str) -> Result<(), String> {
    validate_identifier(theme_id, "theme")?;
    let directory = themes_root(app)?.join(theme_id).join(BAKE_DIRECTORY);
    match fs::remove_dir_all(&directory) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(format!("Cannot clear the cache: {error}")),
    }
}
