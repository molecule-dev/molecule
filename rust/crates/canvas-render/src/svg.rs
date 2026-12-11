use std::fmt::Write as _;

use base64::{Engine, engine::general_purpose::STANDARD};

use crate::{
    Affine, CanvasDocument, FontWeight, Format, ImageSource, Layer, RenderError, RenderOptions,
    ShapeStyle, TextAlign, TextBaseline, Transform, dimensions, num,
};

pub(super) fn render(
    document: &CanvasDocument,
    options: RenderOptions,
) -> Result<String, RenderError> {
    let [width, height] = dimensions(document, options)?;
    let mut svg = format!(
        "<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"{}\" height=\"{}\" viewBox=\"0 0 {} {}\">",
        num(width),
        num(height),
        num(document.width),
        num(document.height),
    );
    if let Some(background) = nonempty(document.background.as_deref()) {
        svg.push_str("<rect x=\"0\" y=\"0\"");
        numeric(
            &mut svg,
            &[("width", document.width), ("height", document.height)],
        )?;
        attr(&mut svg, "fill", background);
        svg.push_str("/>");
    }
    for layer in &document.layers {
        draw(
            &mut svg,
            layer,
            0,
            (options.format == Format::Png).then_some(1.0),
        )?;
    }
    svg.push_str("</svg>");
    Ok(svg)
}

fn draw(
    svg: &mut String,
    layer: &Layer,
    depth: usize,
    raster_opacity: Option<f64>,
) -> Result<(), RenderError> {
    if depth >= 32 {
        return Err(RenderError::Nesting);
    }
    match layer {
        Layer::Rect {
            x,
            y,
            width,
            height,
            radius,
            affine,
            style,
        } => {
            rectangle(
                svg,
                [*x, *y, *width, *height],
                *radius,
                raster_opacity.is_some(),
            )?;
            shape(svg, style, true)?;
            paint_transform(svg, positioned(*x, *y, *affine), raster_opacity)?;
            svg.push_str("/>");
        }
        Layer::Ellipse {
            x,
            y,
            width,
            height,
            affine,
            style,
        } => {
            let rx = width / 2.0;
            let ry = height / 2.0;
            svg.push_str("<ellipse");
            numeric(
                svg,
                &[("cx", x + rx), ("cy", y + ry), ("rx", rx), ("ry", ry)],
            )?;
            shape(svg, style, true)?;
            paint_transform(svg, positioned(*x, *y, *affine), raster_opacity)?;
            svg.push_str("/>");
        }
        Layer::Line {
            x1,
            y1,
            x2,
            y2,
            transform: position,
            style,
        } => {
            svg.push_str("<line");
            numeric(svg, &[("x1", *x1), ("y1", *y1), ("x2", *x2), ("y2", *y2)])?;
            shape(svg, style, false)?;
            paint_transform(svg, *position, raster_opacity)?;
            svg.push_str("/>");
        }
        Layer::Path {
            d,
            transform: position,
            style,
        } => {
            svg.push_str("<path");
            attr(svg, "d", d);
            shape(svg, style, true)?;
            paint_transform(svg, *position, raster_opacity)?;
            svg.push_str("/>");
        }
        Layer::Text {
            x,
            y,
            text,
            font_family,
            font_size,
            font_weight,
            italic,
            align,
            baseline,
            affine,
            style,
        } => {
            svg.push_str("<text");
            numeric(svg, &[("x", *x), ("y", *y)])?;
            attr(
                svg,
                "font-family",
                font_family.as_deref().unwrap_or("sans-serif"),
            );
            numeric(svg, &[("font-size", font_size.unwrap_or(16.0))])?;
            match font_weight {
                Some(FontWeight::Named(weight)) => attr(svg, "font-weight", weight),
                Some(FontWeight::Numeric(weight)) => {
                    if !weight.is_finite() {
                        return Err(RenderError::Geometry);
                    }
                    let formatted = if *weight == 0.0 {
                        "0".to_owned()
                    } else {
                        weight.to_string()
                    };
                    attr(svg, "font-weight", &formatted);
                }
                None => attr(svg, "font-weight", "normal"),
            }
            if italic.unwrap_or(false) {
                attr(svg, "font-style", "italic");
            }
            let text_fill = match (
                nonempty(style.fill.as_deref()),
                nonempty(style.stroke.as_deref()),
                raster_opacity.is_some(),
            ) {
                (Some(fill), _, _) => fill,
                (None, Some(_), true) => "none",
                (None, _, _) => "#000000",
            };
            attr(svg, "fill", text_fill);
            stroke(svg, style)?;
            attr(
                svg,
                "text-anchor",
                match align.unwrap_or_default() {
                    TextAlign::Left => "start",
                    TextAlign::Center => "middle",
                    TextAlign::Right => "end",
                },
            );
            attr(
                svg,
                "dominant-baseline",
                match baseline.unwrap_or_default() {
                    TextBaseline::Top => "hanging",
                    TextBaseline::Middle => "middle",
                    TextBaseline::Alphabetic => "alphabetic",
                    TextBaseline::Bottom => "text-after-edge",
                },
            );
            paint_transform(svg, positioned(*x, *y, *affine), raster_opacity)?;
            svg.push('>');
            escape(svg, text, false);
            svg.push_str("</text>");
        }
        Layer::Image {
            x,
            y,
            width,
            height,
            affine,
            source,
        } => {
            svg.push_str("<image");
            box_attrs(svg, *x, *y, *width, *height)?;
            match source {
                ImageSource::External { src } => attr(svg, "href", src),
                ImageSource::Inline { data } if data.starts_with("data:") => {
                    attr(svg, "href", data)
                }
                ImageSource::Inline { data } => attr(svg, "href", &format!("data:{data}")),
                ImageSource::Bytes { buffer, mime_type } => attr(
                    svg,
                    "href",
                    &format!(
                        "data:{};base64,{}",
                        mime_type.as_deref().unwrap_or("image/png"),
                        STANDARD.encode(buffer),
                    ),
                ),
            }
            let mut position = positioned(*x, *y, *affine);
            if let Some(inherited) = raster_opacity {
                attr(svg, "preserveAspectRatio", "none");
                position.affine.opacity = Some(canvas_opacity(position.affine.opacity, inherited));
            }
            transform(svg, position)?;
            svg.push_str("/>");
        }
        Layer::Group {
            children,
            transform: position,
        } => {
            svg.push_str("<g");
            let mut position = *position;
            let opacity = raster_opacity
                .map(|inherited| canvas_opacity(position.affine.opacity.take(), inherited));
            transform(svg, position)?;
            svg.push('>');
            for child in children {
                draw(svg, child, depth + 1, opacity)?;
            }
            svg.push_str("</g>");
        }
    }
    Ok(())
}

fn rectangle(
    svg: &mut String,
    [x, y, width, height]: [f64; 4],
    radius: Option<f64>,
    raster: bool,
) -> Result<(), RenderError> {
    let radius = radius.filter(|radius| *radius > 0.0);
    if let Some(radius) = radius.filter(|_| raster) {
        let right = x + width;
        let bottom = y + height;
        let r = radius.min(width / 2.0).min(height / 2.0);
        let points = [
            (x + r, y),
            (right - r, y),
            (right, y + r),
            (right, bottom - r),
            (right - r, bottom),
            (x + r, bottom),
            (x, bottom - r),
            (x, y + r),
        ];
        if !points
            .iter()
            .all(|(px, py)| px.is_finite() && py.is_finite())
        {
            return Err(RenderError::Geometry);
        }
        let mut path = format!("M{},{}", num(points[0].0), num(points[0].1));
        for (px, py) in points.into_iter().skip(1) {
            write!(path, "L{},{}", num(px), num(py)).expect("write to String");
        }
        path.push('Z');
        svg.push_str("<path");
        attr(svg, "d", &path);
    } else {
        svg.push_str("<rect");
        box_attrs(svg, x, y, width, height)?;
        if let Some(radius) = radius {
            numeric(svg, &[("rx", radius), ("ry", radius)])?;
        }
    }
    Ok(())
}

fn canvas_opacity(value: Option<f64>, inherited: f64) -> f64 {
    value
        .filter(|opacity| (0.0..=1.0).contains(opacity))
        .unwrap_or(inherited)
}

fn paint_transform(
    svg: &mut String,
    mut position: Transform,
    raster_opacity: Option<f64>,
) -> Result<(), RenderError> {
    if let Some(inherited) = raster_opacity {
        let opacity = canvas_opacity(position.affine.opacity.take(), inherited);
        if opacity != 1.0 {
            numeric(
                svg,
                &[("fill-opacity", opacity), ("stroke-opacity", opacity)],
            )?;
        }
    }
    transform(svg, position)
}

fn positioned(x: f64, y: f64, affine: Affine) -> Transform {
    Transform {
        x: Some(x),
        y: Some(y),
        affine,
    }
}

fn box_attrs(svg: &mut String, x: f64, y: f64, width: f64, height: f64) -> Result<(), RenderError> {
    numeric(
        svg,
        &[("x", x), ("y", y), ("width", width), ("height", height)],
    )
}

fn nonempty(value: Option<&str>) -> Option<&str> {
    value.filter(|value| !value.is_empty())
}

fn shape(svg: &mut String, style: &ShapeStyle, fill: bool) -> Result<(), RenderError> {
    let color = if fill {
        nonempty(style.fill.as_deref())
    } else {
        None
    };
    attr(svg, "fill", color.unwrap_or("none"));
    stroke(svg, style)
}

fn stroke(svg: &mut String, style: &ShapeStyle) -> Result<(), RenderError> {
    if let Some(stroke) = nonempty(style.stroke.as_deref()) {
        attr(svg, "stroke", stroke);
        numeric(svg, &[("stroke-width", style.stroke_width.unwrap_or(1.0))])?;
    }
    Ok(())
}

fn transform(svg: &mut String, position: Transform) -> Result<(), RenderError> {
    let x = position.x.unwrap_or(0.0);
    let y = position.y.unwrap_or(0.0);
    let angle = position.affine.rotation.unwrap_or(0.0);
    let sx = position.affine.scale_x.unwrap_or(1.0);
    let sy = position.affine.scale_y.unwrap_or(1.0);
    let opacity = position.affine.opacity.unwrap_or(1.0);
    if ![x, y, angle, sx, sy, opacity]
        .iter()
        .all(|value| value.is_finite())
    {
        return Err(RenderError::Geometry);
    }
    let mut parts = Vec::with_capacity(3);
    if x != 0.0 || y != 0.0 {
        parts.push(format!("translate({},{})", num(x), num(y)));
    }
    if angle != 0.0 {
        parts.push(format!("rotate({})", num(angle)));
    }
    if position.affine.scale_x.is_some() || position.affine.scale_y.is_some() {
        parts.push(format!("scale({},{})", num(sx), num(sy)));
    }
    if !parts.is_empty() {
        attr(svg, "transform", &parts.join(" "));
    }
    if opacity != 1.0 {
        numeric(svg, &[("opacity", opacity)])?;
    }
    Ok(())
}

fn numeric(svg: &mut String, attributes: &[(&str, f64)]) -> Result<(), RenderError> {
    for &(name, value) in attributes {
        if !value.is_finite() {
            return Err(RenderError::Geometry);
        }
        write!(svg, " {name}=\"{}\"", num(value)).expect("write to String");
    }
    Ok(())
}

fn attr(svg: &mut String, name: &str, value: &str) {
    write!(svg, " {name}=\"").expect("write to String");
    escape(svg, value, true);
    svg.push('"');
}

fn escape(svg: &mut String, value: &str, attribute: bool) {
    for character in value.chars() {
        match character {
            '&' => svg.push_str("&amp;"),
            '<' => svg.push_str("&lt;"),
            '"' if attribute => svg.push_str("&quot;"),
            '>' if !attribute => svg.push_str("&gt;"),
            character => svg.push(character),
        }
    }
}
