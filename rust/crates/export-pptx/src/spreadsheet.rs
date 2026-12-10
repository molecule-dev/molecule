use std::{
    fmt::Write as _,
    io::{Cursor, Write as _},
};

use zip::{CompressionMethod, ZipWriter, write::SimpleFileOptions};

use crate::{
    Error, Series, escape,
    package::{R, XML, relationship, relationships},
};

const S: &str = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
pub(crate) const CONTENT_TYPE: &str =
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

pub(crate) fn column(mut ordinal: usize) -> String {
    let mut letters = Vec::with_capacity(3);
    loop {
        letters.push(char::from(b'A' + (ordinal % 26) as u8));
        if ordinal < 26 {
            break;
        }
        ordinal = ordinal / 26 - 1;
    }
    letters.into_iter().rev().collect()
}

pub(crate) fn workbook(series: &[Series]) -> Result<Vec<u8>, Error> {
    let types = format!(
        r#"{XML}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>"#
    );
    let workbook = format!(
        r#"{XML}<workbook xmlns="{S}" xmlns:r="{R}"><sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets></workbook>"#
    );
    let mut sheet = format!(r#"{XML}<worksheet xmlns="{S}"><sheetData><row r="1">"#);
    let value_columns: Vec<_> = (1..=series.len()).map(column).collect();
    for (column, series) in value_columns.iter().zip(series) {
        inline_cell(&mut sheet, column, 1, &series.name);
    }
    sheet.push_str("</row>");
    let categories = &series.first().ok_or(Error::InvalidElement)?.data;
    let length = series
        .iter()
        .map(|series| series.data.len())
        .max()
        .unwrap_or(0);
    for position in 0..length {
        let row = position + 2;
        write!(sheet, r#"<row r="{row}">"#).unwrap();
        if let Some(category) = categories.get(position) {
            inline_cell(&mut sheet, "A", row, &category.label);
        }
        for (column, series) in value_columns.iter().zip(series) {
            if let Some(point) = series.data.get(position) {
                write!(sheet, r#"<c r="{column}{row}"><v>{}</v></c>"#, point.value).unwrap();
            }
        }
        sheet.push_str("</row>");
    }
    sheet.push_str("</sheetData></worksheet>");

    let files = [
        ("[Content_Types].xml", types),
        (
            "_rels/.rels",
            relationships(&[relationship(1, "officeDocument", "xl/workbook.xml")]),
        ),
        ("xl/workbook.xml", workbook),
        (
            "xl/_rels/workbook.xml.rels",
            relationships(&[relationship(1, "worksheet", "worksheets/sheet1.xml")]),
        ),
        ("xl/worksheets/sheet1.xml", sheet),
    ];
    let mut archive = ZipWriter::new(Cursor::new(Vec::new()));
    let options = SimpleFileOptions::default().compression_method(CompressionMethod::Stored);
    for (path, data) in files {
        archive
            .start_file(path, options)
            .map_err(|_| Error::Package)?;
        archive
            .write_all(data.as_bytes())
            .map_err(|_| Error::Package)?;
    }
    archive
        .finish()
        .map(|cursor| cursor.into_inner())
        .map_err(|_| Error::Package)
}

fn inline_cell(sheet: &mut String, column: &str, row: usize, value: &str) {
    write!(
        sheet,
        r#"<c r="{column}{row}" t="inlineStr"><is><t xml:space="preserve">{}</t></is></c>"#,
        escape(value),
    )
    .unwrap();
}
