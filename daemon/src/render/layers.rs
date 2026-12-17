//! Text, media and metrics layers: ports of the frontend's `drawTextLayer`,
//! `drawMediaLayer` and `drawMetricsLayer`, drawing in layer-local coordinates.

use chrono::{Datelike, Local, Timelike};
use tiny_skia::{Color, LineCap, Pixmap, PremultipliedColorU8};

use super::canvas::{arc, circle, color_or, parse_color, polyline, premultiply, unpremultiply, Surface};
use super::media::{Channel, MediaCache};
use super::text::{Align, Baseline, FontSpec, Fonts};
use super::theme::{fit_rect, noise, Content, Layer};
use super::Inputs;
use crate::telemetry::TelemetrySnapshot;

// ---------------------------------------------------------------- metrics

pub struct MetricDef {
    pub key: &'static str,
    pub unit: &'static str,
    pub min: f32,
    pub max: f32,
    pub gpu: bool,
}

pub const METRICS: &[MetricDef] = &[
    MetricDef { key: "cpu_usage", unit: "%", min: 0.0, max: 100.0, gpu: false },
    MetricDef { key: "cpu_freq", unit: "MHz", min: 0.0, max: 6000.0, gpu: false },
    MetricDef { key: "cpu_temp", unit: "°C", min: 0.0, max: 100.0, gpu: false },
    MetricDef { key: "gpu_usage", unit: "%", min: 0.0, max: 100.0, gpu: true },
    MetricDef { key: "gpu_freq", unit: "MHz", min: 0.0, max: 3000.0, gpu: true },
    MetricDef { key: "gpu_temp", unit: "°C", min: 0.0, max: 100.0, gpu: true },
    MetricDef { key: "gpu_power", unit: "W", min: 0.0, max: 500.0, gpu: true },
];

pub fn metric_def(key: &str) -> &'static MetricDef {
    METRICS.iter().find(|m| m.key == key).unwrap_or(&METRICS[0])
}

/// As the frontend's `metricValue`: a sensor reporting 0 for its whole group
/// (or a CPU temperature of 0) has no source, which is not the same as zero.
pub fn metric_value(snapshot: Option<&TelemetrySnapshot>, key: &str) -> Option<f32> {
    let s = snapshot?;
    if key == "cpu_temp" {
        return (s.cpu_temp > 0.0).then_some(s.cpu_temp);
    }
    if metric_def(key).gpu && s.gpu_usage == 0.0 && s.gpu_freq == 0.0 && s.gpu_temp == 0.0 && s.gpu_power == 0.0 {
        return None;
    }
    let v = match key {
        "cpu_usage" => s.cpu_usage,
        "cpu_freq" => s.cpu_freq,
        "gpu_usage" => s.gpu_usage,
        "gpu_freq" => s.gpu_freq,
        "gpu_temp" => s.gpu_temp,
        "gpu_power" => s.gpu_power,
        _ => s.cpu_usage,
    };
    v.is_finite().then_some(v)
}

const UI_FONT: &str = "Segoe UI, sans-serif";
fn muted() -> Color {
    Color::from_rgba8(0x8a, 0x93, 0xa3, 255)
}

pub fn draw_metrics(s: &mut Surface, fonts: &mut Fonts, layer: &Layer, inputs: &Inputs) {
    let c = &layer.content;
    let (width, height) = (layer.transform.width, layer.transform.height);
    let metric = c.text("metric", "cpu_usage");
    let def = metric_def(&metric);
    let style = match c.text("style", "circular").as_str() {
        "bar" => "bar",
        "graph" => "graph",
        "oscilloscope" => "oscilloscope",
        _ => "circular",
    };
    let min = c.num("min", def.min);
    let max = c.num("max", def.max);
    let color = color_or(&c.text("color", "#4da3ff"), Color::from_rgba8(0x4d, 0xa3, 0xff, 255));
    let track = color_or(&c.text("track", "#1d2430"), Color::from_rgba8(0x1d, 0x24, 0x30, 255));
    let thickness = c.num("thickness", 14.0).max(1.0);
    let show_value = c.not_false("showValue");
    let decimals = c.num("decimals", 0.0).round().clamp(0.0, 2.0) as usize;
    let show_unit = c.not_false("showUnit");
    let value_size = c.num("valueSize", 0.0).clamp(0.0, 72.0);
    let history_seconds = c.num("historySeconds", 60.0).round().clamp(10.0, 120.0) as usize;
    let value_font = |automatic: f32| if value_size > 0.0 { value_size } else { automatic };

    let Some(value) = metric_value(inputs.telemetry, &metric) else {
        // No reading: keep the indicator's silhouette, invent nothing.
        if style == "circular" {
            if let Some(p) = arc(width / 2.0, height / 2.0, (width.min(height) / 2.0 - thickness / 2.0).max(1.0), 0.0, std::f32::consts::TAU) {
                s.stroke(&p, track, 1.0, thickness, LineCap::Butt);
            }
        } else if style == "bar" {
            let bh = height.min(thickness * 2.0);
            s.fill_rect(0.0, (height - bh) / 2.0, width, bh, track, 1.0);
        } else {
            stroke_frame(s, width, height, track);
        }
        let size = (width.min(height) / 6.0).floor().clamp(9.0, 14.0);
        fonts.fill_text(s, "No data", &FontSpec::new(UI_FONT, size), width / 2.0, height / 2.0, Align::Center, Baseline::Middle, muted(), 1.0);
        return;
    };

    let span = max - min;
    let ratio = if span > 0.0 { ((value - min) / span).clamp(0.0, 1.0) } else { 0.0 };
    let value_text = format!("{:.*}{}", decimals, value, if show_unit { def.unit } else { "" });

    if style == "graph" || style == "oscilloscope" {
        let samples: Vec<f32> = inputs.history.samples(&metric).into_iter().flatten().collect();
        let keep = (width.round() as usize).min(history_seconds).max(8);
        let points: Vec<f32> = samples[samples.len().saturating_sub(keep)..].to_vec();
        stroke_frame(s, width, height, track);
        if points.len() < 2 {
            let size = (width.min(height) / 6.0).floor().clamp(9.0, 13.0);
            fonts.fill_text(s, "Collecting…", &FontSpec::new(UI_FONT, size), width / 2.0, height / 2.0, Align::Center, Baseline::Middle, muted(), 1.0);
            return;
        }
        let step_x = width / (points.len() - 1) as f32;
        let to_y = |v: f32| {
            let n = if span > 0.0 { (v - min) / span } else { 0.0 };
            height - n.clamp(0.0, 1.0) * height
        };
        if style == "graph" {
            let mut pts = vec![(0.0, height)];
            pts.extend(points.iter().enumerate().map(|(i, &v)| (i as f32 * step_x, to_y(v))));
            pts.push((width, height));
            if let Some(p) = polyline(&pts, true) {
                s.fill(&p, color, 0.28);
            }
        } else if let Some(p) = polyline(&[(0.0, height / 2.0), (width, height / 2.0)], false) {
            s.stroke(&p, track, 1.0, 1.0, LineCap::Butt);
        }
        let baseline = points.iter().sum::<f32>() / points.len() as f32;
        let amplitude = (span * 0.08).max(1.0);
        let line: Vec<(f32, f32)> = points
            .iter()
            .enumerate()
            .map(|(i, &v)| {
                let y = if style == "graph" {
                    to_y(v)
                } else {
                    height / 2.0 - ((v - baseline) / amplitude).clamp(-1.0, 1.0) * height * 0.38
                };
                (i as f32 * step_x, y)
            })
            .collect();
        if let Some(p) = polyline(&line, false) {
            s.stroke(&p, color, 1.0, thickness.min((height / 6.0).max(1.0)).max(1.0), LineCap::Butt);
        }
        if show_value {
            let size = value_font((height / 4.0).floor().clamp(10.0, 20.0));
            fonts.fill_text(s, &value_text, &FontSpec::new(UI_FONT, size), 6.0, 5.0, Align::Left, Baseline::Top, Color::WHITE, 1.0);
        }
        return;
    }

    if style == "bar" {
        let bh = height.min(thickness * 2.0);
        let top = (height - bh) / 2.0;
        s.fill_rect(0.0, top, width, bh, track, 1.0);
        s.fill_rect(0.0, top, width * ratio, bh, color, 1.0);
        if show_value {
            let size = value_font((bh * 0.6).floor().clamp(9.0, 20.0));
            fonts.fill_text(s, &value_text, &FontSpec::new(UI_FONT, size), width / 2.0, top + bh / 2.0, Align::Center, Baseline::Middle, Color::WHITE, 1.0);
        }
        return;
    }

    let (cx, cy) = (width / 2.0, height / 2.0);
    let radius = (width.min(height) / 2.0 - thickness / 2.0).max(1.0);
    let start = -std::f32::consts::FRAC_PI_2;
    if let Some(p) = arc(cx, cy, radius, 0.0, std::f32::consts::TAU) {
        s.stroke(&p, track, 1.0, thickness, LineCap::Butt);
    }
    if ratio > 0.0 {
        if let Some(p) = arc(cx, cy, radius, start, start + std::f32::consts::TAU * ratio) {
            s.stroke(&p, color, 1.0, thickness, LineCap::Butt);
        }
    }
    if show_value {
        let size = value_font((radius * 0.5).floor().max(10.0));
        fonts.fill_text(s, &value_text, &FontSpec::new(UI_FONT, size), cx, cy, Align::Center, Baseline::Middle, Color::WHITE, 1.0);
    }
}

fn stroke_frame(s: &mut Surface, width: f32, height: f32, color: Color) {
    let (w, h) = ((width - 1.0).max(1.0), (height - 1.0).max(1.0));
    if let Some(p) = polyline(&[(0.5, 0.5), (0.5 + w, 0.5), (0.5 + w, 0.5 + h), (0.5, 0.5 + h)], true) {
        s.stroke(&p, color, 1.0, 1.0, LineCap::Butt);
    }
}

// ---------------------------------------------------------------- text

const DAYS: [&str; 7] = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const MONTHS: [&str; 12] = [
    "January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December",
];

/// Replaces `{TOKEN}` case-insensitively, as the frontend's `/\{TOKEN\}/gi`.
fn replace_token(text: &str, token: &str, value: &str) -> String {
    let needle = format!("{{{}}}", token.to_ascii_lowercase());
    let lower = text.to_ascii_lowercase();
    if !lower.contains(&needle) {
        return text.to_string();
    }
    let mut out = String::with_capacity(text.len());
    let mut i = 0;
    while let Some(pos) = lower[i..].find(&needle) {
        out.push_str(&text[i..i + pos]);
        out.push_str(value);
        i += pos + needle.len();
    }
    out.push_str(&text[i..]);
    out
}

/// The frontend's `resolveDynamicText`.
pub fn resolve_text(template: &str, snapshot: Option<&TelemetrySnapshot>) -> String {
    if !template.contains('{') {
        return template.to_string();
    }
    let now = Local::now();
    let mut s = template.to_string();
    for (token, metric) in [
        ("CPU_FREQ", "cpu_freq"),
        ("CPU_TEMP", "cpu_temp"),
        ("CPU", "cpu_usage"),
        ("GPU_FREQ", "gpu_freq"),
        ("GPU_TEMP", "gpu_temp"),
        ("GPU_POWER", "gpu_power"),
        ("GPU", "gpu_usage"),
    ] {
        let value = metric_value(snapshot, metric).map(|v| format!("{}", v.round() as i64)).unwrap_or_else(|| "—".into());
        s = replace_token(&s, token, &value);
    }
    let (h, m, sec) = (now.hour(), now.minute(), now.second());
    let h12 = if h % 12 == 0 { 12 } else { h % 12 };
    let ampm = if h >= 12 { "PM" } else { "AM" };
    let (dd, mm, yyyy) = (now.day(), now.month(), now.year());
    s = replace_token(&s, "HH:MM:SS", &format!("{h:02}:{m:02}:{sec:02}"));
    s = replace_token(&s, "HH:MM", &format!("{h:02}:{m:02}"));
    s = replace_token(&s, "time", &format!("{h:02}:{m:02}"));
    // {hh:mm A} also matches with no space before A in the frontend's pattern.
    s = replace_token(&s, "hh:mm A", &format!("{h12:02}:{m:02} {ampm}"));
    s = replace_token(&s, "hh:mmA", &format!("{h12:02}:{m:02} {ampm}"));
    s = replace_token(&s, "DD.MM.YYYY", &format!("{dd:02}.{mm:02}.{yyyy}"));
    s = replace_token(&s, "DD-MM-YYYY", &format!("{dd:02}-{mm:02}-{yyyy}"));
    s = replace_token(&s, "date", &format!("{dd:02}.{mm:02}.{yyyy}"));
    s = replace_token(&s, "DD.MM", &format!("{dd:02}.{mm:02}"));
    s = replace_token(&s, "DD-MM", &format!("{dd:02}-{mm:02}"));
    s = replace_token(&s, "DAY", DAYS[now.weekday().num_days_from_sunday() as usize]);
    s = replace_token(&s, "MONTH", MONTHS[now.month0() as usize]);
    s
}

pub fn draw_text(s: &mut Surface, fonts: &mut Fonts, layer: &Layer, inputs: &Inputs) {
    let c = &layer.content;
    let raw = c.text("text", "");
    if raw.is_empty() {
        return;
    }
    let text = resolve_text(&raw, inputs.telemetry);
    let (width, height) = (layer.transform.width, layer.transform.height);
    let spec = FontSpec {
        family: c.text("fontFamily", "Segoe UI, sans-serif"),
        size: c.num("fontSize", 22.0).max(1.0),
        bold: c.flag("bold"),
        italic: c.flag("italic"),
    };
    let color = color_or(&c.text("color", "#ffffff"), Color::WHITE);
    let align = match c.text("align", "center").as_str() {
        "left" | "start" => Align::Left,
        "right" | "end" => Align::Right,
        _ => Align::Center,
    };
    let padding = 6.0;
    let usable = (width - padding * 2.0).max(1.0);

    // wrapText: break on spaces where a line would grow past the box.
    let mut lines: Vec<String> = Vec::new();
    for raw_line in text.split('\n') {
        if raw_line.is_empty() {
            lines.push(String::new());
            continue;
        }
        let mut current = String::new();
        for word in raw_line.split(' ') {
            let test = if current.is_empty() { word.to_string() } else { format!("{current} {word}") };
            if fonts.measure(&test, &spec) > usable && !current.is_empty() {
                lines.push(std::mem::replace(&mut current, word.to_string()));
            } else {
                current = test;
            }
        }
        if !current.is_empty() {
            lines.push(current);
        }
    }
    if lines.is_empty() {
        lines.push(String::new());
    }

    let line_height = spec.size * 1.25;
    let total = lines.len() as f32 * line_height;
    let start_y = (padding + line_height / 2.0).max((height - total) / 2.0 + line_height / 2.0);
    let x = match align {
        Align::Center => width / 2.0,
        Align::Right => width - padding,
        Align::Left => padding,
    };
    for (i, line) in lines.iter().enumerate() {
        let y = start_y + i as f32 * line_height;
        if y + line_height / 2.0 <= height + padding {
            fonts.fill_text(s, line, &spec, x, y, align, Baseline::Middle, color, 1.0);
        }
    }
}

// ---------------------------------------------------------------- media

pub fn draw_media(s: &mut Surface, media: &mut MediaCache, layer: &Layer, timestamp: f32) {
    let c = &layer.content;
    let asset = c.text("assetPath", "");
    if asset.is_empty() {
        return;
    }
    let speed = c.num("speed", 1.0);
    let looping = c.not_false("loop");
    let (width, height) = (layer.transform.width, layer.transform.height);
    let Some((sw, sh)) = media.get(&asset).size() else { return };
    let index = media.get(&asset).frame_at(timestamp, speed, looping);
    let (tx, ty, tw, th) = fit_rect(sw as f32, sh as f32, width, height, &layer.transform.fit);
    // Resized to the pixels it covers on the layer's own pixmap.
    let k = s.base.sx;
    let (pw, ph) = ((tw * k).round().max(1.0) as u32, (th * k).round().max(1.0) as u32);
    let Some(frame) = media.sized(&asset, index, pw, ph, Channel::Colour) else { return };

    let glitch = effect(c, "glitch");
    let filter = color_filter(c);
    if glitch.is_none() && filter.is_none() {
        s.draw_scaled(frame, tx, ty, tw, th, 1.0, true);
        return;
    }
    // Effects read back and displace drawn pixels, so they work on the layer's pixmap.
    let frame = frame.clone();
    s.draw_scaled(&frame, tx, ty, tw, th, 1.0, true);
    if let Some(amount) = glitch {
        apply_glitch(s.pm, amount, timestamp);
    }
    if let Some((color, amount)) = filter {
        apply_color_filter(s.pm, color, amount);
    }
}

fn effect(c: &serde_json::Map<String, serde_json::Value>, id: &str) -> Option<f32> {
    let entry = c.get("effects")?.get(id)?;
    if entry.get("enabled")?.as_bool()? {
        Some(entry.get("amount").and_then(|v| v.as_f64()).map(|v| v as f32).unwrap_or(0.4).clamp(0.0, 1.0))
    } else {
        None
    }
}

fn color_filter(c: &serde_json::Map<String, serde_json::Value>) -> Option<(Color, f32)> {
    let f = c.get("colorFilter")?;
    if f.get("enabled")?.as_bool() != Some(true) {
        return None;
    }
    let color = f.get("color").and_then(|v| v.as_str()).and_then(parse_color).unwrap_or(Color::from_rgba8(0x5b, 0x8c, 0xff, 255));
    let amount = f.get("amount").and_then(|v| v.as_f64()).map(|v| v as f32).unwrap_or(0.35).clamp(0.0, 1.0);
    (amount > 0.0).then_some((color, amount))
}

/// Horizontal slices shifted sideways with a red/cyan fringe, as `applyGlitch`.
fn apply_glitch(pm: &mut Pixmap, amount: f32, timestamp: f32) {
    let (w, h) = (pm.width() as i64, pm.height() as i64);
    let source = pm.clone();
    let step = (600.0 - amount * 450.0).max(150.0) as f64;
    let tick = (timestamp as f64 / step).floor();
    let slices = 3 + (amount * 7.0).round() as i64;
    let max_shift = (w as f64 * 0.18 * amount as f64).max(1.0);
    let src = source.pixels();
    for index in 0..slices {
        let seed = tick * 31.0 + index as f64 * 7.0;
        let slice_h = ((noise(seed) * 0.12 + 0.03) * h as f64).round().max(2.0) as i64;
        let y0 = (noise(seed + 1.0) * (h - slice_h).max(1) as f64).round() as i64;
        let shift = ((noise(seed + 2.0) * 2.0 - 1.0) * max_shift).round() as i64;
        if shift == 0 {
            continue;
        }
        let fringe: [f32; 3] = if index % 2 == 0 { [255.0, 59.0, 92.0] } else { [49.0, 224.0, 255.0] };
        let alpha = 0.12 + amount * 0.25;
        let dst = pm.pixels_mut();
        for y in y0.max(0)..(y0 + slice_h).min(h) {
            for x in 0..w {
                let sx = x - shift;
                let mut p = if sx >= 0 && sx < w { src[(y * w + sx) as usize] } else { PremultipliedColorU8::TRANSPARENT };
                // source-atop: the fringe colours only what the slice drew.
                if x >= shift && p.alpha() > 0 {
                    let da = p.alpha() as f32 / 255.0;
                    let mix = |c: u8, f: f32| (f * alpha * da + c as f32 * (1.0 - alpha)).round().min(p.alpha() as f32) as u8;
                    p = PremultipliedColorU8::from_rgba(mix(p.red(), fringe[0]), mix(p.green(), fringe[1]), mix(p.blue(), fringe[2]), p.alpha()).unwrap_or(p);
                }
                dst[(y * w + x) as usize] = p;
            }
        }
    }
}

/// Brightness re-coloured with `color`, mixed over the layer by `amount`, as
/// `applyColorFilter`: dark pixels stay dark and highlights stay bright.
fn apply_color_filter(pm: &mut Pixmap, color: Color, amount: f32) {
    let tint = [color.red(), color.green(), color.blue()];
    for p in pm.pixels_mut() {
        if p.alpha() == 0 {
            continue;
        }
        let c = unpremultiply(*p);
        let gray = c[0] * 0.2126 + c[1] * 0.7152 + c[2] * 0.0722;
        let a = c[3] / 255.0;
        let ta = a * amount;
        // Source-over of the tinted layer (alpha a·amount) onto the original.
        let out_a = ta + a * (1.0 - ta);
        let mut out = [0f32; 4];
        for i in 0..3 {
            let tinted = gray * tint[i];
            out[i] = if out_a > 0.0 { (tinted * ta + c[i] * a * (1.0 - ta)) / out_a } else { 0.0 };
        }
        out[3] = out_a * 255.0;
        *p = premultiply(out);
    }
}

pub fn circle_path(cx: f32, cy: f32, r: f32) -> Option<tiny_skia::Path> {
    circle(cx, cy, r)
}
