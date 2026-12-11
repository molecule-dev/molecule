use std::path::Path;

use encoding_rs::WINDOWS_1252;
use lopdf::{Document, Object, ObjectId, Stream, dictionary};

use super::Result;

const MAX_FONT_BYTES: u64 = 16 * 1024 * 1024;
const DEFAULT_GLYPH_WIDTH: i64 = 600;

/// Parsed metrics and raw bytes for an embedded TrueType (`.ttf`) font.
#[derive(Clone, Debug)]
pub(super) struct TrueTypeFont {
    pub(super) postscript_name: String,
    bytes: Vec<u8>,
    bbox: [i64; 4],
    ascent: i64,
    descent: i64,
    cap_height: i64,
    italic_angle: f32,
    flags: i64,
    stem_v: i64,
    widths: Vec<i64>,
    avg_width_ratio: f32,
}

impl TrueTypeFont {
    pub(super) fn load(path: &Path) -> Result<Self> {
        let metadata = std::fs::metadata(path).map_err(|_| crate::invalid_input())?;
        if !metadata.is_file() || metadata.len() < 12 {
            return Err(crate::invalid_input());
        }
        if metadata.len() > MAX_FONT_BYTES {
            return Err(crate::input_too_large());
        }
        let bytes = std::fs::read(path).map_err(|_| crate::invalid_input())?;
        let fallback_name = path
            .file_stem()
            .and_then(|stem| stem.to_str())
            .unwrap_or("CustomTrueType");
        Self::parse(bytes, fallback_name)
    }

    fn parse(bytes: Vec<u8>, fallback_name: &str) -> Result<Self> {
        if bytes.len() < 12 {
            return Err(crate::invalid_input());
        }
        let sfnt = read_u32(&bytes, 0)?;
        // Standard TrueType sfnt versions: 0x00010000 or "true" (0x74727565).
        if sfnt != 0x0001_0000 && sfnt != 0x7472_7565 {
            return Err(crate::invalid_input());
        }
        let num_tables = usize::from(read_u16(&bytes, 4)?);
        let dir_end = 12usize
            .checked_add(
                num_tables
                    .checked_mul(16)
                    .ok_or_else(crate::invalid_input)?,
            )
            .ok_or_else(crate::invalid_input)?;
        if num_tables == 0 || dir_end > bytes.len() {
            return Err(crate::invalid_input());
        }

        let mut tables: Vec<([u8; 4], usize, usize)> = Vec::with_capacity(num_tables);
        for index in 0..num_tables {
            let entry = 12 + index * 16;
            let tag = [
                bytes[entry],
                bytes[entry + 1],
                bytes[entry + 2],
                bytes[entry + 3],
            ];
            let offset = read_u32(&bytes, entry + 8)? as usize;
            let length = read_u32(&bytes, entry + 12)? as usize;
            let end = offset
                .checked_add(length)
                .ok_or_else(crate::invalid_input)?;
            if end > bytes.len() {
                return Err(crate::invalid_input());
            }
            tables.push((tag, offset, length));
        }

        let table = |tag: &[u8; 4]| -> Option<&[u8]> {
            tables
                .iter()
                .find(|(t, _, _)| t == tag)
                .map(|&(_, offset, length)| &bytes[offset..offset + length])
        };

        let head = table(b"head").ok_or_else(crate::invalid_input)?;
        if head.len() < 54 {
            return Err(crate::invalid_input());
        }
        let units_per_em = read_u16(head, 18)?;
        if units_per_em == 0 {
            return Err(crate::invalid_input());
        }
        let scale = |value: i16| -> i64 { ((i64::from(value)) * 1000) / i64::from(units_per_em) };
        let scale_u16 =
            |value: u16| -> i64 { ((i64::from(value)) * 1000) / i64::from(units_per_em) };
        let bbox = [
            scale(read_i16(head, 36)?),
            scale(read_i16(head, 38)?),
            scale(read_i16(head, 40)?),
            scale(read_i16(head, 42)?),
        ];

        let (ascent, descent, num_h_metrics) = match table(b"hhea") {
            Some(hhea) if hhea.len() >= 36 => (
                scale(read_i16(hhea, 4)?),
                scale(read_i16(hhea, 6)?),
                usize::from(read_u16(hhea, 34)?),
            ),
            _ => (bbox[3].max(800), bbox[1].min(-200), 0),
        };

        let (italic_angle, is_fixed_pitch) = match table(b"post") {
            Some(post) if post.len() >= 16 => {
                let raw_angle = read_i32(post, 4)?;
                let angle = raw_angle as f32 / 65536.0;
                let fixed = read_u32(post, 12)? != 0;
                (angle, fixed)
            }
            _ => (0.0, false),
        };

        let (cap_height, stem_v) = match table(b"OS/2") {
            Some(os2) if os2.len() >= 68 => {
                let version = read_u16(os2, 0)?;
                let weight = read_u16(os2, 4)?;
                let stem = if weight >= 600 { 120 } else { 80 };
                let cap = if version >= 2 && os2.len() >= 90 {
                    scale(read_i16(os2, 88)?)
                } else {
                    ascent
                };
                (cap, stem)
            }
            _ => (ascent, 80),
        };

        // Nonsymbolic (bit 6 = 32), plus FixedPitch (bit 1 = 1) and Italic (bit 7 = 64) when set.
        let mut flags: i64 = 32;
        if is_fixed_pitch {
            flags |= 1;
        }
        if italic_angle.abs() > 0.1 {
            flags |= 64;
        }

        let raw_name = table(b"name")
            .and_then(extract_postscript_name)
            .unwrap_or_else(|| fallback_name.to_owned());
        let postscript_name = sanitize_pdf_name(&raw_name);

        let num_glyphs = table(b"maxp")
            .filter(|maxp| maxp.len() >= 6)
            .and_then(|maxp| read_u16(maxp, 4).ok())
            .map(usize::from)
            .unwrap_or(0);
        let cmap = table(b"cmap");
        let hmtx = table(b"hmtx");
        let widths = build_winansi_widths(cmap, hmtx, num_h_metrics, num_glyphs, scale_u16);

        // Estimate average glyph width ratio (in ems) across printable ASCII for line wrapping.
        let ascii_widths = &widths[..(126usize - 32 + 1)];
        let avg_units = if ascii_widths.is_empty() {
            DEFAULT_GLYPH_WIDTH as f32
        } else {
            ascii_widths.iter().sum::<i64>() as f32 / ascii_widths.len() as f32
        };
        let avg_width_ratio = (avg_units / 1000.0).clamp(0.3, 1.2);

        Ok(Self {
            postscript_name,
            bytes,
            bbox,
            ascent,
            descent,
            cap_height,
            italic_angle,
            flags,
            stem_v,
            widths,
            avg_width_ratio,
        })
    }

    pub(super) fn avg_width_ratio(&self) -> f32 {
        self.avg_width_ratio
    }

    pub(super) fn embed(&self, doc: &mut Document) -> ObjectId {
        let font_file = doc.add_object(Stream::new(
            dictionary! {
                "Length1" => self.bytes.len() as i64,
            },
            self.bytes.clone(),
        ));
        let descriptor = doc.add_object(dictionary! {
            "Type" => "FontDescriptor",
            "FontName" => self.postscript_name.as_str(),
            "Flags" => self.flags,
            "FontBBox" => vec![
                self.bbox[0].into(),
                self.bbox[1].into(),
                self.bbox[2].into(),
                self.bbox[3].into(),
            ],
            "ItalicAngle" => self.italic_angle,
            "Ascent" => self.ascent,
            "Descent" => self.descent,
            "CapHeight" => self.cap_height,
            "StemV" => self.stem_v,
            "FontFile2" => font_file,
        });
        let widths: Vec<Object> = self.widths.iter().copied().map(Object::Integer).collect();
        doc.add_object(dictionary! {
            "Type" => "Font",
            "Subtype" => "TrueType",
            "BaseFont" => self.postscript_name.as_str(),
            "FirstChar" => 32i64,
            "LastChar" => 255i64,
            "Widths" => widths,
            "Encoding" => "WinAnsiEncoding",
            "FontDescriptor" => descriptor,
        })
    }
}

fn read_u16(bytes: &[u8], offset: usize) -> Result<u16> {
    let slice: [u8; 2] = bytes
        .get(offset..offset + 2)
        .ok_or_else(crate::invalid_input)?
        .try_into()
        .map_err(|_| crate::invalid_input())?;
    Ok(u16::from_be_bytes(slice))
}

fn read_i16(bytes: &[u8], offset: usize) -> Result<i16> {
    Ok(read_u16(bytes, offset)? as i16)
}

fn read_u32(bytes: &[u8], offset: usize) -> Result<u32> {
    let slice: [u8; 4] = bytes
        .get(offset..offset + 4)
        .ok_or_else(crate::invalid_input)?
        .try_into()
        .map_err(|_| crate::invalid_input())?;
    Ok(u32::from_be_bytes(slice))
}

fn read_i32(bytes: &[u8], offset: usize) -> Result<i32> {
    Ok(read_u32(bytes, offset)? as i32)
}

fn extract_postscript_name(name_table: &[u8]) -> Option<String> {
    if name_table.len() < 6 {
        return None;
    }
    let count = usize::from(read_u16(name_table, 2).ok()?);
    let string_offset = usize::from(read_u16(name_table, 4).ok()?);
    let mut mac_fallback = None;
    for index in 0..count {
        let rec = 6usize.checked_add(index.checked_mul(12)?)?;
        if rec + 12 > name_table.len() {
            break;
        }
        let platform_id = read_u16(name_table, rec).ok()?;
        let name_id = read_u16(name_table, rec + 6).ok()?;
        if name_id != 6 {
            continue;
        }
        let length = usize::from(read_u16(name_table, rec + 8).ok()?);
        let offset = usize::from(read_u16(name_table, rec + 10).ok()?);
        let start = string_offset.checked_add(offset)?;
        let end = start.checked_add(length)?;
        let raw = name_table.get(start..end)?;
        if platform_id == 3 && raw.len() % 2 == 0 {
            let units: Vec<u16> = raw
                .chunks_exact(2)
                .map(|pair| u16::from_be_bytes([pair[0], pair[1]]))
                .collect();
            let decoded = String::from_utf16_lossy(&units);
            if !decoded.trim().is_empty() {
                return Some(decoded);
            }
        } else if platform_id == 1 && mac_fallback.is_none() {
            let decoded = String::from_utf8_lossy(raw).into_owned();
            if !decoded.trim().is_empty() {
                mac_fallback = Some(decoded);
            }
        }
    }
    mac_fallback
}

fn sanitize_pdf_name(raw: &str) -> String {
    let cleaned: String = raw
        .chars()
        .filter(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_'))
        .take(64)
        .collect();
    if cleaned.is_empty() {
        "CustomTrueType".to_owned()
    } else {
        cleaned
    }
}

fn build_winansi_widths(
    cmap: Option<&[u8]>,
    hmtx: Option<&[u8]>,
    num_h_metrics: usize,
    num_glyphs: usize,
    scale_u16: impl Fn(u16) -> i64,
) -> Vec<i64> {
    let subtable = cmap.and_then(find_cmap_format4);
    let mut widths = Vec::with_capacity(224);
    for code in 32u8..=255u8 {
        let width = subtable
            .and_then(|table| {
                let bytes = [code];
                let (decoded, _, _) = WINDOWS_1252.decode(&bytes);
                let ch = decoded.chars().next()?;
                let cp = u16::try_from(u32::from(ch)).ok()?;
                let glyph_id = lookup_cmap_format4(table, cp)?;
                let hmtx = hmtx?;
                advance_width(hmtx, num_h_metrics, num_glyphs, glyph_id).map(&scale_u16)
            })
            .unwrap_or(DEFAULT_GLYPH_WIDTH);
        widths.push(width);
    }
    widths
}

fn find_cmap_format4(cmap: &[u8]) -> Option<&[u8]> {
    if cmap.len() < 4 {
        return None;
    }
    let num_tables = usize::from(read_u16(cmap, 2).ok()?);
    let mut unicode_fallback = None;
    for index in 0..num_tables {
        let rec = 4usize.checked_add(index.checked_mul(8)?)?;
        if rec + 8 > cmap.len() {
            break;
        }
        let platform = read_u16(cmap, rec).ok()?;
        let encoding = read_u16(cmap, rec + 2).ok()?;
        let offset = read_u32(cmap, rec + 4).ok()? as usize;
        let sub = cmap.get(offset..)?;
        if sub.len() < 14 || read_u16(sub, 0).ok()? != 4 {
            continue;
        }
        if platform == 3 && encoding == 1 {
            return Some(sub);
        }
        if platform == 0 && unicode_fallback.is_none() {
            unicode_fallback = Some(sub);
        }
    }
    unicode_fallback
}

fn lookup_cmap_format4(sub: &[u8], codepoint: u16) -> Option<u16> {
    let seg_count_x2 = usize::from(read_u16(sub, 6).ok()?);
    if seg_count_x2 == 0 || seg_count_x2 % 2 != 0 {
        return None;
    }
    let seg_count = seg_count_x2 / 2;
    let end_codes_offset = 14usize;
    let start_codes_offset = end_codes_offset.checked_add(seg_count_x2)?.checked_add(2)?;
    let id_delta_offset = start_codes_offset.checked_add(seg_count_x2)?;
    let id_range_offset = id_delta_offset.checked_add(seg_count_x2)?;
    if id_range_offset.checked_add(seg_count_x2)? > sub.len() {
        return None;
    }
    for seg in 0..seg_count {
        let end_code = read_u16(sub, end_codes_offset + seg * 2).ok()?;
        if codepoint > end_code {
            continue;
        }
        let start_code = read_u16(sub, start_codes_offset + seg * 2).ok()?;
        if codepoint < start_code {
            return None;
        }
        let id_delta = read_u16(sub, id_delta_offset + seg * 2).ok()?;
        let range_offset_pos = id_range_offset + seg * 2;
        let range_offset = usize::from(read_u16(sub, range_offset_pos).ok()?);
        if range_offset == 0 {
            return Some(codepoint.wrapping_add(id_delta));
        }
        let glyph_pos = range_offset_pos
            .checked_add(range_offset)?
            .checked_add(usize::from(codepoint - start_code).checked_mul(2)?)?;
        let glyph = read_u16(sub, glyph_pos).ok()?;
        if glyph == 0 {
            return Some(0);
        }
        return Some(glyph.wrapping_add(id_delta));
    }
    None
}

fn advance_width(
    hmtx: &[u8],
    num_h_metrics: usize,
    num_glyphs: usize,
    glyph_id: u16,
) -> Option<u16> {
    if num_h_metrics == 0 {
        return None;
    }
    let gid = usize::from(glyph_id);
    if num_glyphs > 0 && gid >= num_glyphs {
        return None;
    }
    let metric_index = gid.min(num_h_metrics - 1);
    read_u16(hmtx, metric_index.checked_mul(4)?).ok()
}
