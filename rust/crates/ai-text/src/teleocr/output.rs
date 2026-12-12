use std::{
    collections::{HashMap, HashSet},
    fmt::Write,
    sync::LazyLock,
};

use molecule_api::middleware::validation::trim_coercion_whitespace;
use regex_lite::Regex;

pub const OTSL_TOKENS: [&str; 6] = ["<nl>", "<fcel>", "<ecel>", "<lcel>", "<ucel>", "<xcel>"];
const MAX_TEXT_BYTES: usize = 1024 * 1024;
const MAX_TABLE_TOKENS: usize = 4096;
static TOKENS: LazyLock<Regex> =
    LazyLock::new(|| Regex::new("<(?:nl|fcel|ecel|lcel|ucel|xcel)>").expect("fixed OTSL grammar"));
static TABLE_TAG: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(concat!(
        r"(?i)\A(?:",
        r"/?(?:table|thead|tbody|tfoot|tr|td|th|caption|colgroup)[ \t\r\n]*|",
        r"col[ \t\r\n]*/?|",
        r#"(?:td|th)(?:[ \t\r\n]+(?:rowspan|colspan)[ \t\r\n]*=[ \t\r\n]*(?:"[0-9]{1,5}"|'[0-9]{1,5}'|[0-9]{1,5}))+[ \t\r\n]*"#,
        r")\z",
    ))
    .expect("fixed attribute grammar for table-only HTML")
});

#[derive(Clone, Copy)]
enum Cell<'a> {
    Data(&'a str),
    Left,
    Above,
    Joined,
}

/// Convert model table tokens to HTML with escaped cell text and bounded spans.
pub fn convert_otsl_to_html(otsl: &str) -> String {
    if otsl.len() > MAX_TEXT_BYTES {
        return String::new();
    }
    if otsl.starts_with("<table") && otsl.ends_with("</table>") {
        return if contains_only_table_markup(otsl) {
            otsl.to_owned()
        } else {
            sanitize_table(otsl)
        };
    }
    let rows = match rows(otsl) {
        Some(rows) => rows,
        None => return String::new(),
    };
    if !rows
        .iter()
        .flatten()
        .any(|cell| matches!(cell, Cell::Data(_)))
    {
        return String::new();
    }
    let mut html = String::from("<table>");
    for (row_index, row) in rows.iter().enumerate() {
        html.push_str("<tr>");
        for (column, cell) in row.iter().enumerate() {
            let Cell::Data(text) = cell else {
                continue;
            };
            let width = 1 + row[column + 1..]
                .iter()
                .take_while(|cell| matches!(cell, Cell::Left | Cell::Joined))
                .count();
            let height = 1 + rows[row_index + 1..]
                .iter()
                .take_while(|row| matches!(row.get(column), Some(Cell::Above | Cell::Joined)))
                .count();
            html.push_str("<td");
            if height > 1 {
                let _ = write!(html, " rowspan=\"{height}\"");
            }
            if width > 1 {
                let _ = write!(html, " colspan=\"{width}\"");
            }
            html.push('>');
            escape(&mut html, text);
            html.push_str("</td>");
        }
        html.push_str("</tr>");
    }
    html.push_str("</table>");
    html
}

fn rows(otsl: &str) -> Option<Vec<Vec<Cell<'_>>>> {
    let mut tokens = TOKENS.find_iter(otsl).peekable();
    let mut rows = Vec::new();
    let mut row = Vec::new();
    let mut count = 0;
    while let Some(token) = tokens.next() {
        count += 1;
        if count > MAX_TABLE_TOKENS {
            return None;
        }
        let cell = match token.as_str() {
            "<nl>" => {
                if !row.is_empty() {
                    rows.push(std::mem::take(&mut row));
                }
                continue;
            }
            "<fcel>" => {
                let end = tokens.peek().map_or(otsl.len(), |next| next.start());
                Cell::Data(trim_coercion_whitespace(&otsl[token.end()..end]))
            }
            "<ecel>" => Cell::Data(""),
            "<lcel>" => Cell::Left,
            "<ucel>" => Cell::Above,
            _ => Cell::Joined,
        };
        row.push(cell);
    }
    if !row.is_empty() {
        rows.push(row);
    }
    Some(rows)
}

fn escape(html: &mut String, value: &str) {
    for character in value.chars() {
        match character {
            '&' => html.push_str("&amp;"),
            '<' => html.push_str("&lt;"),
            '>' => html.push_str("&gt;"),
            '"' => html.push_str("&quot;"),
            '\'' => html.push_str("&#x27;"),
            _ => html.push(character),
        }
    }
}

fn sanitize_table(otsl: &str) -> String {
    ammonia::Builder::new()
        .tags(HashSet::from([
            "table", "thead", "tbody", "tfoot", "tr", "th", "td", "caption", "col", "colgroup",
        ]))
        .tag_attributes(HashMap::from([
            ("td", HashSet::from(["rowspan", "colspan"])),
            ("th", HashSet::from(["rowspan", "colspan"])),
        ]))
        .generic_attributes(HashSet::new())
        .clean(otsl)
        .to_string()
}

fn contains_only_table_markup(mut html: &str) -> bool {
    while let Some((_, remainder)) = html.split_once('<') {
        let Some((tag, remaining)) = remainder.split_once('>') else {
            return false;
        };
        if !TABLE_TAG.is_match(tag) {
            return false;
        }
        html = remaining;
    }
    true
}

/// Normalize one formula to display math unless already delimited.
pub fn format_formula(latex: &str) -> String {
    let content = trim_coercion_whitespace(latex);
    let content = content.strip_prefix("\\[").unwrap_or(content);
    let content = trim_coercion_whitespace(content.strip_suffix("\\]").unwrap_or(content));
    if content.starts_with('$') && content.ends_with('$') {
        content.to_owned()
    } else {
        format!("$${content}$$")
    }
}
