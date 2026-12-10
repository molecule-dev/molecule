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
use serde::{Deserialize, Serialize};
use tokio::sync::OnceCell;
use url::Url;

use crate::{
    MAX_REQUEST_BYTES, MAX_REQUEST_TEXTS,
    protect::{MARKER_FORMS, Marker, Pieces, pattern},
};

const PIVOT: &str = "en";
static HTML_MARKER: LazyLock<Marker> = LazyLock::new(|| {
    Marker::new(
        "html",
        "<x id=\"",
        "\"></x>",
        r#"<x\s+id="([0-9]+)"\s*></x>"#,
    )
});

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
                    let decoded = if markup {
                        translation
                    } else {
                        decode(&translation)
                    };
                    result[index] = HTML_MARKER.restore(&decoded, &pieces[index]);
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

fn html_mask(pieces: &Pieces<'_>, already_markup: bool) -> String {
    if already_markup {
        return HTML_MARKER.mask(pieces);
    }
    let mut result = String::new();
    for (index, text) in pieces.segments().iter().enumerate() {
        if index > 0 {
            result.push_str(&format!("<x id=\"{}\"></x>", index - 1));
        }
        result.push_str(
            &text
                .replace('&', "&amp;")
                .replace('<', "&lt;")
                .replace('>', "&gt;"),
        );
    }
    result
}

fn decode(value: &str) -> String {
    value
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&apos;", "'")
        .replace("&amp;", "&")
}
