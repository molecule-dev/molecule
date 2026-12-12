use std::fmt::Write as _;

use molecule_api::import_export::{ImportExportError, ImportRow};
use serde_json::Value;

/// Parse header-keyed rows and enforce a maximum number of data rows.
pub fn parse_csv(
    text: &str,
    delimiter: char,
    max_rows: usize,
) -> Result<Vec<ImportRow>, ImportExportError> {
    let mut headers = None;
    let mut records = Vec::new();
    let mut row = Vec::new();
    let mut field = String::new();
    let mut chars = text
        .strip_prefix('\u{feff}')
        .unwrap_or(text)
        .chars()
        .peekable();
    let mut quoted = false;
    while let Some(character) = chars.next() {
        match (quoted, character) {
            (true, '"') if chars.next_if_eq(&'"').is_some() => field.push('"'),
            (_, '"') => quoted = !quoted,
            (false, character) if character == delimiter => row.push(std::mem::take(&mut field)),
            (false, '\r' | '\n') => {
                if character == '\r' {
                    chars.next_if_eq(&'\n');
                }
                row.push(std::mem::take(&mut field));
                record(
                    &mut headers,
                    &mut records,
                    std::mem::take(&mut row),
                    max_rows,
                )?;
            }
            _ => field.push(character),
        }
    }
    row.push(field);
    record(&mut headers, &mut records, row, max_rows)?;
    Ok(records)
}

fn record(
    headers: &mut Option<Vec<String>>,
    records: &mut Vec<ImportRow>,
    row: Vec<String>,
    max_rows: usize,
) -> Result<(), ImportExportError> {
    if row.iter().all(String::is_empty) {
        return Ok(());
    }
    let Some(headers) = headers.as_ref() else {
        *headers = Some(row);
        return Ok(());
    };
    if records.len() == max_rows {
        return Err(ImportExportError::TooManyRows(max_rows));
    }
    let mut fields = row.into_iter();
    records.push(
        headers
            .iter()
            .cloned()
            .map(|key| (key, Value::String(fields.next().unwrap_or_default())))
            .collect(),
    );
    Ok(())
}

/// Format UTF-8 CSV using the supplied column order and spreadsheet-safe text cells.
pub fn format_csv(rows: &[ImportRow], columns: Option<&[String]>, delimiter: char) -> Vec<u8> {
    let Some(first) = rows.first() else {
        return Vec::new();
    };
    let mut output = String::new();
    let columns = columns.map_or_else(
        || first.keys().map(String::as_str).collect(),
        |columns| columns.iter().map(String::as_str).collect::<Vec<_>>(),
    );
    for (index, column) in columns.iter().enumerate() {
        if index != 0 {
            output.push(delimiter);
        }
        write_csv_field(&mut output, column, false, delimiter);
    }
    for row in rows {
        output.push('\n');
        for (index, column) in columns.iter().enumerate() {
            if index != 0 {
                output.push(delimiter);
            }
            let value = row.get(*column).unwrap_or(&Value::Null);
            write_csv_field(&mut output, &display(value), value.is_number(), delimiter);
        }
    }
    output.into_bytes()
}

fn write_csv_field(output: &mut String, value: &str, numeric: bool, delimiter: char) {
    let prefix =
        !numeric && value.starts_with(['=', '+', '-', '@', '\t', '\r']) && !plain_number(value);
    let quoted = value.contains([delimiter, '"', '\r', '\n']) || (prefix && delimiter == '\'');
    if quoted {
        output.push('"');
    }
    if prefix {
        output.push('\'');
    }
    for character in value.chars() {
        if character == '"' {
            output.push('"');
        }
        output.push(character);
    }
    if quoted {
        output.push('"');
    }
}

fn plain_number(value: &str) -> bool {
    let digit_string =
        |part: &str| !part.is_empty() && part.bytes().all(|byte| byte.is_ascii_digit());
    let unsigned = value.strip_prefix('-').unwrap_or(value);
    match unsigned.split_once('.') {
        Some((integer, fraction)) => digit_string(integer) && digit_string(fraction),
        None => digit_string(unsigned),
    }
}

/// Format Excel SpreadsheetML using the supplied column order.
pub fn format_excel(rows: &[ImportRow], columns: Option<&[String]>) -> Vec<u8> {
    const HEADER: &str = "<?xml version=\"1.0\"?>\n<?mso-application progid=\"Excel.Sheet\"?>\n<Workbook xmlns=\"urn:schemas-microsoft-com:office:spreadsheet\" xmlns:ss=\"urn:schemas-microsoft-com:office:spreadsheet\">";
    let mut output = String::from(HEADER);
    let Some(first) = rows.first() else {
        output.push_str("<Worksheet ss:Name=\"Sheet1\"><Table></Table></Worksheet></Workbook>");
        return output.into_bytes();
    };
    output.push_str("\n<Worksheet ss:Name=\"Sheet1\">\n<Table>\n<Row>");
    let columns = columns.map_or_else(
        || first.keys().map(String::as_str).collect(),
        |columns| columns.iter().map(String::as_str).collect::<Vec<_>>(),
    );
    for column in &columns {
        write_xml_field(&mut output, column, "String");
    }
    output.push_str("</Row>\n");
    for row in rows {
        output.push_str("<Row>");
        for column in &columns {
            let value = row.get(*column).unwrap_or(&Value::Null);
            write_xml_field(
                &mut output,
                &display(value),
                if value.is_number() {
                    "Number"
                } else {
                    "String"
                },
            );
        }
        output.push_str("</Row>\n");
    }
    output.push_str("</Table>\n</Worksheet>\n</Workbook>");
    output.into_bytes()
}

fn write_xml_field(output: &mut String, value: &str, kind: &str) {
    write!(output, "<Cell><Data ss:Type=\"{kind}\">").expect("writing to a String succeeds");
    for character in value.chars() {
        match character {
            '&' => output.push_str("&amp;"),
            '<' => output.push_str("&lt;"),
            '>' => output.push_str("&gt;"),
            '"' => output.push_str("&quot;"),
            '\t' | '\r' | '\n' => output.push(character),
            character if character < ' ' || matches!(character, '\u{fffe}' | '\u{ffff}') => {
                output.push('\u{fffd}')
            }
            character => output.push(character),
        }
    }
    output.push_str("</Data></Cell>");
}

fn display(value: &Value) -> String {
    match value {
        Value::Null => String::new(),
        Value::String(value) => value.clone(),
        Value::Object(_) => "[object Object]".into(),
        Value::Array(values) => values.iter().map(display).collect::<Vec<_>>().join(","),
        other => other.to_string(),
    }
}
