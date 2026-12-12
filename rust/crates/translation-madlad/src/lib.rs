//! Translation through a configured MADLAD-400 sidecar.

pub mod bergamot;
pub mod protect;

use std::{
    collections::BTreeMap,
    sync::{
        LazyLock,
        atomic::{AtomicU64, Ordering},
    },
    time::Duration,
};

use async_trait::async_trait;
use http::{Method, header};
use molecule_api::{
    ai_translation::{
        LanguageType, SupportedLanguage, TranslateParams, TranslatedText, TranslationResult,
        TranslationUsage, Translator, language_name as shared_language_name,
    },
    http::HttpError,
};
use molecule_api_http::{
    Incoming, ServiceClient, accepted, ai_transport::secure_endpoint, json, send,
};
use protect::{MARKER_FORMS, Pieces, js_whitespace, translatable};
use serde::{Deserialize, Serialize};
use tokio::sync::OnceCell;
use url::Url;

const RETRIES: u32 = 3;
const MAX_REQUEST_TEXTS: usize = 512;
const MAX_REQUEST_BYTES: usize = 512 * 1024;

pub struct Config {
    pub base_url: String,
    pub timeout: Duration,
    pub first_retry_after: Duration,
    pub batch_size: usize,
    pub beam_size: u16,
    pub max_length: u16,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            base_url: "http://127.0.0.1:8765".to_owned(),
            timeout: Duration::from_secs(600),
            first_retry_after: Duration::from_secs(1),
            batch_size: 32,
            beam_size: 1,
            max_length: 256,
        }
    }
}

pub struct Madlad {
    client: ServiceClient,
    config: Config,
    languages: OnceCell<Vec<String>>,
    characters_translated: AtomicU64,
}

impl Madlad {
    pub fn new(key: Option<&str>, config: Config) -> Result<Self, HttpError> {
        let url = Url::parse(config.base_url.trim_end_matches('/'))
            .map_err(|_| HttpError::InvalidConfiguration)?;
        if !secure_endpoint(&url)
            || !(1..=128).contains(&config.batch_size)
            || !(1..=32).contains(&config.beam_size)
            || !(1..=4096).contains(&config.max_length)
        {
            return Err(HttpError::InvalidConfiguration);
        }
        let credential = key
            .filter(|key| !key.is_empty())
            .map(|key| (header::AUTHORIZATION, format!("Bearer {key}")));
        Ok(Self {
            client: ServiceClient::new(url.as_str(), credential, config.timeout)?,
            config,
            languages: OnceCell::new(),
            characters_translated: AtomicU64::new(0),
        })
    }

    pub fn from_env() -> Result<Self, HttpError> {
        let mut config = Config::default();
        if let Ok(url) = std::env::var("MADLAD_BASE_URL") {
            config.base_url = url;
        }
        Self::new(std::env::var("MADLAD_API_KEY").ok().as_deref(), config)
    }

    async fn fetch<B: Serialize + Sync>(
        &self,
        method: Method,
        path: &str,
        body: Option<&B>,
    ) -> Result<Incoming, HttpError> {
        for attempt in 0..=RETRIES {
            if attempt > 0 {
                let delay = self
                    .config
                    .first_retry_after
                    .saturating_mul(2_u32.pow(attempt - 1));
                tokio::time::sleep(delay).await;
            }
            let mut request = self.client.request(method.clone(), &[path])?;
            if let Some(body) = body {
                request = request.json(body);
            }
            match send(request).await {
                Ok(response)
                    if attempt < RETRIES && matches!(response.status().as_u16(), 502..=504) => {}
                Err(HttpError::TimedOut | HttpError::Unavailable) if attempt < RETRIES => {}
                Ok(response) => return accepted(response),
                Err(error) => return Err(error),
            }
        }
        Err(HttpError::Unavailable)
    }

    async fn languages(&self) -> Result<&[String], HttpError> {
        self.languages
            .get_or_try_init(|| async {
                let response = self.fetch(Method::GET, "languages", None::<&()>).await?;
                let result: LanguageResponse = json(response).await?;
                if result.languages.is_empty()
                    || result.languages.len() > 4096
                    || result.languages.iter().any(|code| !language_code(code))
                {
                    return Err(HttpError::InvalidResponse);
                }
                Ok(result.languages)
            })
            .await
            .map(Vec::as_slice)
    }

    async fn batch(&self, texts: Vec<String>, target: &str) -> Result<Vec<String>, HttpError> {
        let mut translated = Vec::with_capacity(texts.len());
        for texts in texts.chunks(self.config.batch_size) {
            let body = Request {
                texts,
                target,
                beam_size: self.config.beam_size,
                max_length: self.config.max_length,
            };
            let response = self.fetch(Method::POST, "translate", Some(&body)).await?;
            let parsed: Response = json(response).await?;
            if parsed.translations.len() != texts.len() {
                return Err(HttpError::InvalidResponse);
            }
            translated.extend(parsed.translations);
        }
        Ok(translated)
    }
}

#[async_trait]
impl Translator for Madlad {
    fn name(&self) -> &'static str {
        "madlad"
    }

    async fn translate(&self, params: &TranslateParams) -> Result<TranslationResult, HttpError> {
        let texts = params.text.as_slice();
        if texts.is_empty() {
            return Ok(TranslationResult::default());
        }
        if texts.len() > MAX_REQUEST_TEXTS
            || params.protect.len() > 256
            || texts.iter().map(String::len).sum::<usize>() > MAX_REQUEST_BYTES
            || params.protect.iter().map(String::len).sum::<usize>() > MAX_REQUEST_BYTES / 16
        {
            return Err(HttpError::InvalidRequest);
        }
        let known = self.languages().await?;
        let target = target_code(&params.target_lang, known);
        if !known.contains(&target) {
            return Err(HttpError::InvalidRequest);
        }
        self.characters_translated.fetch_add(
            texts
                .iter()
                .map(|text| text.encode_utf16().count() as u64)
                .sum::<u64>(),
            Ordering::Relaxed,
        );
        let pattern = protect::pattern(&params.protect).map_err(|_| HttpError::InvalidRequest)?;
        let pieces: Vec<_> = texts
            .iter()
            .map(|text| Pieces::split(text, pattern.as_ref()))
            .collect();
        let mut result = vec![None; texts.len()];
        let mut remaining: Vec<_> = (0..texts.len()).collect();
        for form in MARKER_FORMS.iter() {
            if remaining.is_empty() {
                break;
            }
            let masked = remaining.iter().map(|&i| form.mask(&pieces[i])).collect();
            let output = self.batch(masked, &target).await?;
            for (&index, translated) in remaining.iter().zip(output) {
                result[index] = form.restore(&translated, &pieces[index]);
            }
            remaining.retain(|index| result[*index].is_none());
        }
        if !remaining.is_empty() {
            let chunks: Vec<_> = remaining
                .iter()
                .flat_map(|&i| pieces[i].segments().iter())
                .filter(|text| translatable(text))
                .map(|text| text.trim_matches(js_whitespace).to_owned())
                .collect();
            let mut output = self.batch(chunks, &target).await?.into_iter();
            for index in remaining {
                result[index] = pieces[index].assemble(&mut output);
            }
        }
        let source = params.source_lang.as_deref().unwrap_or_default();
        let translations = result
            .into_iter()
            .map(|text| {
                Ok(TranslatedText {
                    text: text.ok_or(HttpError::InvalidResponse)?,
                    detected_source_lang: source.to_owned(),
                })
            })
            .collect::<Result<Vec<_>, HttpError>>()?;
        Ok(TranslationResult { translations })
    }

    async fn supported_languages(
        &self,
        _: Option<LanguageType>,
    ) -> Result<Vec<SupportedLanguage>, HttpError> {
        Ok(self
            .languages()
            .await?
            .iter()
            .map(|code| SupportedLanguage {
                language: code.to_owned(),
                name: language_name(code),
                supports_formality: None,
            })
            .collect())
    }

    async fn usage(&self) -> Result<TranslationUsage, HttpError> {
        Ok(TranslationUsage {
            character_count: self.characters_translated.load(Ordering::Relaxed),
            character_limit: None,
        })
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Request<'a> {
    texts: &'a [String],
    target: &'a str,
    beam_size: u16,
    max_length: u16,
}

#[derive(Deserialize)]
struct LanguageResponse {
    languages: Vec<String>,
}

#[derive(Deserialize)]
struct Response {
    translations: Vec<String>,
}

fn language_code(code: &str) -> bool {
    // The pinned vocabulary also reports the reserved, bare <2> token.
    code.len() <= 35
        && code
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))
}

pub fn target_code(code: &str, known: &[String]) -> String {
    let trimmed = code.trim_matches(js_whitespace);
    if known.iter().any(|code| code == trimmed) {
        return trimmed.into();
    }
    let lower = trimmed.to_ascii_lowercase().replace('_', "-");
    let mut subtags = lower.split('-');
    let base = subtags.next().unwrap_or_default();
    match base {
        "zh" if subtags.any(|s| matches!(s, "hant" | "tw" | "hk" | "mo")) => "zh_Hant",
        "nb" => "no",
        "iw" => "he",
        "in" => "id",
        "tl" => "fil",
        _ => base,
    }
    .to_owned()
}

#[derive(Deserialize)]
struct LanguageCatalog {
    languages: BTreeMap<String, String>,
}

static LANGUAGE_CATALOG: LazyLock<LanguageCatalog> = LazyLock::new(|| {
    serde_json::from_str(include_str!("language_names.json"))
        .expect("pinned MADLAD vocabulary language names")
});

/// Return the published English label for a token in the pinned MADLAD vocabulary.
pub fn language_name(code: &str) -> String {
    LANGUAGE_CATALOG
        .languages
        .get(code)
        .cloned()
        .unwrap_or_else(|| shared_language_name(&code.replace('_', "-")).to_owned())
}
