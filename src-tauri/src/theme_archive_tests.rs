use super::*;
use crate::theme_store::{Canvas, LayerTransform, ThemeLayer};
use serde_json::json;

const THEME: &str = "8c6d55be-c0d5-45df-8581-3280d630c93d";
const PNG: &str = "assets/11111111-1111-4111-8111-111111111111.png";
const GIF: &str = "assets/22222222-2222-4222-8222-222222222222.gif";
const MP4: &str = "assets/33333333-3333-4333-8333-333333333333.mp4";
const MASK: &str = "assets/44444444-4444-4444-8444-444444444444.webp";
const UNUSED: &str = "assets/55555555-5555-4555-8555-555555555555.png";

/// A folder that goes away with the test, whether it passes or not.
struct Sandbox(PathBuf);

impl Sandbox {
    fn new() -> Self {
        let path = std::env::temp_dir().join(format!("aio-theme-archive-{}", Uuid::new_v4()));
        fs::create_dir_all(path.join("themes")).unwrap();
        Self(path)
    }
    fn themes(&self) -> PathBuf {
        self.0.join("themes")
    }
    fn file(&self) -> PathBuf {
        self.0.join("shared.aiotheme")
    }
    fn import(&self) -> Result<ThemeDocument, String> {
        import_from_file(&self.themes(), &self.0.join("staging"), &self.file())
    }
    fn theme_count(&self) -> usize {
        fs::read_dir(self.themes()).unwrap().count()
    }
    /// The import fails with this message and leaves nothing on disk.
    fn assert_refused(&self, message: &str) {
        let before = self.theme_count();
        assert_eq!(self.import().unwrap_err(), message);
        assert_eq!(self.theme_count(), before);
        assert!(!self.0.join("staging").exists());
    }
}

impl Drop for Sandbox {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn png(width: u32, height: u32) -> Vec<u8> {
    let mut bytes = b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR".to_vec();
    bytes.extend(width.to_be_bytes());
    bytes.extend(height.to_be_bytes());
    bytes.extend([8, 6, 0, 0, 0, 0xDE, 0xAD, 0xBE, 0xEF]);
    bytes
}

fn gif(side: u16, frames: usize) -> Vec<u8> {
    let mut bytes = b"GIF89a".to_vec();
    bytes.extend(side.to_le_bytes());
    bytes.extend(side.to_le_bytes());
    bytes.extend([0x80, 0, 0, 0, 0, 0, 255, 255, 255]);
    for _ in 0..frames {
        bytes.extend([0x21, 0xF9, 4, 0, 10, 0, 0, 0]);
        bytes.extend([0x2C, 0, 0, 0, 0, 1, 0, 1, 0, 0, 2, 2, 0x44, 1, 0]);
    }
    bytes.push(0x3B);
    bytes
}

fn webp() -> Vec<u8> {
    let mut bytes = b"RIFF\x1a\0\0\0WEBPVP8L\x0d\0\0\0\x2f".to_vec();
    bytes.extend([0; 12]);
    bytes
}

/// Every byte value, so any text conversion on the way would show.
fn mp4() -> Vec<u8> {
    let mut bytes = b"\0\0\0\x18ftypisom".to_vec();
    bytes.extend((0..=255u8).cycle().take(70_000));
    bytes
}

fn layer(kind: &str, content: Value) -> ThemeLayer {
    ThemeLayer {
        id: Uuid::new_v4().to_string(),
        layer_type: kind.into(),
        name: format!("Слой {kind}"),
        visible: true,
        locked: false,
        transform: LayerTransform {
            x: -12.5,
            y: 0.1,
            width: 320.0,
            height: 64.0,
            rotation: 33.3,
            opacity: 0.7,
            fit: "cover".into(),
        },
        content: content.as_object().unwrap().clone(),
    }
}

fn asset(kind: &str, path: &str) -> ThemeAsset {
    let id = path.trim_start_matches("assets/").split('.').next().unwrap();
    ThemeAsset { id: id.into(), kind: kind.into(), path: path.into() }
}

fn document(layers: Vec<ThemeLayer>, assets: Vec<ThemeAsset>) -> ThemeDocument {
    ThemeDocument {
        id: THEME.into(),
        name: "Моя тема: 1/2".into(),
        version: 1,
        canvas: Canvas { width: 320, height: 320, background: "transparent".into() },
        layers,
        assets,
    }
}

fn picture_theme() -> ThemeDocument {
    document(vec![layer("media", json!({ "assetPath": PNG }))], vec![asset("image", PNG)])
}

fn store(sandbox: &Sandbox, document: &ThemeDocument, files: &[(&str, Vec<u8>)]) {
    let directory = sandbox.themes().join(&document.id);
    fs::create_dir_all(directory.join("assets")).unwrap();
    for (path, bytes) in files {
        fs::write(directory.join(path), bytes).unwrap();
    }
    theme_store::write_new_document(&directory, document).unwrap();
}

fn manifest(version: u32) -> Vec<u8> {
    json!({ "format": FORMAT_NAME, "formatVersion": version }).to_string().into_bytes()
}

fn write_zip(path: &Path, entries: &[(&str, &[u8])]) {
    let mut archive = ZipWriter::new(File::create(path).unwrap());
    for (name, bytes) in entries {
        archive
            .start_file(*name, SimpleFileOptions::default().compression_method(CompressionMethod::Deflated))
            .unwrap();
        archive.write_all(bytes).unwrap();
    }
    archive.finish().unwrap();
}

/// An archive as a stranger could make it, with none of export's checks.
fn foreign(sandbox: &Sandbox, document: &ThemeDocument, extra: &[(&str, &[u8])]) {
    let (manifest, theme) = (manifest(1), serde_json::to_vec(document).unwrap());
    let mut entries: Vec<(&str, &[u8])> = vec![(MANIFEST_FILE, &manifest), (THEME_FILE, &theme)];
    entries.extend(extra);
    write_zip(&sandbox.file(), &entries);
}

#[test]
fn a_theme_with_media_survives_export_and_import_byte_for_byte() {
    let sandbox = Sandbox::new();
    let source = document(
        vec![
            layer("media", json!({ "assetPath": PNG, "kind": "image", "colorFilter": { "hue": 0.1 } })),
            layer("media", json!({ "assetPath": GIF, "kind": "animation", "speed": 1.5, "loop": false })),
            layer("media", json!({ "assetPath": MP4, "kind": "video" })),
            layer("mask", json!({ "source": "file", "assetPath": MASK, "assetKind": "mask" })),
            layer("text", json!({ "text": "{HH:MM} °C 🌡", "fontFamily": "\"Мой шрифт\", sans-serif" })),
            layer("media", json!({ "assetPath": "" })),
        ],
        vec![asset("image", PNG), asset("animation", GIF), asset("video", MP4), asset("mask", MASK)],
    );
    let files = [(PNG, png(640, 480)), (GIF, gif(200, 12)), (MP4, mp4()), (MASK, webp())];
    store(&sandbox, &source, &files);

    export_to_file(&sandbox.themes(), THEME, &sandbox.file()).unwrap();
    let imported = sandbox.import().unwrap();

    assert_ne!(imported.id, source.id);
    assert_eq!(theme_store::load_from_root(&sandbox.themes(), &imported.id).unwrap(), imported);
    assert_eq!(ThemeDocument { id: source.id.clone(), ..imported.clone() }, source);
    for (path, bytes) in &files {
        assert_eq!(&fs::read(sandbox.themes().join(&imported.id).join(path)).unwrap(), bytes, "{path}");
    }
    // The original is untouched and nothing temporary stays behind.
    assert_eq!(theme_store::load_from_root(&sandbox.themes(), THEME).unwrap(), source);
    assert_eq!(sandbox.theme_count(), 2);
    assert_eq!(fs::read_dir(&sandbox.0).unwrap().count(), 2);
}

#[test]
fn importing_twice_makes_two_themes() {
    let sandbox = Sandbox::new();
    store(&sandbox, &picture_theme(), &[(PNG, png(1, 1))]);
    export_to_file(&sandbox.themes(), THEME, &sandbox.file()).unwrap();
    assert_ne!(sandbox.import().unwrap().id, sandbox.import().unwrap().id);
    assert_eq!(sandbox.theme_count(), 3);
}

#[test]
fn export_leaves_out_replaced_files_caches_and_window_titles() {
    let sandbox = Sandbox::new();
    let mut source = picture_theme();
    source.assets.push(asset("image", UNUSED));
    source
        .layers
        .push(layer("capture", json!({ "source": "window", "windowId": "77", "windowTitle": "Bank", "fps": 5 })));
    store(&sandbox, &source, &[(PNG, png(1, 1)), (UNUSED, png(2, 2))]);
    let cache = sandbox.themes().join(THEME).join("cache");
    fs::create_dir_all(&cache).unwrap();
    fs::write(cache.join("layer.png"), "cached").unwrap();

    export_to_file(&sandbox.themes(), THEME, &sandbox.file()).unwrap();
    let archive = ZipArchive::new(File::open(sandbox.file()).unwrap()).unwrap();
    let names: BTreeSet<String> = archive.file_names().map(|name| name.unwrap().into_owned()).collect();
    assert_eq!(names, BTreeSet::from([MANIFEST_FILE, THEME_FILE, PNG].map(String::from)));

    let imported = sandbox.import().unwrap();
    let capture = &imported.layers[1].content;
    assert_eq!((&capture["windowId"], &capture["windowTitle"]), (&json!(""), &json!("")));
    assert_eq!((&capture["source"], &capture["fps"]), (&json!("window"), &json!(5)));
}

#[test]
fn a_failed_export_keeps_the_file_it_would_replace() {
    let sandbox = Sandbox::new();
    store(&sandbox, &picture_theme(), &[]);
    fs::write(sandbox.file(), "older export").unwrap();
    assert_eq!(export_to_file(&sandbox.themes(), THEME, &sandbox.file()).unwrap_err(), MISSING_MEDIA);
    assert_eq!(fs::read_to_string(sandbox.file()).unwrap(), "older export");
    assert_eq!(fs::read_dir(&sandbox.0).unwrap().count(), 2);
}

#[test]
fn files_that_are_not_themes_are_refused() {
    let sandbox = Sandbox::new();
    fs::write(sandbox.file(), "not a zip").unwrap();
    sandbox.assert_refused(NOT_A_THEME);
    write_zip(&sandbox.file(), &[("readme.txt", b"hello")]);
    sandbox.assert_refused(NOT_A_THEME);
    write_zip(&sandbox.file(), &[(MANIFEST_FILE, &manifest(1)), (THEME_FILE, b"{}")]);
    sandbox.assert_refused(NOT_A_THEME);
    write_zip(&sandbox.file(), &[(MANIFEST_FILE, &manifest(2))]);
    sandbox.assert_refused(NEWER_FORMAT);
}

#[test]
fn a_damaged_archive_is_refused() {
    let sandbox = Sandbox::new();
    store(&sandbox, &picture_theme(), &[(PNG, png(1, 1))]);
    export_to_file(&sandbox.themes(), THEME, &sandbox.file()).unwrap();
    let mut bytes = fs::read(sandbox.file()).unwrap();
    let at = bytes.windows(4).position(|part| part == [0xDE, 0xAD, 0xBE, 0xEF]).unwrap();
    bytes[at] ^= 0xFF;
    fs::write(sandbox.file(), bytes).unwrap();
    sandbox.assert_refused(NOT_A_THEME);
}

#[test]
fn unsafe_asset_paths_are_refused() {
    let id = "11111111-1111-4111-8111-111111111111";
    for path in [
        "../outside.png".to_string(),
        format!("assets/../{id}.png"),
        format!("/assets/{id}.png"),
        format!("C:\\{id}.png"),
        format!("assets\\{id}.png"),
        format!("assets/{id}.png:stream.png"),
        format!("assets/{id}.exe"),
        format!("assets/{id}.PNG"),
        "assets/CON.png".into(),
        "theme.json".into(),
    ] {
        let sandbox = Sandbox::new();
        let hostile = document(
            vec![layer("media", json!({ "assetPath": path }))],
            vec![ThemeAsset { id: id.into(), kind: "image".into(), path: path.clone() }],
        );
        // theme.json is in the archive anyway; ZipWriter refuses a second one.
        let files: &[(&str, &[u8])] = if path == "theme.json" { &[] } else { &[(&path, b"x")] };
        foreign(&sandbox, &hostile, files);
        sandbox.assert_refused(UNSAFE_CONTENT);
        assert_eq!(fs::read_dir(&sandbox.0).unwrap().count(), 2, "{path}");
    }
}

#[test]
fn a_layer_may_only_name_a_file_that_came_with_the_theme() {
    let sandbox = Sandbox::new();
    foreign(&sandbox, &document(vec![layer("media", json!({ "assetPath": "../../secret.png" }))], vec![]), &[]);
    sandbox.assert_refused(UNSAFE_CONTENT);
    foreign(&sandbox, &document(vec![layer("media", json!({ "assetPath": 7 }))], vec![]), &[]);
    sandbox.assert_refused(UNSAFE_CONTENT);
    foreign(&sandbox, &document(vec![layer("media", json!({ "assetPath": PNG }))], vec![]), &[]);
    sandbox.assert_refused(MISSING_MEDIA);
}

#[test]
fn undeclared_and_missing_files_are_refused() {
    let sandbox = Sandbox::new();
    foreign(&sandbox, &picture_theme(), &[(PNG, &png(1, 1)), ("run.exe", b"MZ")]);
    sandbox.assert_refused(UNSAFE_CONTENT);
    foreign(&sandbox, &picture_theme(), &[(PNG, &png(1, 1)), ("../evil.png", b"x")]);
    sandbox.assert_refused(UNSAFE_CONTENT);
    foreign(&sandbox, &picture_theme(), &[]);
    sandbox.assert_refused(MISSING_MEDIA);
}

#[test]
fn sizes_are_counted_while_unpacking() {
    let sandbox = Sandbox::new();
    // 33 MB of zeros packs into about 32 KB.
    let mut bomb = png(1, 1);
    bomb.resize(MAX_ASSET_BYTES as usize + 1, 0);
    foreign(&sandbox, &picture_theme(), &[(PNG, &bomb)]);
    assert!(fs::metadata(sandbox.file()).unwrap().len() < 1024 * 1024);
    sandbox.assert_refused(TOO_LARGE);

    let names: Vec<String> = (0..MAX_ASSETS + 3).map(|index| format!("{index}")).collect();
    let entries: Vec<(&str, &[u8])> = names.iter().map(|name| (name.as_str(), &b""[..])).collect();
    write_zip(&sandbox.file(), &entries);
    sandbox.assert_refused(TOO_LARGE);
}

#[test]
fn media_must_be_what_its_name_says_and_small_enough_to_draw() {
    let sandbox = Sandbox::new();
    for bytes in [b"MZ\x90\0 a program".to_vec(), Vec::new(), mp4(), png(60_000, 60_000), png(0, 5)] {
        foreign(&sandbox, &picture_theme(), &[(PNG, &bytes)]);
        sandbox.assert_refused(BAD_MEDIA);
    }
    assert!(check_media("a.mp4", &png(1, 1)).is_err());
    assert!(check_media("a.webm", &[0x1A, 0x45, 0xDF, 0xA3]).is_ok());
    // A picture under another picture's extension draws in the editor too.
    assert!(check_media("a.jpg", &webp()).is_ok());
}

#[test]
fn a_gif_is_measured_with_all_its_frames() {
    assert_eq!(gif_frame_count(&gif(10, 3)), Some(3));
    assert_eq!(gif_frame_count(&gif(10, 0)), None);
    assert!(check_media("a.gif", &gif(500, 300)).is_ok());
    assert!(check_media("a.gif", &gif(10_000, 6)).is_err());
}

#[test]
fn oversized_layers_are_refused() {
    let sandbox = Sandbox::new();
    let mut hostile = document(vec![layer("text", json!({ "text": "x" }))], vec![]);
    hostile.layers[0].transform.width = 1e12;
    foreign(&sandbox, &hostile, &[]);
    sandbox.assert_refused(UNSAFE_CONTENT);
}

#[test]
fn fonts_this_computer_lacks_are_named_once() {
    let text = |family: &str| layer("text", json!({ "text": "x", "fontFamily": family }));
    let theme = document(
        vec![text("\"Brand Sans\", sans-serif"), text("segoe ui, sans-serif"), text("Brand Sans"), text("serif")],
        vec![],
    );
    assert_eq!(missing_fonts(&theme, &["Segoe UI".into()]), ["Brand Sans"]);
}

#[test]
fn suggested_names_are_valid_in_windows() {
    assert_eq!(file_name_for("Моя тема: 1/2"), "Моя тема_ 1_2.aiotheme");
    assert_eq!(file_name_for(" ... "), "theme.aiotheme");
    assert_eq!(file_name_for("con"), "_con.aiotheme");
    assert_eq!(file_name_for("COM1.x"), "_COM1.x.aiotheme");
}
