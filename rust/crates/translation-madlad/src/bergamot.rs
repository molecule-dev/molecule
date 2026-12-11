//! Bergamot translation routing with direct models and an English pivot.

use std::{
    collections::{BTreeSet, HashSet},
    sync::LazyLock,
    sync::atomic::{AtomicU64, Ordering},
    time::Duration,
};

use async_trait::async_trait;
use http::Method;
use molecule_api::{
    ai_translation::{
        LanguageType, SupportedLanguage, TranslateParams, TranslatedText, TranslationResult,
        TranslationUsage, Translator, language_name,
    },
    http::HttpError,
};
use molecule_api_http::{ServiceClient, accepted, json, send};
use regex::{Captures, Regex};
use serde::{Deserialize, Serialize};
use tokio::sync::OnceCell;
use url::Url;

use crate::{
    MAX_REQUEST_BYTES, MAX_REQUEST_TEXTS,
    protect::{MARKER_FORMS, Marker, Pieces, js_whitespace, pattern},
};

const PIVOT: &str = "en";
const JS_NON_NEWLINE_SPACE: &str = r"[\t\x0b\x0c\r\u{0020}\u{00a0}\u{1680}\u{2000}-\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}\u{feff}]";

static HTML_MARKER: LazyLock<Marker> = LazyLock::new(|| {
    Marker::new(
        "html",
        "<x id=\"",
        "\"></x>",
        r#"<x\s+id="([0-9]+)"\s*></x>"#,
    )
});

static HTML_TAG_SPACED: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(&format!(
        r#"({JS_NON_NEWLINE_SPACE}*)<x\s+id="([0-9]+)"\s*></x>({JS_NON_NEWLINE_SPACE}*)"#
    ))
    .expect("bergamot spaced html marker regex")
});

static ENTITY_PATTERN: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)&(#\d+|#x[0-9a-f]+|amp|lt|gt|quot|apos|nbsp);").expect("html entity regex")
});

static NO_SPACE_SCRIPT: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"[\p{Han}\p{Hiragana}\p{Katakana}\p{Thai}\p{Lao}\p{Khmer}\p{Myanmar}\u{3000}-\u{303f}\u{ff00}-\u{ffef}]")
        .expect("no-space script regex")
});

static LETTER_OR_NUMBER: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"[\p{L}\p{N}]").expect("letter or number regex"));

/// One protected occurrence and the spacing around it in the source text.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ProtectedSpan {
    pub text: String,
    pub space_before: bool,
    pub space_after: bool,
}

#[derive(Clone, Debug, Deserialize, Eq, Hash, PartialEq, Serialize)]
pub struct LanguagePair {
    pub from: String,
    pub to: String,
}

#[derive(Deserialize)]
struct ModelList {
    pairs: Vec<LanguagePair>,
}

#[derive(Serialize)]
struct TranslationRequest<'a> {
    route: &'a [LanguagePair],
    texts: &'a [String],
    html: bool,
}

#[derive(Deserialize)]
struct TranslationReply {
    translations: Vec<String>,
}

pub struct Bergamot {
    client: ServiceClient,
    pairs: OnceCell<HashSet<LanguagePair>>,
    characters: AtomicU64,
}

impl Bergamot {
    pub fn new(endpoint: &str, timeout: Duration) -> Result<Self, HttpError> {
        let endpoint = Url::parse(endpoint).map_err(|_| HttpError::InvalidConfiguration)?;
        if !matches!(
            endpoint.host_str(),
            Some("127.0.0.1" | "localhost" | "[::1]")
        ) || !matches!(endpoint.scheme(), "https" | "http")
        {
            return Err(HttpError::InvalidConfiguration);
        }
        let client = ServiceClient::new(endpoint.as_str(), None, timeout)?;
        Ok(Self {
            client,
            pairs: OnceCell::new(),
            characters: AtomicU64::new(0),
        })
    }

    async fn pairs(&self) -> Result<&HashSet<LanguagePair>, HttpError> {
        self.pairs
            .get_or_try_init(|| async {
                let reply = accepted(send(self.client.request(Method::GET, &["models"])?).await?)?;
                let list: ModelList = json(reply).await?;
                if list.pairs.is_empty()
                    || list.pairs.len() > 4096
                    || list
                        .pairs
                        .iter()
                        .any(|pair| !proper_code(&pair.from) || !proper_code(&pair.to))
                {
                    return Err(HttpError::InvalidResponse);
                }
                Ok(list.pairs.into_iter().collect())
            })
            .await
    }

    async fn route(&self, source: &str, target: &str) -> Result<Vec<LanguagePair>, HttpError> {
        let model = |from: &str, to: &str| LanguagePair {
            from: from.into(),
            to: to.into(),
        };
        let direct = model(source, target);
        let available = self.pairs().await?;
        if available.contains(&direct) {
            return Ok(vec![direct]);
        }
        let via = [model(source, PIVOT), model(PIVOT, target)];
        if via.iter().all(|leg| available.contains(leg)) {
            Ok(via.into())
        } else {
            Err(HttpError::InvalidRequest)
        }
    }

    async fn batch(
        &self,
        route: &[LanguagePair],
        texts: &[String],
        html: bool,
    ) -> Result<Vec<String>, HttpError> {
        let request = self
            .client
            .request(Method::POST, &["translate"])?
            .json(&TranslationRequest { route, texts, html });
        let response = accepted(send(request).await?)?;
        let data: TranslationReply = json(response).await?;
        if data.translations.len() != texts.len() {
            return Err(HttpError::InvalidResponse);
        }
        Ok(data.translations)
    }
}

#[async_trait]
impl Translator for Bergamot {
    fn name(&self) -> &'static str {
        "bergamot"
    }

    async fn translate(&self, params: &TranslateParams) -> Result<TranslationResult, HttpError> {
        let texts = params.text.as_slice();
        if texts.is_empty() {
            return Ok(TranslationResult::default());
        }
        let bytes = texts
            .iter()
            .map(String::len)
            .fold(0usize, usize::saturating_add);
        if texts.len() > MAX_REQUEST_TEXTS
            || bytes > MAX_REQUEST_BYTES
            || params.protect.len() > MAX_REQUEST_TEXTS
            || params.protect.iter().any(|token| token.len() > 4096)
        {
            return Err(HttpError::InvalidRequest);
        }
        let source = language_code(params.source_lang.as_deref().unwrap_or(PIVOT));
        let target = language_code(&params.target_lang);
        if !proper_code(&source) || !proper_code(&target) {
            return Err(HttpError::InvalidRequest);
        }
        let total = texts
            .iter()
            .map(|text| text.encode_utf16().count() as u64)
            .sum::<u64>();
        self.characters.fetch_add(total, Ordering::Relaxed);
        let translated = if source == target {
            texts.to_vec()
        } else {
            let route = self.route(&source, &target).await?;
            let matcher = pattern(&params.protect).map_err(|_| HttpError::InvalidRequest)?;
            let pieces = texts
                .iter()
                .map(|text| Pieces::split(text, matcher.as_ref()))
                .collect::<Vec<_>>();
            let markup = params.tag_handling.is_some();
            let mut result = vec![None; texts.len()];
            if !markup {
                let masked = pieces
                    .iter()
                    .map(|piece| MARKER_FORMS[2].mask(piece))
                    .collect::<Vec<_>>();
                for (index, translation) in
                    self.batch(&route, &masked, false).await?.iter().enumerate()
                {
                    result[index] = MARKER_FORMS[2].restore(translation, &pieces[index]);
                }
            }
            let missing = result
                .iter()
                .enumerate()
                .filter_map(|(index, item)| item.is_none().then_some(index))
                .collect::<Vec<_>>();
            if !missing.is_empty() {
                let masked = missing
                    .iter()
                    .map(|index| html_mask(&pieces[*index], markup))
                    .collect::<Vec<_>>();
                let output = self.batch(&route, &masked, true).await?;
                for (index, translation) in missing.into_iter().zip(output) {
                    if !HTML_MARKER.intact(&translation, &pieces[index]) {
                        continue;
                    }
                    let spans = find_protected_with_pattern(&texts[index], matcher.as_ref());
                    result[index] = Some(unmask_html(&translation, &spans, &texts[index], markup));
                }
            }
            result
                .into_iter()
                .collect::<Option<Vec<_>>>()
                .ok_or(HttpError::InvalidResponse)?
        };
        Ok(TranslationResult {
            translations: translated
                .into_iter()
                .map(|text| TranslatedText {
                    text,
                    detected_source_lang: source.clone(),
                })
                .collect(),
        })
    }

    async fn supported_languages(
        &self,
        language_type: Option<LanguageType>,
    ) -> Result<Vec<SupportedLanguage>, HttpError> {
        let side = language_type.unwrap_or(LanguageType::Source);
        let mut codes = BTreeSet::from([PIVOT]);
        for pair in self.pairs().await? {
            match side {
                LanguageType::Source if pair.to == PIVOT => {
                    codes.insert(&pair.from);
                }
                LanguageType::Target if pair.from == PIVOT => {
                    codes.insert(&pair.to);
                }
                _ => {}
            }
        }
        Ok(codes
            .into_iter()
            .map(|language| SupportedLanguage {
                language: language.into(),
                name: language_name(language).into(),
                supports_formality: None,
            })
            .collect())
    }

    async fn usage(&self) -> Result<TranslationUsage, HttpError> {
        Ok(TranslationUsage {
            character_count: self.characters.load(Ordering::Relaxed),
            character_limit: None,
        })
    }
}

pub fn language_code(code: &str) -> String {
    let lower = code.trim().to_ascii_lowercase().replace('_', "-");
    let mut segments = lower.split('-');
    match segments.next().unwrap_or_default() {
        "zh" => {
            if segments.any(|segment| matches!(segment, "hant" | "tw" | "hk" | "mo")) {
                "zh-Hant".into()
            } else {
                "zh-Hans".into()
            }
        }
        "no" => "nb".into(),
        "iw" => "he".into(),
        "in" => "id".into(),
        "tl" => "fil".into(),
        base => base.into(),
    }
}

fn proper_code(code: &str) -> bool {
    !code.is_empty()
        && code.len() <= 12
        && code
            .bytes()
            .all(|byte| byte.is_ascii_alphabetic() || byte == b'-')
}

/// Escape the HTML-significant characters of plain text (`&`, `<`, `>`).
pub fn escape_html(text: &str) -> String {
    text.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}

/// Decode named and numeric HTML character entities back to plain text in a single pass.
pub fn decode_entities(value: &str) -> String {
    ENTITY_PATTERN
        .replace_all(value, |captures: &Captures<'_>| {
            let full = &captures[0];
            let entity = &captures[1];
            if let Some(rest) = entity.strip_prefix('#') {
                let parsed =
                    if let Some(hex) = rest.strip_prefix('x').or_else(|| rest.strip_prefix('X')) {
                        u32::from_str_radix(hex, 16).ok()
                    } else {
                        rest.parse::<u32>().ok()
                    };
                parsed
                    .and_then(char::from_u32)
                    .map(|ch| ch.to_string())
                    .unwrap_or_else(|| full.to_owned())
            } else {
                match entity.to_ascii_lowercase().as_str() {
                    "amp" => "&",
                    "lt" => "<",
                    "gt" => ">",
                    "quot" => "\"",
                    "apos" => "'",
                    "nbsp" => "\u{00a0}",
                    _ => full,
                }
                .to_owned()
            }
        })
        .into_owned()
}

/// Find every protected occurrence in `text` along with its surrounding spacing.
pub fn find_protected(text: &str, protect: &[String]) -> Result<Vec<ProtectedSpan>, regex::Error> {
    let matcher = pattern(protect)?;
    Ok(find_protected_with_pattern(text, matcher.as_ref()))
}

fn find_protected_with_pattern(text: &str, matcher: Option<&Regex>) -> Vec<ProtectedSpan> {
    let Some(matcher) = matcher else {
        return Vec::new();
    };
    matcher
        .find_iter(text)
        .map(|found| {
            let space_before = text[..found.start()]
                .chars()
                .next_back()
                .is_some_and(js_whitespace);
            let space_after = text[found.end()..]
                .chars()
                .next()
                .is_some_and(js_whitespace);
            ProtectedSpan {
                text: found.as_str().to_owned(),
                space_before,
                space_after,
            }
        })
        .collect()
}

/// Restore `<x id="N"></x>` placeholders and rebuild spacing around them from `source`.
pub fn unmask_html(
    translated: &str,
    spans: &[ProtectedSpan],
    source: &str,
    caller_markup: bool,
) -> String {
    let decoded = if caller_markup {
        translated.to_owned()
    } else {
        decode_entities(translated)
    };
    let mut restored = String::with_capacity(decoded.len());
    let mut last = 0;
    for captures in HTML_TAG_SPACED.captures_iter(&decoded) {
        let full = captures.get(0).expect("full match");
        restored.push_str(&decoded[last..full.start()]);
        let before = captures.get(1).map_or("", |m| m.as_str());
        let index = captures
            .get(2)
            .and_then(|m| m.as_str().parse::<usize>().ok());
        let after = captures.get(3).map_or("", |m| m.as_str());
        if let Some(span) = index.and_then(|i| spans.get(i)) {
            let prev = decoded[..full.start()].chars().next_back();
            let next = decoded[full.end()..].chars().next();
            let prev_str = prev.map(|ch| ch.to_string());
            let next_str = next.map(|ch| ch.to_string());
            let space_before = prev_str.as_deref().is_some_and(|ch| {
                !NO_SPACE_SCRIPT.is_match(ch) && (!before.is_empty() || span.space_before)
            });
            let space_after = next_str.as_deref().is_some_and(|ch| {
                !NO_SPACE_SCRIPT.is_match(ch)
                    && (!after.is_empty() || (span.space_after && LETTER_OR_NUMBER.is_match(ch)))
            });
            if space_before {
                restored.push(' ');
            }
            restored.push_str(&span.text);
            if space_after {
                restored.push(' ');
            }
        } else {
            restored.push_str(full.as_str());
        }
        last = full.end();
    }
    restored.push_str(&decoded[last..]);
    if !source.chars().next().is_some_and(js_whitespace) {
        restored = restored.trim_start_matches(js_whitespace).to_owned();
    }
    if !source.chars().next_back().is_some_and(js_whitespace) {
        restored = restored.trim_end_matches(js_whitespace).to_owned();
    }
    restored
}

fn html_mask(pieces: &Pieces<'_>, already_markup: bool) -> String {
    if already_markup {
        return HTML_MARKER.mask(pieces);
    }
    let mut result = String::new();
    for (index, text) in pieces.segments().iter().enumerate() {
        if index > 0 {
            result.push_str(&format!("<x id=\"{}\"></x>", index - 1));
        }
        result.push_str(&escape_html(text));
    }
    result
}
