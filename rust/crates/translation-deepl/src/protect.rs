//! Mask literal placeholders as non-translated tags and restore them by occurrence.

use std::cmp::Reverse;
use std::fmt::Write;

use molecule_api::http::HttpError;
use regex_lite::Regex;

pub struct Protector {
    marker: String,
    originals: Option<Regex>,
    tags: Regex,
    caller_markup: bool,
}

pub struct Masked {
    pub wire: String,
    originals: Vec<String>,
}

impl Protector {
    pub fn new(
        tokens: &[String],
        inputs: &[String],
        caller_markup: bool,
    ) -> Result<Self, HttpError> {
        let mut marker = "x".to_owned();
        while caller_markup
            && inputs
                .iter()
                .any(|text| text.contains(&format!("<{marker}")))
        {
            marker.push('x');
        }
        let mut tokens = tokens
            .iter()
            .filter(|value| !value.is_empty())
            .map(String::as_str)
            .collect::<Vec<_>>();
        tokens.sort_unstable_by_key(|token| (Reverse(token.len()), *token));
        tokens.dedup();
        let originals = if tokens.is_empty() {
            None
        } else {
            let pattern = tokens
                .into_iter()
                .map(regex_lite::escape)
                .collect::<Vec<_>>()
                .join("|");
            Some(Regex::new(&pattern).map_err(|_| HttpError::InvalidRequest)?)
        };
        let tags = Regex::new(&format!(r"<{marker}>(\s*)(\d+)(\s*)</{marker}>"))
            .map_err(|_| HttpError::InvalidConfiguration)?;
        Ok(Self {
            marker,
            originals,
            tags,
            caller_markup,
        })
    }

    pub fn marker(&self) -> &str {
        &self.marker
    }

    pub fn mask(&self, raw: &str) -> Masked {
        let mut wire = String::new();
        let mut originals = Vec::new();
        let mut end = 0;
        if let Some(pattern) = &self.originals {
            for token in pattern.find_iter(raw) {
                self.push_text(&mut wire, &raw[end..token.start()]);
                write!(wire, "<{0}>{1}</{0}>", self.marker, originals.len())
                    .expect("string writes cannot fail");
                originals.push(token.as_str().to_owned());
                end = token.end();
            }
        }
        self.push_text(&mut wire, &raw[end..]);
        Masked { wire, originals }
    }

    pub fn restore(&self, translated: &str, masked: &Masked) -> Result<String, HttpError> {
        let mut result = String::new();
        let mut seen = vec![false; masked.originals.len()];
        let mut end = 0;
        for capture in self.tags.captures_iter(translated) {
            let tag = capture.get(0).expect("matching tag");
            let index = capture[2]
                .parse::<usize>()
                .map_err(|_| HttpError::InvalidResponse)?;
            if seen.get(index) != Some(&false) {
                return Err(HttpError::InvalidResponse);
            }
            seen[index] = true;
            self.push_translated(&mut result, &translated[end..tag.start()]);
            result.push_str(&capture[1]);
            result.push_str(&masked.originals[index]);
            result.push_str(&capture[3]);
            end = tag.end();
        }
        if seen.iter().any(|present| !*present) {
            return Err(HttpError::InvalidResponse);
        }
        self.push_translated(&mut result, &translated[end..]);
        Ok(result)
    }

    fn push_text(&self, result: &mut String, text: &str) {
        if self.caller_markup {
            result.push_str(text);
            return;
        }
        for char in text.chars() {
            match char {
                '&' => result.push_str("&amp;"),
                '<' => result.push_str("&lt;"),
                '>' => result.push_str("&gt;"),
                value => result.push(value),
            }
        }
    }

    fn push_translated(&self, result: &mut String, mut text: &str) {
        if self.caller_markup {
            result.push_str(text);
            return;
        }
        while let Some((before, after)) = text.split_once('&') {
            result.push_str(before);
            if let Some((remove, value)) = entity(after) {
                result.push(value);
                text = &after[remove..];
            } else {
                result.push('&');
                text = after;
            }
        }
        result.push_str(text);
    }
}

fn entity(text: &str) -> Option<(usize, char)> {
    let end = text.bytes().take(16).position(|byte| byte == b';')?;
    let name = text.get(..end)?;
    let value = match name.to_ascii_lowercase().as_str() {
        "amp" => '&',
        "lt" => '<',
        "gt" => '>',
        "quot" => '"',
        "apos" => '\'',
        "nbsp" => '\u{a0}',
        rest if rest.starts_with("#x") => {
            let digits = &rest[2..];
            if digits.is_empty() || !digits.bytes().all(|byte| byte.is_ascii_hexdigit()) {
                return None;
            }
            char::from_u32(u32::from_str_radix(digits, 16).ok()?)?
        }
        rest if rest.starts_with('#') => {
            let digits = &rest[1..];
            if digits.is_empty() || !digits.bytes().all(|byte| byte.is_ascii_digit()) {
                return None;
            }
            char::from_u32(digits.parse().ok()?)?
        }
        _ => return None,
    };
    Some((name.len() + 1, value))
}
