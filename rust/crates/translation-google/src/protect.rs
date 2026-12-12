use std::sync::LazyLock;

use molecule_api::http::HttpError;
use regex_lite::{Captures, Regex};

static ENTITIES: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)&(#[0-9]+|#x[0-9a-f]+|amp|lt|gt|quot|apos|nbsp);").unwrap());
static PROTECTED: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"<span translate="no">(\s*)([0-9]+)(\s*)</span>"#).unwrap());

pub struct Protection {
    tokens: Option<Regex>,
    markup: bool,
}

impl Protection {
    pub fn new(literal: &[String], markup: bool) -> Result<Self, HttpError> {
        let mut tokens = literal
            .iter()
            .filter(|value| !value.is_empty())
            .map(|value| {
                if markup {
                    value.to_owned()
                } else {
                    escape_html(value)
                }
            })
            .collect::<Vec<_>>();
        let tokens = if tokens.is_empty() {
            None
        } else {
            tokens.sort_by_key(|value| std::cmp::Reverse(value.encode_utf16().count()));
            let pattern = tokens
                .iter()
                .map(|value| regex_lite::escape(value))
                .collect::<Vec<_>>()
                .join("|");
            Some(Regex::new(&pattern).map_err(|_| HttpError::InvalidRequest)?)
        };
        Ok(Self { tokens, markup })
    }

    pub fn mask(&self, input: &str) -> Masked {
        let source = if self.markup {
            input.to_owned()
        } else {
            escape_html(input)
        };
        let mut originals = Vec::new();
        let Some(tokens) = &self.tokens else {
            return Masked { source, originals };
        };
        let result = tokens
            .replace_all(&source, |captured: &Captures<'_>| {
                let original = &captured[0];
                originals.push(if self.markup {
                    original.to_owned()
                } else {
                    decode_entities(original)
                });
                format!("<span translate=\"no\">{}</span>", originals.len() - 1)
            })
            .into_owned();
        Masked {
            source: result,
            originals,
        }
    }

    pub fn restore(&self, output: &str, masked: &Masked) -> String {
        let decoded = if self.markup {
            output.to_owned()
        } else {
            decode_entities(output)
        };
        if masked.originals.is_empty() {
            return decoded;
        }
        PROTECTED
            .replace_all(&decoded, |capture: &Captures<'_>| {
                let original = capture[2]
                    .parse::<usize>()
                    .ok()
                    .and_then(|index| masked.originals.get(index));
                match original {
                    Some(original) => format!("{}{original}{}", &capture[1], &capture[3]),
                    None => capture[0].to_owned(),
                }
            })
            .into_owned()
    }
}

pub struct Masked {
    pub source: String,
    originals: Vec<String>,
}

fn escape_html(value: &str) -> String {
    value
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}

fn decode_entities(value: &str) -> String {
    ENTITIES
        .replace_all(value, |capture: &Captures<'_>| {
            let entity = capture[1].to_ascii_lowercase();
            let number = match entity.as_str() {
                "amp" => return "&".to_owned(),
                "lt" => return "<".to_owned(),
                "gt" => return ">".to_owned(),
                "quot" => return "\"".to_owned(),
                "apos" => return "'".to_owned(),
                "nbsp" => return "\u{a0}".to_owned(),
                _ => entity.strip_prefix("#x").map_or_else(
                    || entity[1..].parse::<u32>(),
                    |digits| u32::from_str_radix(digits, 16),
                ),
            };
            number
                .ok()
                .and_then(char::from_u32)
                .map_or_else(|| capture[0].to_owned(), |value| value.to_string())
        })
        .into_owned()
}
