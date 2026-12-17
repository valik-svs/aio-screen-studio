//! Drawing helpers over tiny-skia: CSS colours, the surface a layer paints on,
//! arcs, and the per-pixel operations Canvas 2D gave the frontend for free.

use tiny_skia::{
    Color, FillRule, LineCap, LineJoin, Paint, Path, PathBuilder, Pixmap, PremultipliedColorU8, Rect, Shader,
    Stroke, Transform,
};

/// A CSS colour: `#rgb`, `#rgba`, `#rrggbb`, `#rrggbbaa`, `rgb()`/`rgba()` or a
/// few names. Anything else is `None`, and callers keep the Canvas behaviour
/// of ignoring an unreadable colour.
pub fn parse_color(value: &str) -> Option<Color> {
    let v = value.trim();
    if let Some(hex) = v.strip_prefix('#') {
        let full: String = if hex.len() == 3 || hex.len() == 4 {
            hex.chars().flat_map(|c| [c, c]).collect()
        } else {
            hex.to_string()
        };
        if !(full.len() == 6 || full.len() == 8) || !full.chars().all(|c| c.is_ascii_hexdigit()) {
            return None;
        }
        let byte = |i: usize| u8::from_str_radix(&full[i..i + 2], 16).unwrap_or(0);
        let a = if full.len() == 8 { byte(6) } else { 255 };
        return Some(Color::from_rgba8(byte(0), byte(2), byte(4), a));
    }
    let lower = v.to_ascii_lowercase();
    if let Some(inner) = lower.strip_prefix("rgba(").or_else(|| lower.strip_prefix("rgb(")) {
        let parts: Vec<f32> = inner
            .trim_end_matches(')')
            .split(|c| c == ',' || c == '/' || c == ' ')
            .filter(|p| !p.is_empty())
            .filter_map(|p| p.trim().parse::<f32>().ok())
            .collect();
        if parts.len() >= 3 {
            let a = parts.get(3).copied().unwrap_or(1.0).clamp(0.0, 1.0);
            return Color::from_rgba(
                (parts[0] / 255.0).clamp(0.0, 1.0),
                (parts[1] / 255.0).clamp(0.0, 1.0),
                (parts[2] / 255.0).clamp(0.0, 1.0),
                a,
            );
        }
        return None;
    }
    match lower.as_str() {
        "white" => Some(Color::WHITE),
        "black" => Some(Color::BLACK),
        "transparent" => Some(Color::TRANSPARENT),
        _ => None,
    }
}

pub fn color_or(value: &str, fallback: Color) -> Color {
    parse_color(value).unwrap_or(fallback)
}

pub fn rgb8(c: Color) -> [f32; 3] {
    [c.red() * 255.0, c.green() * 255.0, c.blue() * 255.0]
}

/// Where a layer paints: its own pixmap in layer-local coordinates.
///
/// `base` maps the layer's logical box (`w × h`, in panel pixels) onto the
/// pixmap; it is a plain scale, below 1 only for a box too large to keep at
/// full size.
pub struct Surface<'a> {
    pub pm: &'a mut Pixmap,
    pub base: Transform,
    pub w: f32,
    pub h: f32,
}

pub fn paint(color: Color, alpha: f32) -> Paint<'static> {
    let mut c = color;
    c.apply_opacity(alpha.clamp(0.0, 1.0));
    let mut p = Paint::default();
    p.shader = Shader::SolidColor(c);
    p.anti_alias = true;
    p
}

impl Surface<'_> {
    pub fn fill(&mut self, path: &Path, color: Color, alpha: f32) {
        self.fill_with(path, color, alpha, Transform::identity());
    }

    pub fn fill_with(&mut self, path: &Path, color: Color, alpha: f32, local: Transform) {
        if alpha <= 0.0 {
            return;
        }
        self.pm
            .fill_path(path, &paint(color, alpha), FillRule::Winding, self.base.pre_concat(local), None);
    }

    pub fn stroke(&mut self, path: &Path, color: Color, alpha: f32, width: f32, cap: LineCap) {
        if alpha <= 0.0 || width <= 0.0 {
            return;
        }
        let stroke = Stroke { width, line_cap: cap, line_join: LineJoin::Round, ..Stroke::default() };
        self.pm.stroke_path(path, &paint(color, alpha), &stroke, self.base, None);
    }

    pub fn fill_rect(&mut self, x: f32, y: f32, w: f32, h: f32, color: Color, alpha: f32) {
        if let Some(rect) = Rect::from_xywh(x, y, w.max(0.0), h.max(0.0)) {
            if alpha > 0.0 {
                self.pm.fill_rect(rect, &paint(color, alpha), self.base, None);
            }
        }
    }

    /// Draws a pixmap stretched over the logical rectangle `x, y, w, h`.
    pub fn draw_scaled(&mut self, src: &Pixmap, x: f32, y: f32, w: f32, h: f32, alpha: f32, smooth: bool) {
        if src.width() == 0 || src.height() == 0 || alpha <= 0.0 {
            return;
        }
        let t = self
            .base
            .pre_translate(x, y)
            .pre_scale(w / src.width() as f32, h / src.height() as f32);
        let paint = tiny_skia::PixmapPaint {
            opacity: alpha.clamp(0.0, 1.0),
            quality: if smooth { tiny_skia::FilterQuality::Bilinear } else { tiny_skia::FilterQuality::Nearest },
            ..Default::default()
        };
        self.pm.draw_pixmap(0, 0, src.as_ref(), &paint, t, None);
    }
}

pub fn circle(cx: f32, cy: f32, r: f32) -> Option<Path> {
    PathBuilder::from_circle(cx, cy, r.max(0.01))
}

/// An open arc from `start` to `end` radians, clockwise in screen terms (as
/// Canvas `arc` with `anticlockwise = false`), built from cubic segments.
pub fn arc(cx: f32, cy: f32, r: f32, start: f32, end: f32) -> Option<Path> {
    let mut pb = PathBuilder::new();
    let sweep = end - start;
    if sweep.abs() < 1e-6 {
        return None;
    }
    let segments = ((sweep.abs() / std::f32::consts::FRAC_PI_2).ceil() as usize).max(1);
    let step = sweep / segments as f32;
    let k = 4.0 / 3.0 * (step / 4.0).tan();
    let mut a0 = start;
    pb.move_to(cx + r * a0.cos(), cy + r * a0.sin());
    for _ in 0..segments {
        let a1 = a0 + step;
        let (c0, s0, c1, s1) = (a0.cos(), a0.sin(), a1.cos(), a1.sin());
        pb.cubic_to(
            cx + r * (c0 - k * s0),
            cy + r * (s0 + k * c0),
            cx + r * (c1 + k * s1),
            cy + r * (s1 - k * c1),
            cx + r * c1,
            cy + r * s1,
        );
        a0 = a1;
    }
    pb.finish()
}

pub fn polyline(points: &[(f32, f32)], close: bool) -> Option<Path> {
    let mut pb = PathBuilder::new();
    for (i, &(x, y)) in points.iter().enumerate() {
        if i == 0 {
            pb.move_to(x, y);
        } else {
            pb.line_to(x, y);
        }
    }
    if close {
        pb.close();
    }
    pb.finish()
}

/// Multiplies every pixel by `keep`: Canvas `destination-out` with a fill of
/// alpha `1 - keep`, which is how trails fade.
pub fn fade(pm: &mut Pixmap, keep: f32) {
    let k = (keep.clamp(0.0, 1.0) * 256.0) as u32;
    for byte in pm.data_mut() {
        *byte = ((*byte as u32 * k) >> 8) as u8;
    }
}

/// Builds a premultiplied pixmap from straight RGBA bytes.
pub fn pixmap_from_rgba(width: u32, height: u32, rgba: &[u8]) -> Option<Pixmap> {
    let mut pm = Pixmap::new(width, height)?;
    for (dst, src) in pm.pixels_mut().iter_mut().zip(rgba.chunks_exact(4)) {
        let a = src[3] as u16;
        let m = |c: u8| ((c as u16 * a + 127) / 255) as u8;
        *dst = PremultipliedColorU8::from_rgba(m(src[0]), m(src[1]), m(src[2]), src[3]).unwrap_or(PremultipliedColorU8::TRANSPARENT);
    }
    Some(pm)
}

/// Gaussian blur of a pixmap, as three box blurs (the CSS `blur()` sigma).
pub fn blur(pm: &mut Pixmap, sigma: f32) {
    if sigma < 0.5 {
        return;
    }
    let (w, h) = (pm.width() as usize, pm.height() as usize);
    let boxes = boxes_for_gauss(sigma, 3);
    let mut a: Vec<[f32; 4]> = pm
        .pixels()
        .iter()
        .map(|p| [p.red() as f32, p.green() as f32, p.blue() as f32, p.alpha() as f32])
        .collect();
    let mut b = a.clone();
    for r in boxes {
        let r = (r - 1) / 2;
        box_pass(&a, &mut b, w, h, r, true);
        box_pass(&b, &mut a, w, h, r, false);
    }
    for (dst, src) in pm.pixels_mut().iter_mut().zip(a.iter()) {
        let al = src[3].round().clamp(0.0, 255.0) as u8;
        let c = |v: f32| (v.round().clamp(0.0, al as f32)) as u8;
        *dst = PremultipliedColorU8::from_rgba(c(src[0]), c(src[1]), c(src[2]), al)
            .unwrap_or(PremultipliedColorU8::TRANSPARENT);
    }
}

fn boxes_for_gauss(sigma: f32, n: usize) -> Vec<usize> {
    let ideal = ((12.0 * sigma * sigma / n as f32) + 1.0).sqrt();
    let mut wl = ideal.floor() as usize;
    if wl % 2 == 0 {
        wl = wl.saturating_sub(1).max(1);
    }
    let wu = wl + 2;
    let m_ideal = (12.0 * sigma * sigma - (n * wl * wl) as f32 - (4 * n * wl) as f32 - (3 * n) as f32)
        / (-4.0 * wl as f32 - 4.0);
    let m = m_ideal.round().max(0.0) as usize;
    (0..n).map(|i| if i < m { wl } else { wu }).collect()
}

fn box_pass(src: &[[f32; 4]], dst: &mut [[f32; 4]], w: usize, h: usize, r: usize, horizontal: bool) {
    let (outer, inner) = if horizontal { (h, w) } else { (w, h) };
    let at = |o: usize, i: usize| if horizontal { o * w + i } else { i * w + o };
    let norm = 1.0 / (2 * r + 1) as f32;
    for o in 0..outer {
        let mut acc = [0f32; 4];
        // Edges count as transparent, like the blur of a canvas drawing.
        for i in 0..=r.min(inner - 1) {
            let p = src[at(o, i)];
            for c in 0..4 {
                acc[c] += p[c];
            }
        }
        for i in 0..inner {
            for c in 0..4 {
                dst[at(o, i)][c] = acc[c] * norm;
            }
            let add = i + r + 1;
            if add < inner {
                let p = src[at(o, add)];
                for c in 0..4 {
                    acc[c] += p[c];
                }
            }
            if i >= r {
                let p = src[at(o, i - r)];
                for c in 0..4 {
                    acc[c] -= p[c];
                }
            }
        }
    }
}

/// The pixels of `pm` as straight RGBA, each channel 0–255 in f32.
pub fn unpremultiply(p: PremultipliedColorU8) -> [f32; 4] {
    let a = p.alpha() as f32;
    if a == 0.0 {
        return [0.0, 0.0, 0.0, 0.0];
    }
    let k = 255.0 / a;
    [p.red() as f32 * k, p.green() as f32 * k, p.blue() as f32 * k, a]
}

pub fn premultiply(c: [f32; 4]) -> PremultipliedColorU8 {
    let a = c[3].round().clamp(0.0, 255.0);
    let k = a / 255.0;
    let ch = |v: f32| (v.clamp(0.0, 255.0) * k).round().min(a) as u8;
    PremultipliedColorU8::from_rgba(ch(c[0]), ch(c[1]), ch(c[2]), a as u8).unwrap_or(PremultipliedColorU8::TRANSPARENT)
}
