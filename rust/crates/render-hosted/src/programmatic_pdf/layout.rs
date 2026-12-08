use encoding_rs::WINDOWS_1252;
use lopdf::{
    Document, Object, Stream, StringFormat,
    content::{Content, Operation},
    dictionary,
};
use molecule_api::{
    http::HttpError,
    pdf::{Options, PageFormat},
};
use serde_json::{Map, Value};

use super::{Config, Font, MAX_HTML_BYTES, MAX_PAGES, Result, save};

pub(super) fn render(html: &str, options: &Options, config: &Config) -> Result<Vec<u8>> {
    let bounds = Bounds::new(options)?;
    let mut doc = Document::with_version("1.5");
    let root = doc.new_object_id();
    let (regular, bold) = config.font.names();
    let regular = font(&mut doc, regular);
    let bold = font(&mut doc, bold);
    let resources = doc.add_object(dictionary! {"Font"=>dictionary!{"F1"=>regular,"F2"=>bold}});
    let mut pages = Vec::new();
    let mut ops = Vec::new();
    let mut y = bounds.height - bounds.top;
    for block in blocks(html) {
        let size = config.font_size + f32::from(block.heading) * 2.0;
        let step = size * config.line_height;
        let width = ((bounds.width - bounds.left - bounds.right) / (size * 0.54)).floor() as usize;
        for line in wrap(&block.content, width.max(1)) {
            if y - step < bounds.bottom && !ops.is_empty() {
                pages.push(page(&mut doc, root, std::mem::take(&mut ops))?);
                y = bounds.height - bounds.top;
                if pages.len() >= MAX_PAGES {
                    return Err(crate::input_too_large());
                }
            }
            ops.extend([
                Operation::new("BT", vec![]),
                Operation::new(
                    "Tf",
                    vec![
                        if block.heading > 0 { "F2" } else { "F1" }.into(),
                        size.into(),
                    ],
                ),
                Operation::new("Td", vec![bounds.left.into(), (y - size).into()]),
                Operation::new("Tj", vec![encoded(&line)]),
                Operation::new("ET", vec![]),
            ]);
            y -= step;
        }
        y -= config.font_size * 0.35;
    }
    pages.push(page(&mut doc, root, ops)?);
    let selected = options
        .page_ranges
        .as_deref()
        .map(|ranges| super::compose::select_pages(ranges, &pages))
        .transpose()?
        .unwrap_or(pages);
    doc.objects.insert(root,dictionary!{"Type"=>"Pages","Kids"=>selected.iter().copied().map(Object::Reference).collect::<Vec<_>>(),
        "Count"=> selected.len() as i64,"Resources"=>resources,"MediaBox"=>vec![0.into(),0.into(),bounds.width.into(),bounds.height.into()]}.into());
    let catalog = doc.add_object(dictionary! {"Type"=>"Catalog","Pages"=>root});
    doc.trailer.set("Root", catalog);
    doc.prune_objects();
    save(doc)
}

impl Font {
    fn names(self) -> (&'static str, &'static str) {
        match self {
            Self::Helvetica => ("Helvetica", "Helvetica-Bold"),
            Self::Times => ("Times-Roman", "Times-Bold"),
            Self::Courier => ("Courier", "Courier-Bold"),
        }
    }
}

pub(super) fn font(doc: &mut Document, name: &str) -> lopdf::ObjectId {
    doc.add_object(dictionary!{"Type"=>"Font","Subtype"=>"Type1","BaseFont"=>name,"Encoding"=>"WinAnsiEncoding"})
}

fn page(
    doc: &mut Document,
    root: lopdf::ObjectId,
    operations: Vec<Operation>,
) -> Result<lopdf::ObjectId> {
    let stream = Content { operations }
        .encode()
        .map_err(|_| HttpError::Unavailable)?;
    let stream = doc.add_object(Stream::new(dictionary! {}, stream));
    Ok(doc.add_object(dictionary! {"Type"=>"Page","Parent"=>root,"Contents"=>stream}))
}

pub(super) fn encoded(value: &str) -> Object {
    let (bytes, _, _) = WINDOWS_1252.encode(value);
    Object::String(bytes.into_owned(), StringFormat::Literal)
}

pub(super) fn interpolate(
    input: &str,
    data: &Map<String, Value>,
    open: &str,
    close: &str,
) -> Result<String> {
    let mut input = input;
    let mut out = String::new();
    while let Some((before, after)) = input.split_once(open) {
        out.push_str(before);
        let Some((name, rest)) = after.split_once(close) else {
            out.push_str(open);
            input = after;
            break;
        };
        let mut path = name.trim().split('.');
        let value = path
            .next()
            .and_then(|key| path.try_fold(data.get(key)?, |value, key| value.get(key)));
        if let Some(value) = value {
            let text = match value {
                Value::String(text) => text.clone(),
                Value::Null => String::new(),
                value => value.to_string(),
            };
            for character in text.chars() {
                match character {
                    '"' => out.push_str("&quot;"),
                    '\'' => out.push_str("&#39;"),
                    '&' => out.push_str("&amp;"),
                    '<' => out.push_str("&lt;"),
                    '>' => out.push_str("&gt;"),
                    value => out.push(value),
                }
            }
        }
        if out.len() > MAX_HTML_BYTES {
            return Err(crate::input_too_large());
        }
        input = rest;
    }
    out.push_str(input);
    Ok(out)
}

struct Block {
    content: String,
    heading: u8,
}

fn blocks(mut html: &str) -> Vec<Block> {
    let mut data = Vec::new();
    let mut content = String::new();
    let mut heading = 0;
    let mut ignored = None;
    let mut list = Vec::new();
    while !html.is_empty() {
        let Some((text, tag)) = html.split_once('<') else {
            if ignored.is_none() {
                content.push_str(&unescape(html));
            }
            break;
        };
        if ignored.is_none() {
            content.push_str(&unescape(text));
        }
        let Some(end) = tag_end(tag) else {
            if ignored.is_none() {
                content.push('<');
                content.push_str(tag);
            }
            break;
        };
        let tag_name = tag[..end]
            .trim_start()
            .split(|ch: char| ch.is_ascii_whitespace() || ch == '/')
            .next()
            .unwrap_or_default();
        let closing = tag.starts_with('/');
        let name = if closing {
            tag[1..end]
                .split_ascii_whitespace()
                .next()
                .unwrap_or_default()
                .to_ascii_lowercase()
        } else {
            tag_name.to_ascii_lowercase()
        };
        html = &tag[end + 1..];
        if let Some(skip) = ignored {
            if closing && skip == name {
                ignored = None;
            }
            continue;
        }
        match name.as_str() {
            "script" | "style" | "head" if !closing => {
                ignored = Some(match name.as_str() {
                    "script" => "script",
                    "style" => "style",
                    _ => "head",
                })
            }
            "h1" | "h2" | "h3" | "h4" | "h5" | "h6" => {
                flush(&mut data, &mut content, heading);
                heading = if closing {
                    0
                } else {
                    7 - (name.as_bytes()[1] - b'0')
                };
            }
            "ol" | "ul" => {
                flush(&mut data, &mut content, heading);
                if closing {
                    list.pop();
                } else if list.len() < 16 {
                    list.push((name == "ol").then_some(0u32));
                }
            }
            "li" => {
                flush(&mut data, &mut content, heading);
                if !closing {
                    if let Some(Some(number)) = list.last_mut() {
                        *number += 1;
                        content.push_str(&format!("{number}. "));
                    } else {
                        content.push_str("• ");
                    }
                }
            }
            "p" | "div" | "section" | "article" | "br" | "hr" | "tr" | "blockquote" => {
                flush(&mut data, &mut content, heading)
            }
            "td" | "th" if closing => content.push(' '),
            _ => {}
        }
    }
    flush(&mut data, &mut content, heading);
    data
}

fn tag_end(tag: &str) -> Option<usize> {
    if tag.starts_with("!--") {
        return tag.find("-->").map(|index| index + 2);
    }
    let mut quote = None;
    for (index, byte) in tag.bytes().enumerate() {
        match byte {
            b'\'' | b'"' if quote.is_none() => quote = Some(byte),
            byte if quote == Some(byte) => quote = None,
            b'>' if quote.is_none() => return Some(index),
            _ => {}
        }
    }
    None
}

fn flush(blocks: &mut Vec<Block>, content: &mut String, heading: u8) {
    let text = content.split_whitespace().collect::<Vec<_>>().join(" ");
    content.clear();
    if !text.is_empty() {
        blocks.push(Block {
            content: text,
            heading,
        });
    }
}

fn unescape(mut input: &str) -> String {
    let mut out = String::new();
    while let Some((plain, rest)) = input.split_once('&') {
        out.push_str(plain);
        let Some((entity, after)) = rest
            .split_once(';')
            .filter(|(entity, _)| entity.len() <= 12)
        else {
            out.push('&');
            input = rest;
            continue;
        };
        let decoded = match entity {
            "amp" => Some('&'),
            "lt" => Some('<'),
            "gt" => Some('>'),
            "quot" => Some('"'),
            "apos" | "#39" => Some('\''),
            "nbsp" => Some(' '),
            _ => entity
                .strip_prefix("#x")
                .and_then(|value| u32::from_str_radix(value, 16).ok())
                .or_else(|| {
                    entity
                        .strip_prefix('#')
                        .and_then(|value| value.parse().ok())
                })
                .and_then(char::from_u32),
        };
        if let Some(value) = decoded {
            out.push(value);
        } else {
            out.push('&');
            out.push_str(entity);
            out.push(';');
        }
        input = after;
    }
    out.push_str(input);
    out
}

fn wrap(text: &str, width: usize) -> Vec<String> {
    let mut lines = Vec::new();
    let mut current = String::new();
    let mut length = 0;
    for word in text.split_whitespace() {
        let size = word.chars().count();
        if length != 0 && length + size + 1 > width {
            lines.push(std::mem::take(&mut current));
            length = 0;
        }
        if length != 0 {
            current.push(' ');
            length += 1;
        }
        current.push_str(word);
        length += size;
    }
    if !current.is_empty() {
        lines.push(current);
    }
    lines
}

struct Bounds {
    width: f32,
    height: f32,
    left: f32,
    right: f32,
    top: f32,
    bottom: f32,
}

impl Bounds {
    fn new(options: &Options) -> Result<Self> {
        let (mut width, mut height) = match options.format.unwrap_or(PageFormat::A4) {
            PageFormat::A3 => (841.89, 1190.55),
            PageFormat::A4 => (595.28, 841.89),
            PageFormat::A5 => (419.53, 595.28),
            PageFormat::Letter => (612.0, 792.0),
            PageFormat::Legal => (612.0, 1008.0),
            PageFormat::Tabloid => (792.0, 1224.0),
        };
        if let (Some(w), Some(h)) = (&options.width, &options.height) {
            width = units(w)?;
            height = units(h)?;
        } else if options.landscape == Some(true) {
            std::mem::swap(&mut width, &mut height);
        }
        let margin = options.margin.clone().unwrap_or_default();
        let [left, right, top, bottom] = [margin.left, margin.right, margin.top, margin.bottom]
            .map(|value| value.map_or(Ok(72.0), |value| units(&value)));
        let (left, right, top, bottom) = (left?, right?, top?, bottom?);
        if width - left - right < 12.0 || height - top - bottom < 12.0 {
            return Err(crate::invalid_input());
        }
        Ok(Self {
            width,
            height,
            left,
            right,
            top,
            bottom,
        })
    }
}

pub(crate) fn units(value: &str) -> Result<f32> {
    let value = value.trim();
    let end = value
        .find(|ch: char| !ch.is_ascii_digit() && ch != '.')
        .unwrap_or(value.len());
    let n = value[..end]
        .parse::<f32>()
        .map_err(|_| crate::invalid_input())?;
    let scale = match value[end..].trim() {
        "" | "pt" => 1.0,
        "in" => 72.0,
        "mm" => 72.0 / 25.4,
        "cm" => 72.0 / 2.54,
        "px" => 0.75,
        _ => return Err(crate::invalid_input()),
    };
    let pixels = n * scale;
    if !(0.0..=14400.0).contains(&pixels) {
        return Err(crate::invalid_input());
    }
    Ok(pixels)
}
