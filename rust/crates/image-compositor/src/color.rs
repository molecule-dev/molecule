use crate::BlendMode;

pub fn clamp(value: f64, lo: f64, hi: f64) -> f64 {
    if value < lo {
        lo
    } else if value > hi {
        hi
    } else {
        value
    }
}

pub fn lerp_rgba(a: [u8; 4], b: [u8; 4], t: f64) -> [u8; 4] {
    let k = clamp(t, 0.0, 1.0);
    std::array::from_fn(|i| {
        (f64::from(a[i]) + (f64::from(b[i]) - f64::from(a[i])) * k)
            .round()
            .clamp(0.0, 255.0) as u8
    })
}

pub fn parse_css_color(input: &str) -> Option<[u8; 4]> {
    let input = input.trim().to_ascii_lowercase();
    match input.as_str() {
        "transparent" => Some([0; 4]),
        "black" => Some([0, 0, 0, 255]),
        "white" => Some([255; 4]),
        color if color.starts_with('#') => hex_color(&color[1..]),
        color => {
            let body = color
                .strip_prefix("rgb(")
                .or_else(|| color.strip_prefix("rgba("))?
                .strip_suffix(')')?;
            let mut parts = body
                .split(|c: char| c.is_whitespace() || c == ',' || c == '/')
                .filter(|part| !part.is_empty());
            let mut rgba = [255; 4];
            for channel in &mut rgba[..3] {
                *channel = parse_channel(parts.next()?, false)?;
            }
            if let Some(alpha) = parts.next() {
                rgba[3] = parse_channel(alpha, true)?;
            }
            parts.next().is_none().then_some(rgba)
        }
    }
}

fn hex_color(hex: &str) -> Option<[u8; 4]> {
    if !hex.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return None;
    }
    let step = match hex.len() {
        3 | 4 => 1,
        6 | 8 => 2,
        _ => return None,
    };
    let mut rgba = [255; 4];
    for (channel, index) in rgba.iter_mut().zip((0..hex.len()).step_by(step)) {
        let component = u8::from_str_radix(&hex[index..index + step], 16).ok()?;
        *channel = if step == 1 { component * 17 } else { component };
    }
    Some(rgba)
}

fn parse_channel(token: &str, alpha: bool) -> Option<u8> {
    let value: f64 = if let Some(percent) = token.strip_suffix('%') {
        percent.parse::<f64>().ok()? / 100.0 * 255.0
    } else {
        token.parse::<f64>().ok()? * if alpha { 255.0 } else { 1.0 }
    };
    value
        .is_finite()
        .then(|| value.round().clamp(0.0, 255.0) as u8)
}

pub fn blend_channel(mode: BlendMode, source: u8, dest: u8) -> u8 {
    let source = f64::from(source);
    let dest = f64::from(dest);
    let value = match mode {
        BlendMode::Normal => source,
        BlendMode::Multiply => source * dest / 255.0,
        BlendMode::Screen => 255.0 - (255.0 - source) * (255.0 - dest) / 255.0,
        BlendMode::Overlay if dest < 128.0 => 2.0 * source * dest / 255.0,
        BlendMode::Overlay => 255.0 - 2.0 * (255.0 - source) * (255.0 - dest) / 255.0,
    };
    value.round() as u8
}

pub fn compose_pixel(mode: BlendMode, opacity: f64, dest: [u8; 4], source: [u8; 4]) -> [u8; 4] {
    if !opacity.is_finite() {
        return dest;
    }
    let alpha = f64::from(source[3]) * opacity.clamp(0.0, 1.0) / 255.0;
    if alpha == 0.0 {
        return dest;
    }
    let remaining = f64::from(dest[3]) / 255.0 * (1.0 - alpha);
    let total = alpha + remaining;
    let mut rgba = [0; 4];
    for index in 0..3 {
        let blended = f64::from(blend_channel(mode, source[index], dest[index]));
        rgba[index] =
            ((blended * alpha + f64::from(dest[index]) * remaining) / total).round() as u8;
    }
    rgba[3] = (total * 255.0).round() as u8;
    rgba
}
