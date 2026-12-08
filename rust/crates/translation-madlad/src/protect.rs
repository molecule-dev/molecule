use std::sync::LazyLock;

use regex_lite::{Captures, Regex};

pub(crate) static FORMS: LazyLock<[Marker; 3]> = LazyLock::new(|| {
    [
        Marker::new("[", "]", r"\[\s*([0-9]+)\s*\]"),
        Marker::new("<x", "/>", r"<\s*x\s*([0-9]+)\s*/?\s*>"),
        Marker::new("⟦", "⟧", r"⟦\s*([0-9]+)\s*⟧"),
    ]
});

pub(crate) struct Marker {
    prefix: &'static str,
    suffix: &'static str,
    pattern: Regex,
}

impl Marker {
    pub(crate) fn new(prefix: &'static str, suffix: &'static str, pattern: &str) -> Self {
        Self {
            prefix,
            suffix,
            pattern: Regex::new(pattern).expect("known placeholder pattern"),
        }
    }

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

    pub fn restore(&self, translated: &str, pieces: &Pieces<'_>) -> Option<String> {
        let mut seen = vec![false; pieces.protected.len()];
        for marker in self.pattern.captures_iter(translated) {
            let index = marker[1].parse::<usize>().ok()?;
            if std::mem::replace(seen.get_mut(index)?, true) {
                return None;
            }
        }
        seen.iter().all(|present| *present).then(|| {
            self.pattern
                .replace_all(translated, |marker: &Captures<'_>| {
                    let index = marker[1]
                        .parse::<usize>()
                        .expect("validated placeholder index");
                    pieces.protected[index].to_owned()
                })
                .into_owned()
        })
    }
}

pub(crate) fn pattern(tokens: &[String]) -> Result<Option<Regex>, regex_lite::Error> {
    let mut tokens: Vec<_> = tokens.iter().filter(|token| !token.is_empty()).collect();
    tokens.sort_by(|a, b| b.len().cmp(&a.len()).then_with(|| a.cmp(b)));
    tokens.dedup();
    if tokens.is_empty() {
        return Ok(None);
    }
    let alternatives = tokens
        .into_iter()
        .map(|token| regex_lite::escape(token))
        .collect::<Vec<_>>()
        .join("|");
    Regex::new(&alternatives).map(Some)
}

pub(crate) struct Pieces<'a> {
    pub text: Vec<&'a str>,
    protected: Vec<&'a str>,
}

impl<'a> Pieces<'a> {
    pub fn split(text: &'a str, pattern: Option<&Regex>) -> Self {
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

    pub fn assemble(&self, translated: &mut impl Iterator<Item = String>) -> Option<String> {
        let mut result = String::new();
        for (index, piece) in self.text.iter().enumerate() {
            if let Some(token) = index.checked_sub(1).and_then(|i| self.protected.get(i)) {
                result.push_str(token);
            }
            if translatable(piece) {
                let lead = piece.len() - piece.trim_start().len();
                let trail = piece.trim_end().len();
                result.push_str(&piece[..lead]);
                result.push_str(translated.next()?.trim());
                result.push_str(&piece[trail..]);
            } else {
                result.push_str(piece);
            }
        }
        Some(result)
    }
}

pub(crate) fn translatable(piece: &str) -> bool {
    piece.chars().any(char::is_alphanumeric)
}
