//! Protect literal substrings when translating through an engine without markup support.

use std::{cmp::Reverse, collections::HashSet, sync::LazyLock};

use regex::{Captures, Regex};

const JS_SPACE: &str = r"[\t-\r\u{0020}\u{00a0}\u{1680}\u{2000}-\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}\u{feff}]";
static LETTER_OR_NUMBER: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"[\p{L}\p{N}]").expect("letter or number categories"));

/// The three placeholder formats, in the order attempted by the provider.
pub static MARKER_FORMS: LazyLock<[Marker; 3]> = LazyLock::new(|| {
    [
        Marker::new("brackets", "[", "]", r"\[\s*([0-9]+)\s*\]"),
        Marker::new("xml", "<x", "/>", r"<\s*x\s*([0-9]+)\s*/?\s*>"),
        Marker::new("tokens", "⟦", "⟧", r"⟦\s*([0-9]+)\s*⟧"),
    ]
});

/// A recognized placeholder form and the rules for restoring its original text.
pub struct Marker {
    name: &'static str,
    prefix: &'static str,
    suffix: &'static str,
    pattern: Regex,
}

impl Marker {
    pub(crate) fn new(
        name: &'static str,
        prefix: &'static str,
        suffix: &'static str,
        pattern: &str,
    ) -> Self {
        Self {
            name,
            prefix,
            suffix,
            pattern: Regex::new(&pattern.replace(r"\s", JS_SPACE))
                .expect("known placeholder pattern"),
        }
    }

    /// Diagnostic name used by the published provider.
    pub fn name(&self) -> &'static str {
        self.name
    }

    /// Encode a single protected substring index in this marker format.
    pub fn write(&self, index: usize) -> String {
        format!("{}{index}{}", self.prefix, self.suffix)
    }

    /// Replace each protected substring in the source with a distinct marker.
    pub fn mask(&self, pieces: &Pieces<'_>) -> String {
        let mut text = pieces.text[0].to_owned();
        for (index, piece) in pieces.text.iter().skip(1).enumerate() {
            text.push_str(self.prefix);
            text.push_str(&index.to_string());
            text.push_str(self.suffix);
            text.push_str(piece);
        }
        text
    }

    /// Check whether the translated text has each source marker exactly once.
    pub fn intact(&self, translated: &str, pieces: &Pieces<'_>) -> bool {
        let mut seen = vec![false; pieces.protected.len()];
        for marker in self.pattern.captures_iter(translated) {
            let Some(valid) = marker[1]
                .parse::<usize>()
                .ok()
                .and_then(|index| seen.get_mut(index))
            else {
                return false;
            };
            if std::mem::replace(valid, true) {
                return false;
            }
        }
        seen.iter().all(|present| *present)
    }

    /// Replace known markers and leave unknown markers in the text.
    pub fn unmask(&self, translated: &str, pieces: &Pieces<'_>) -> String {
        self.pattern
            .replace_all(translated, |marker: &Captures<'_>| {
                marker[1]
                    .parse::<usize>()
                    .ok()
                    .and_then(|index| pieces.protected.get(index).copied())
                    .unwrap_or(&marker[0])
                    .to_owned()
            })
            .into_owned()
    }

    /// Restore a translation only when it retained the full set of markers.
    pub fn restore(&self, translated: &str, pieces: &Pieces<'_>) -> Option<String> {
        self.intact(translated, pieces)
            .then(|| self.unmask(translated, pieces))
    }
}

pub(crate) fn pattern(tokens: &[String]) -> Result<Option<Regex>, regex::Error> {
    let mut seen = HashSet::new();
    let mut tokens: Vec<_> = tokens
        .iter()
        .filter(|token| !token.is_empty() && seen.insert(token.as_str()))
        .collect();
    tokens.sort_by_key(|token| Reverse(token.encode_utf16().count()));
    if tokens.is_empty() {
        return Ok(None);
    }
    let alternatives = tokens
        .into_iter()
        .map(|token| regex::escape(token))
        .collect::<Vec<_>>()
        .join("|");
    Regex::new(&alternatives).map(Some)
}

/// The translatable pieces and original literals from one source string.
pub struct Pieces<'a> {
    text: Vec<&'a str>,
    protected: Vec<&'a str>,
}

impl<'a> Pieces<'a> {
    /// Split at the longest matching literal at each position.
    pub fn new(text: &'a str, tokens: &[String]) -> Result<Self, regex::Error> {
        Ok(Self::split(text, pattern(tokens)?.as_ref()))
    }

    pub(crate) fn split(text: &'a str, pattern: Option<&Regex>) -> Self {
        let mut pieces = Self {
            text: Vec::new(),
            protected: Vec::new(),
        };
        let mut start = 0;
        for found in pattern
            .into_iter()
            .flat_map(|matcher| matcher.find_iter(text))
        {
            pieces.text.push(&text[start..found.start()]);
            pieces.protected.push(found.as_str());
            start = found.end();
        }
        pieces.text.push(&text[start..]);
        pieces
    }

    /// Return the protected literals in source order.
    pub fn originals(&self) -> &[&'a str] {
        &self.protected
    }

    /// Return the source segments between the protected literals.
    pub fn segments(&self) -> &[&'a str] {
        &self.text
    }

    /// Reassemble the source with translations of the pieces containing text or numbers.
    pub fn assemble(&self, translated: &mut impl Iterator<Item = String>) -> Option<String> {
        let mut result = String::new();
        for (index, piece) in self.text.iter().enumerate() {
            if let Some(token) = index.checked_sub(1).and_then(|i| self.protected.get(i)) {
                result.push_str(token);
            }
            if translatable(piece) {
                let lead = piece.len() - piece.trim_start_matches(js_whitespace).len();
                let trail = piece.trim_end_matches(js_whitespace).len();
                result.push_str(&piece[..lead]);
                result.push_str(translated.next()?.trim_matches(js_whitespace));
                result.push_str(&piece[trail..]);
            } else {
                result.push_str(piece);
            }
        }
        Some(result)
    }
}

/// Check whether the segment contains a Unicode letter or number.
pub fn translatable(piece: &str) -> bool {
    LETTER_OR_NUMBER.is_match(piece)
}

pub(crate) fn js_whitespace(character: char) -> bool {
    character == '\u{feff}' || (character.is_whitespace() && character != '\u{0085}')
}
