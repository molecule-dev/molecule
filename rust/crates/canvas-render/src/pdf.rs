use std::{fmt::Write as _, io::Write as _, sync::LazyLock};

use regex_lite::Regex;

use crate::{CanvasDocument, RenderError, RenderOptions, dimensions, num, svg};

pub(super) fn render(
    document: &CanvasDocument,
    options: RenderOptions,
) -> Result<Vec<u8>, RenderError> {
    let [width, height] = dimensions(document, options)?;
    let svg = svg::render(document, options)?;
    let mut commands = String::new();
    if let Some(background) = document
        .background
        .as_deref()
        .filter(|value| !value.is_empty())
    {
        let [red, green, blue] = color(background).map(|value| num(value / 255.0));
        writeln!(
            commands,
            "{red} {green} {blue} rg\n0 0 {} {} re f",
            num(width),
            num(height)
        )
        .expect("write to String");
    }
    write!(
        commands,
        "BT\n/F1 12 Tf\n1 0 0 1 12 {} Tm\n(canvas \\({} layers\\)) Tj\nET",
        num(height - 24.0),
        document.layers.len()
    )
    .expect("write to String");

    let mut pdf = b"%PDF-1.4\n%\xe2\xe3\xcf\xd3\n".to_vec();
    let mut offsets = Vec::with_capacity(6);
    let mut object = |bytes: &[u8]| {
        offsets.push(pdf.len());
        writeln!(pdf, "{} 0 obj", offsets.len()).expect("write to Vec");
        pdf.extend_from_slice(bytes);
        pdf.extend_from_slice(b"\nendobj\n");
    };
    object(b"<< /Type /Catalog /Pages 2 0 R >>");
    object(b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>");
    object(format!("<< /Type /Page /Parent 2 0 R /MediaBox [0 0 {} {}] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>", num(width), num(height)).as_bytes());
    object(
        format!(
            "<< /Length {} >>\nstream\n{commands}\nendstream",
            commands.len()
        )
        .as_bytes(),
    );
    object(b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
    object(format!("<< /Type /EmbeddedFile /Subtype /image#2Bsvg+xml /Length {} >>\nstream\n{svg}\nendstream", svg.len()).as_bytes());

    let xref = pdf.len();
    let objects = offsets.len() + 1;
    write!(pdf, "xref\n0 {objects}\n0000000000 65535 f \n").expect("write to Vec");
    for offset in offsets {
        writeln!(pdf, "{offset:010} 00000 n ").expect("write to Vec");
    }
    write!(
        pdf,
        "trailer\n<< /Size {objects} /Root 1 0 R /Info 2 0 R >>\nstartxref\n{xref}\n%%EOF\n"
    )
    .expect("write to Vec");
    Ok(pdf)
}

fn color(value: &str) -> [f64; 3] {
    if let Some(hex) = value
        .strip_prefix('#')
        .filter(|value| value.bytes().all(|byte| byte.is_ascii_hexdigit()))
    {
        match hex.len() {
            3 => {
                return [0, 1, 2].map(|i| {
                    f64::from(u8::from_str_radix(&hex[i..i + 1], 16).expect("hex digit")) * 17.0
                });
            }
            6 => {
                return [0, 2, 4].map(|i| {
                    f64::from(u8::from_str_radix(&hex[i..i + 2], 16).expect("hex bytes"))
                });
            }
            _ => {}
        }
    }
    static RGB: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"rgba?\(\s*([0-9]+)\s*,\s*([0-9]+)\s*,\s*([0-9]+)").expect("RGB color pattern")
    });
    match RGB.captures(value) {
        Some(captures) => {
            [1, 2, 3].map(|index| captures[index].parse::<f64>().unwrap_or(255.0).min(255.0))
        }
        None => [255.0; 3],
    }
}
