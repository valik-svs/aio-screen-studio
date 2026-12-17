//! Text with the system's own fonts: looked up by family through fontdb,
//! shaped with rustybuzz (so kerning matches what the browser draws), and
//! filled as outlines through tiny-skia.
//!
//! A character the chosen font lacks is taken from the first fallback font
//! that has it, the way the browser falls back: Matrix katakana in Consolas
//! comes out of MS Gothic, for instance.

use std::collections::HashMap;
use std::sync::Arc;

use rustybuzz::ttf_parser::{self, GlyphId, OutlineBuilder};
use tiny_skia::{Color, LineCap, LineJoin, Path, PathBuilder, Stroke, Transform};

use super::canvas::{paint, Surface};

#[derive(Clone, Debug, PartialEq)]
pub struct FontSpec {
    /// The CSS family list, e.g. "Segoe UI, sans-serif".
    pub family: String,
    pub size: f32,
    pub bold: bool,
    pub italic: bool,
}

impl FontSpec {
    pub fn new(family: &str, size: f32) -> Self {
        Self { family: family.into(), size, bold: false, italic: false }
    }
}

#[derive(Clone, Copy, PartialEq)]
pub enum Align {
    Left,
    Center,
    Right,
}

#[derive(Clone, Copy, PartialEq)]
pub enum Baseline {
    Middle,
    Top,
}

struct FaceData {
    data: Arc<Vec<u8>>,
    index: u32,
    upem: f32,
    /// Ascender and descender (negative), in font units.
    ascender: f32,
    descender: f32,
    /// Weight and italic actually present in the file, for synthesis.
    weight: u16,
    italic: bool,
}

/// One shaped glyph: which face, which glyph, pen position in pixels.
struct Placed {
    face: fontdb::ID,
    glyph: u16,
    x: f32,
    y: f32,
}

pub struct ShapedLine {
    glyphs: Vec<Placed>,
    pub width: f32,
    size: f32,
    primary: fontdb::ID,
    synth_bold: bool,
    synth_italic: bool,
}

const FALLBACKS: &[&str] = &["Segoe UI", "Segoe UI Symbol", "MS Gothic", "Yu Gothic", "Arial", "Segoe UI Emoji"];

pub struct Fonts {
    db: fontdb::Database,
    faces: HashMap<fontdb::ID, FaceData>,
    lookups: HashMap<(String, bool, bool), Option<fontdb::ID>>,
    outlines: HashMap<(fontdb::ID, u16), Option<Path>>,
    coverage: HashMap<(fontdb::ID, char), bool>,
    fallback_ids: Vec<fontdb::ID>,
}

impl Fonts {
    /// System fonts plus the ones the user added in the app's settings, which
    /// live in one folder beside the themes.
    pub fn with_user_fonts(dir: Option<&std::path::Path>) -> Self {
        let mut db = fontdb::Database::new();
        db.load_system_fonts();
        if let Some(dir) = dir.filter(|d| d.is_dir()) {
            db.load_fonts_dir(dir);
        }
        let mut fonts = Self {
            db,
            faces: HashMap::new(),
            lookups: HashMap::new(),
            outlines: HashMap::new(),
            coverage: HashMap::new(),
            fallback_ids: Vec::new(),
        };
        let ids: Vec<fontdb::ID> = FALLBACKS
            .iter()
            .filter_map(|family| fonts.lookup(family, false, false))
            .collect();
        fonts.fallback_ids = ids;
        fonts
    }

    pub fn has_any(&self) -> bool {
        self.db.len() > 0
    }

    fn lookup(&mut self, family: &str, bold: bool, italic: bool) -> Option<fontdb::ID> {
        let key = (family.to_ascii_lowercase(), bold, italic);
        if let Some(found) = self.lookups.get(&key) {
            return *found;
        }
        let families: Vec<fontdb::Family> = family
            .split(',')
            .map(|f| f.trim().trim_matches(|c| c == '"' || c == '\''))
            .filter(|f| !f.is_empty())
            .map(|f| match f.to_ascii_lowercase().as_str() {
                "sans-serif" | "system-ui" => fontdb::Family::Name("Arial"),
                "serif" => fontdb::Family::Name("Times New Roman"),
                "monospace" => fontdb::Family::Name("Consolas"),
                "fantasy" => fontdb::Family::Name("Impact"),
                "cursive" => fontdb::Family::Name("Comic Sans MS"),
                _ => fontdb::Family::Name(f),
            })
            .collect();
        let query = fontdb::Query {
            families: &families,
            weight: if bold { fontdb::Weight::BOLD } else { fontdb::Weight::NORMAL },
            stretch: fontdb::Stretch::Normal,
            style: if italic { fontdb::Style::Italic } else { fontdb::Style::Normal },
        };
        let mut id = self.db.query(&query);
        if id.is_none() {
            id = self.db.query(&fontdb::Query { families: &[fontdb::Family::SansSerif], ..query });
        }
        if let Some(id) = id {
            self.load_face(id);
            if !self.faces.contains_key(&id) {
                self.lookups.insert(key, None);
                return None;
            }
        }
        self.lookups.insert(key, id);
        id
    }

    fn load_face(&mut self, id: fontdb::ID) {
        if self.faces.contains_key(&id) {
            return;
        }
        let info = self.db.face(id).map(|f| (f.weight.0, f.style != fontdb::Style::Normal));
        let loaded = self.db.with_face_data(id, |data, index| {
            let face = ttf_parser::Face::parse(data, index).ok()?;
            Some(FaceData {
                upem: face.units_per_em() as f32,
                ascender: face.ascender() as f32,
                descender: face.descender() as f32,
                data: Arc::new(data.to_vec()),
                index,
                weight: info.map(|i| i.0).unwrap_or(400),
                italic: info.map(|i| i.1).unwrap_or(false),
            })
        });
        if let Some(Some(face)) = loaded {
            self.faces.insert(id, face);
        }
    }

    fn has_glyph(&mut self, id: fontdb::ID, c: char) -> bool {
        if let Some(&known) = self.coverage.get(&(id, c)) {
            return known;
        }
        let Some(face) = self.faces.get(&id) else { return false };
        let has = ttf_parser::Face::parse(&face.data, face.index)
            .ok()
            .and_then(|f| f.glyph_index(c))
            .is_some();
        if self.coverage.len() > 16384 {
            self.coverage.clear();
        }
        self.coverage.insert((id, c), has);
        has
    }

    /// Shapes one line, switching to a fallback font for runs the primary lacks.
    pub fn shape(&mut self, text: &str, spec: &FontSpec) -> Option<ShapedLine> {
        let primary = self.lookup(&spec.family, spec.bold, spec.italic)?;
        // Split into runs of characters that one face can draw.
        let mut runs: Vec<(fontdb::ID, String)> = Vec::new();
        for c in text.chars() {
            let face = if c.is_whitespace() || self.has_glyph(primary, c) {
                primary
            } else {
                let ids = self.fallback_ids.clone();
                ids.into_iter().find(|&id| self.has_glyph(id, c)).unwrap_or(primary)
            };
            match runs.last_mut() {
                Some((id, s)) if *id == face => s.push(c),
                _ => runs.push((face, c.to_string())),
            }
        }

        let mut glyphs = Vec::new();
        let mut pen = 0.0f32;
        for (id, run) in runs {
            let Some(data) = self.faces.get(&id) else { continue };
            let Some(face) = rustybuzz::Face::from_slice(&data.data, data.index) else { continue };
            let scale = spec.size / data.upem;
            let mut buffer = rustybuzz::UnicodeBuffer::new();
            buffer.push_str(&run);
            let shaped = rustybuzz::shape(&face, &[], buffer);
            for (info, pos) in shaped.glyph_infos().iter().zip(shaped.glyph_positions()) {
                glyphs.push(Placed {
                    face: id,
                    glyph: info.glyph_id as u16,
                    x: pen + pos.x_offset as f32 * scale,
                    y: -(pos.y_offset as f32) * scale,
                });
                pen += pos.x_advance as f32 * scale;
            }
        }
        let face = &self.faces[&primary];
        Some(ShapedLine {
            glyphs,
            width: pen,
            size: spec.size,
            primary,
            synth_bold: spec.bold && face.weight < 600,
            synth_italic: spec.italic && !face.italic,
        })
    }

    pub fn measure(&mut self, text: &str, spec: &FontSpec) -> f32 {
        self.shape(text, spec).map(|l| l.width).unwrap_or(0.0)
    }

    /// Canvas `textBaseline` offset: from the y given to the alphabetic baseline.
    fn baseline_offset(&self, line: &ShapedLine, baseline: Baseline) -> f32 {
        let face = &self.faces[&line.primary];
        let span = (face.ascender - face.descender).max(1.0);
        let em_ascent = line.size * face.ascender / span;
        let em_descent = line.size * -face.descender / span;
        match baseline {
            Baseline::Middle => (em_ascent - em_descent) / 2.0,
            Baseline::Top => em_ascent,
        }
    }

    fn outline(&mut self, face: fontdb::ID, glyph: u16) -> Option<Path> {
        if let Some(found) = self.outlines.get(&(face, glyph)) {
            return found.clone();
        }
        let path = self.faces.get(&face).and_then(|data| {
            let parsed = ttf_parser::Face::parse(&data.data, data.index).ok()?;
            let mut builder = Outline(PathBuilder::new());
            parsed.outline_glyph(GlyphId(glyph), &mut builder)?;
            builder.0.finish()
        });
        if self.outlines.len() > 4096 {
            self.outlines.clear();
        }
        self.outlines.insert((face, glyph), path.clone());
        path
    }

    /// Fills a shaped line with its anchor at `x` (per `align`) and `y` (per `baseline`).
    pub fn draw_line(
        &mut self,
        s: &mut Surface,
        line: &ShapedLine,
        x: f32,
        y: f32,
        align: Align,
        baseline: Baseline,
        color: Color,
        alpha: f32,
    ) {
        let left = match align {
            Align::Left => x,
            Align::Center => x - line.width / 2.0,
            Align::Right => x - line.width,
        };
        let base_y = y + self.baseline_offset(line, baseline);
        let fill = paint(color, alpha);
        for g in &line.glyphs {
            let Some(path) = self.outline(g.face, g.glyph) else { continue };
            let scale = line.size / self.faces[&g.face].upem;
            // Font units are y-up; an italic the font lacks is slanted like the browser does.
            let skew = if line.synth_italic { -0.2 } else { 0.0 };
            let t = s
                .base
                .pre_translate(left + g.x, base_y + g.y)
                .pre_concat(Transform::from_row(1.0, 0.0, skew, 1.0, 0.0, 0.0))
                .pre_scale(scale, -scale);
            s.pm.fill_path(&path, &fill, tiny_skia::FillRule::Winding, t, None);
            if line.synth_bold {
                let stroke = Stroke {
                    width: line.size * 0.035 / scale,
                    line_join: LineJoin::Round,
                    line_cap: LineCap::Round,
                    ..Stroke::default()
                };
                s.pm.stroke_path(&path, &fill, &stroke, t, None);
            }
        }
    }

    /// The line's letters as outlines in the caller's coordinates, placed as
    /// `draw_line` places them, with the extra stroke width a synthetic bold
    /// adds. For outlines, shadows and plates that need the letters' shape.
    pub fn place_line(&mut self, line: &ShapedLine, x: f32, y: f32, align: Align, baseline: Baseline) -> (Vec<Path>, f32) {
        let left = match align {
            Align::Left => x,
            Align::Center => x - line.width / 2.0,
            Align::Right => x - line.width,
        };
        let base_y = y + self.baseline_offset(line, baseline);
        let skew = if line.synth_italic { -0.2 } else { 0.0 };
        let mut paths = Vec::with_capacity(line.glyphs.len());
        for g in &line.glyphs {
            let Some(path) = self.outline(g.face, g.glyph) else { continue };
            let scale = line.size / self.faces[&g.face].upem;
            let t = Transform::from_translate(left + g.x, base_y + g.y)
                .pre_concat(Transform::from_row(1.0, 0.0, skew, 1.0, 0.0, 0.0))
                .pre_scale(scale, -scale);
            if let Some(placed) = path.transform(t) {
                paths.push(placed);
            }
        }
        (paths, if line.synth_bold { line.size * 0.035 } else { 0.0 })
    }

    /// Shape and draw in one step, as `fillText`.
    pub fn fill_text(
        &mut self,
        s: &mut Surface,
        text: &str,
        spec: &FontSpec,
        x: f32,
        y: f32,
        align: Align,
        baseline: Baseline,
        color: Color,
        alpha: f32,
    ) {
        if let Some(line) = self.shape(text, spec) {
            self.draw_line(s, &line, x, y, align, baseline, color, alpha);
        }
    }
}

struct Outline(PathBuilder);

impl OutlineBuilder for Outline {
    fn move_to(&mut self, x: f32, y: f32) {
        self.0.move_to(x, y);
    }
    fn line_to(&mut self, x: f32, y: f32) {
        self.0.line_to(x, y);
    }
    fn quad_to(&mut self, x1: f32, y1: f32, x: f32, y: f32) {
        self.0.quad_to(x1, y1, x, y);
    }
    fn curve_to(&mut self, x1: f32, y1: f32, x2: f32, y2: f32, x: f32, y: f32) {
        self.0.cubic_to(x1, y1, x2, y2, x, y);
    }
    fn close(&mut self) {
        self.0.close();
    }
}
