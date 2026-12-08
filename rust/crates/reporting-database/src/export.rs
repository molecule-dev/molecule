use std::fmt::Write;

use molecule_api::reporting::{ExportFormat, ReportError, ReportRow};
use serde_json::Value;

pub(crate) fn encode(rows: &[ReportRow], format: ExportFormat) -> Result<Vec<u8>, ReportError> {
    match format {
        ExportFormat::Csv => Ok(csv(rows).into_bytes()),
        ExportFormat::Json => serde_json::to_vec_pretty(rows).map_err(|_| ReportError::Encoding),
        ExportFormat::Xlsx => Ok(spreadsheet(rows).into_bytes()),
    }
}

fn csv(rows: &[ReportRow]) -> String {
    let Some(first) = rows.first() else {
        return String::new();
    };
    let columns: Vec<_> = first.keys().collect();
    let mut output = columns
        .iter()
        .map(|column| csv_cell(column, false))
        .collect::<Vec<_>>()
        .join(",");
    for row in rows {
        output.push('\n');
        for (index, column) in columns.iter().enumerate() {
            if index > 0 {
                output.push(',');
            }
            let value = row.get(*column).unwrap_or(&Value::Null);
            output.push_str(&csv_cell(&stringify(value), value.is_number()));
        }
    }
    output
}

fn csv_cell(value: &str, numeric: bool) -> String {
    let unsigned = value.strip_prefix('-').unwrap_or(value);
    let (whole, fraction) = unsigned
        .split_once('.')
        .map_or((unsigned, None), |(whole, fraction)| {
            (whole, Some(fraction))
        });
    let plain_number = !whole.is_empty()
        && whole.bytes().all(|byte| byte.is_ascii_digit())
        && fraction.is_none_or(|fraction| {
            !fraction.is_empty() && fraction.bytes().all(|byte| byte.is_ascii_digit())
        });
    let text = if !numeric && !plain_number && value.starts_with(['=', '+', '-', '@', '\t', '\r']) {
        format!("'{value}")
    } else {
        value.to_owned()
    };
    if text.contains([',', '"', '\n', '\r']) {
        format!("\"{}\"", text.replace('"', "\"\""))
    } else {
        text
    }
}

fn spreadsheet(rows: &[ReportRow]) -> String {
    let mut xml = String::from(concat!(
        "<?xml version=\"1.0\"?>\n<?mso-application progid=\"Excel.Sheet\"?>\n",
        "<Workbook xmlns=\"urn:schemas-microsoft-com:office:spreadsheet\" ",
        "xmlns:ss=\"urn:schemas-microsoft-com:office:spreadsheet\">",
        "<Worksheet ss:Name=\"Report\"><Table>"
    ));
    if let Some(first) = rows.first() {
        let columns: Vec<_> = first.keys().collect();
        xml.push_str("<Row>");
        for column in &columns {
            cell(&mut xml, "String", column);
        }
        xml.push_str("</Row>");
        for row in rows {
            xml.push_str("<Row>");
            for column in &columns {
                let value = row.get(*column).unwrap_or(&Value::Null);
                cell(
                    &mut xml,
                    if value.is_number() {
                        "Number"
                    } else {
                        "String"
                    },
                    &stringify(value),
                );
            }
            xml.push_str("</Row>");
        }
    }
    xml.push_str("</Table></Worksheet></Workbook>");
    xml
}

fn cell(output: &mut String, kind: &str, text: &str) {
    write!(output, "<Cell><Data ss:Type=\"{kind}\">").expect("infallible string write");
    for character in text.chars() {
        match character {
            '&' => output.push_str("&amp;"),
            '<' => output.push_str("&lt;"),
            '>' => output.push_str("&gt;"),
            '"' => output.push_str("&quot;"),
            '\u{0}'..='\u{8}'
            | '\u{b}'
            | '\u{c}'
            | '\u{e}'..='\u{1f}'
            | '\u{fffe}'
            | '\u{ffff}' => output.push('\u{fffd}'),
            _ => output.push(character),
        }
    }
    output.push_str("</Data></Cell>");
}

fn stringify(value: &Value) -> String {
    match value {
        Value::Null => String::new(),
        Value::String(value) => value.clone(),
        Value::Object(_) => "[object Object]".to_owned(),
        Value::Array(values) => values.iter().map(stringify).collect::<Vec<_>>().join(","),
        other => other.to_string(),
    }
}
