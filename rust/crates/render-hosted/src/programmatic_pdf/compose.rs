use std::collections::BTreeSet;

use lopdf::{
    Dictionary, Document, Object, ObjectId,
    content::{Content, Operation},
    dictionary,
};
use molecule_api::{http::HttpError, pdf::Watermark};

use super::{MAX_PAGES, Result, layout, load, save};

pub(super) fn merge(pdfs: &[Vec<u8>]) -> Result<Vec<u8>> {
    let mut output = Document::with_version("1.6");
    let root = output.new_object_id();
    let mut pages = Vec::new();
    for bytes in pdfs {
        let mut source = load(bytes)?;
        source.renumber_objects_with(
            output
                .max_id
                .checked_add(1)
                .ok_or_else(crate::input_too_large)?,
        );
        for page in source.get_pages().into_values() {
            if pages.len() >= MAX_PAGES {
                return Err(crate::input_too_large());
            }
            let entries = [b"Resources".as_slice(), b"MediaBox", b"CropBox", b"Rotate"]
                .into_iter()
                .filter_map(|key| inherited(&source, page, key).map(|object| (key, object.clone())))
                .collect::<Vec<_>>();
            let object = source
                .get_dictionary_mut(page)
                .map_err(|_| crate::invalid_input())?;
            for (key, value) in entries {
                object.set(key, value);
            }
            object.set("Parent", root);
            pages.push(Object::Reference(page));
        }
        output.max_id = source.max_id;
        output.objects.extend(source.objects);
    }
    output.objects.insert(
        root,
        dictionary! {"Type"=>"Pages","Count"=>pages.len() as i64,"Kids"=>pages}.into(),
    );
    let catalog = output.add_object(dictionary! {"Type"=>"Catalog","Pages"=>root});
    output.trailer.set("Root", catalog);
    output.prune_objects();
    save(output)
}

pub(super) fn watermark(bytes: &[u8], text: &str, options: &Watermark) -> Result<Vec<u8>> {
    let mut doc = load(bytes)?;
    let size = options.font_size.unwrap_or(48.0);
    let rotation = options.rotation.unwrap_or(-45.0);
    let opacity = options.opacity.unwrap_or(0.15);
    if !(1.0..=240.0).contains(&size) || !rotation.is_finite() || !(0.0..=1.0).contains(&opacity) {
        return Err(crate::invalid_input());
    }
    let pages = doc.get_pages();
    if pages.len() > MAX_PAGES {
        return Err(crate::input_too_large());
    }
    let (r, g, b, a) = color(options.color.as_deref().unwrap_or("rgba(0, 0, 0, 0.15)"));
    let font = layout::font(&mut doc, "Helvetica");
    let alpha = doc.add_object(dictionary! {"Type"=>"ExtGState","ca"=>a*opacity as f32});
    let font_name = format!("RustWatermark{}", font.0);
    let state_name = format!("RustOpacity{}", alpha.0);
    let (sin, cos) = rotation.to_radians().sin_cos();
    for id in pages.into_values() {
        let rect = inherited(&doc, id, b"MediaBox")
            .and_then(|value| deref(&doc, value))
            .and_then(|value| value.as_array().ok())
            .ok_or_else(crate::invalid_input)?;
        let [left, bottom, right, top] = rect.as_slice() else {
            return Err(crate::invalid_input());
        };
        let coordinate = |number: &Object| number.as_float().map_err(|_| crate::invalid_input());
        let x = ((coordinate(left)? + coordinate(right)?) / 2.0)
            - text.chars().count() as f32 * size as f32 * 0.25;
        let y = ((coordinate(bottom)? + coordinate(top)?) / 2.0) - size as f32 * 0.5;
        let mut resources = inherited(&doc, id, b"Resources")
            .and_then(|value| deref(&doc, value))
            .and_then(|value| value.as_dict().ok())
            .cloned()
            .unwrap_or_default();
        insert_resource(&doc, &mut resources, b"Font", &font_name, font);
        insert_resource(&doc, &mut resources, b"ExtGState", &state_name, alpha);
        doc.get_dictionary_mut(id)
            .map_err(|_| crate::invalid_input())?
            .set("Resources", resources);
        let content = Content {
            operations: vec![
                Operation::new("q", vec![]),
                Operation::new("gs", vec![state_name.as_str().into()]),
                Operation::new("rg", vec![r.into(), g.into(), b.into()]),
                Operation::new(
                    "cm",
                    vec![
                        (cos as f32).into(),
                        (sin as f32).into(),
                        (-sin as f32).into(),
                        (cos as f32).into(),
                        x.into(),
                        y.into(),
                    ],
                ),
                Operation::new("BT", vec![]),
                Operation::new("Tf", vec![font_name.as_str().into(), (size as f32).into()]),
                Operation::new("Tj", vec![layout::encoded(text)]),
                Operation::new("ET", vec![]),
                Operation::new("Q", vec![]),
            ],
        };
        doc.add_to_page_content(id, content)
            .map_err(|_| HttpError::InvalidResponse)?;
    }
    save(doc)
}

fn insert_resource(
    doc: &Document,
    resources: &mut Dictionary,
    kind: &[u8],
    name: &str,
    id: ObjectId,
) {
    let mut values = resources
        .get_deref(kind, doc)
        .ok()
        .and_then(|value| value.as_dict().ok())
        .cloned()
        .unwrap_or_default();
    values.set(name, id);
    resources.set(kind, values);
}

fn inherited<'a>(document: &'a Document, mut page: ObjectId, key: &[u8]) -> Option<&'a Object> {
    // Resource and page-box inheritance travels through page-tree parents.
    for _ in 0..64 {
        let node = document.get_dictionary(page).ok()?;
        if let Ok(value) = node.get(key) {
            return Some(value);
        }
        page = node.get(b"Parent").ok()?.as_reference().ok()?;
    }
    None
}

fn deref<'a>(document: &'a Document, value: &'a Object) -> Option<&'a Object> {
    if let Ok(reference) = value.as_reference() {
        document.get_object(reference).ok()
    } else {
        Some(value)
    }
}

fn color(value: &str) -> (f32, f32, f32, f32) {
    let value = value.trim();
    if let Some(hex) = value
        .strip_prefix('#')
        .filter(|hex| hex.len() == 6 && hex.bytes().all(|byte| byte.is_ascii_hexdigit()))
    {
        let code = u32::from_str_radix(hex, 16).unwrap_or_default();
        return (
            ((code >> 16) & 255) as f32 / 255.0,
            ((code >> 8) & 255) as f32 / 255.0,
            (code & 255) as f32 / 255.0,
            1.0,
        );
    }
    let fallback = (0.0, 0.0, 0.0, 0.15);
    let Some(rgb) = value
        .strip_prefix("rgb(")
        .or_else(|| value.strip_prefix("rgba("))
        .and_then(|value| value.strip_suffix(')'))
    else {
        return fallback;
    };
    let Ok(numbers) = rgb
        .split(',')
        .map(|value| value.trim().parse::<f32>())
        .collect::<std::result::Result<Vec<_>, _>>()
    else {
        return fallback;
    };
    let ([r, g, b] | [r, g, b, _]) = numbers.as_slice() else {
        return fallback;
    };
    if !numbers.iter().all(|value| value.is_finite()) {
        return fallback;
    }
    let unit = |number: &f32| number.clamp(0.0, 255.0) / 255.0;
    (
        unit(r),
        unit(g),
        unit(b),
        numbers.get(3).copied().unwrap_or(1.0).clamp(0.0, 1.0),
    )
}

pub(super) fn select_pages(ranges: &str, pages: &[ObjectId]) -> Result<Vec<ObjectId>> {
    let page = |text: &str| {
        text.trim()
            .parse::<usize>()
            .ok()
            .filter(|n| (1..=pages.len()).contains(n))
            .ok_or_else(crate::invalid_input)
    };
    let mut selected = BTreeSet::new();
    for range in ranges.split(',') {
        let (start, end) = if let Some((start, end)) = range.split_once('-') {
            (page(start)?, page(end)?)
        } else {
            let n = page(range)?;
            (n, n)
        };
        if end < start {
            return Err(crate::invalid_input());
        }
        selected.extend(start..=end);
    }
    Ok(selected.into_iter().map(|index| pages[index - 1]).collect())
}
