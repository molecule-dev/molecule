//! Google Cloud Translation v2 with bounded batches and protected substrings.

mod protect;

use std::{
    sync::atomic::{AtomicU64, Ordering},
    time::Duration,
};

use async_trait::async_trait;
use http::{HeaderName, Method};
use molecule_api::{
    ai_translation::{
        LanguageType, SupportedLanguage, TranslateParams, TranslatedText, TranslationResult,
        TranslationUsage, Translator,
    },
    http::HttpError,
};
use molecule_api_http::{
    Incoming, ServiceClient, accepted, ai_transport::secure_endpoint, body, json, send,
};
use serde::{Deserialize, Serialize};
use url::Url;

use protect::Protection;

const PATH: &[&str] = &["language", "translate", "v2"];
const MAX_TEXTS: usize = 128;
const MAX_CHARACTERS: usize = 25_000;
const RETRIES: u32 = 5;

pub struct GoogleConfig {
    pub base_url: String,
    pub timeout: Duration,
    pub retry_delay: Duration,
}

impl Default for GoogleConfig {
    fn default() -> Self {
        Self {
            base_url: "https://translation.googleapis.com".to_owned(),
            timeout: Duration::from_secs(30),
            retry_delay: Duration::from_secs(1),
        }
    }
}

pub struct GoogleTranslate {
    client: ServiceClient,
    retry_delay: Duration,
    characters_sent: AtomicU64,
}

impl GoogleTranslate {
    pub fn new(key: &str, config: GoogleConfig) -> Result<Self, HttpError> {
        let url = Url::parse(&config.base_url).map_err(|_| HttpError::InvalidConfiguration)?;
        if !secure_endpoint(&url) || key.is_empty() {
            return Err(HttpError::InvalidConfiguration);
        }
        Ok(Self {
            client: ServiceClient::new(
                url.as_str(),
                Some((HeaderName::from_static("x-goog-api-key"), key.to_owned())),
                config.timeout,
            )?,
            retry_delay: config.retry_delay,
            characters_sent: AtomicU64::default(),
        })
    }

    pub fn from_env() -> Result<Self, HttpError> {
        let config = GoogleConfig::default();
        Self::new(
            &std::env::var("GOOGLE_TRANSLATE_API_KEY")
                .map_err(|_| HttpError::InvalidConfiguration)?,
            GoogleConfig {
                base_url: std::env::var("GOOGLE_TRANSLATE_BASE_URL")
                    .ok()
                    .filter(|url| !url.is_empty())
                    .unwrap_or(config.base_url),
                ..config
            },
        )
    }

    async fn with_retry(
        &self,
        request: impl Fn() -> Result<reqwest::RequestBuilder, HttpError> + Send,
    ) -> Result<Incoming, HttpError> {
        for attempt in 0..=RETRIES {
            let response = send(request()?).await?;
            let retry = match response.status().as_u16() {
                429 | 500 | 502 | 503 | 504 => true,
                403 if attempt < RETRIES => {
                    let bytes = body(response).await?;
                    let reason = String::from_utf8_lossy(&bytes).to_ascii_lowercase();
                    if !reason.contains("rate limit") && !reason.contains("ratelimit") {
                        return Err(HttpError::Rejected(403));
                    }
                    self.delay(attempt).await;
                    continue;
                }
                _ => false,
            };
            if !retry || attempt == RETRIES {
                return accepted(response);
            }
            drop(response);
            self.delay(attempt).await;
        }
        Err(HttpError::Unavailable)
    }

    async fn delay(&self, attempt: u32) {
        tokio::time::sleep(
            self.retry_delay
                .saturating_mul(2_u32.pow(attempt))
                .min(Duration::from_secs(30)),
        )
        .await;
    }

    async fn batch(
        &self,
        texts: &[String],
        params: &TranslateParams,
        protection: &Protection,
    ) -> Result<Vec<TranslatedText>, HttpError> {
        let masked = texts
            .iter()
            .map(|value| protection.mask(value))
            .collect::<Vec<_>>();
        let request = TranslateRequest {
            q: masked.iter().map(|value| value.source.as_str()).collect(),
            target: &params.target_lang,
            format: "html",
            source: params
                .source_lang
                .as_deref()
                .filter(|value| !value.is_empty()),
        };
        let response = self
            .with_retry(|| Ok(self.client.request(Method::POST, PATH)?.json(&request)))
            .await?;
        let amount = texts
            .iter()
            .map(|value| value.encode_utf16().count() as u64)
            .sum::<u64>();
        self.characters_sent.fetch_add(amount, Ordering::Relaxed);
        let response: Envelope<TranslateResponse> = json(response).await?;
        if response.data.translations.len() != masked.len() {
            return Err(HttpError::InvalidResponse);
        }
        Ok(response
            .data
            .translations
            .into_iter()
            .zip(&masked)
            .map(|(item, original)| TranslatedText {
                text: protection.restore(&item.translated_text, original),
                detected_source_lang: item
                    .detected_source_language
                    .or_else(|| params.source_lang.clone())
                    .unwrap_or_default(),
            })
            .collect())
    }
}

#[derive(Deserialize)]
struct Envelope<T> {
    data: T,
}

#[derive(Serialize)]
struct TranslateRequest<'a> {
    q: Vec<&'a str>,
    target: &'a str,
    format: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    source: Option<&'a str>,
}

#[derive(Deserialize)]
struct TranslateResponse {
    translations: Vec<Translated>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Translated {
    translated_text: String,
    detected_source_language: Option<String>,
}

#[derive(Deserialize)]
struct LanguagesResponse {
    languages: Vec<Language>,
}

#[derive(Deserialize)]
struct Language {
    language: String,
    name: Option<String>,
}

#[async_trait]
impl Translator for GoogleTranslate {
    fn name(&self) -> &'static str {
        "google"
    }

    async fn translate(&self, params: &TranslateParams) -> Result<TranslationResult, HttpError> {
        let texts = params.text.as_slice();
        let protection = Protection::new(&params.protect, params.tag_handling.is_some())?;
        let mut start = 0;
        let mut batch_characters = 0;
        let mut translations = Vec::new();
        for (index, text) in texts.iter().enumerate() {
            let characters = text.encode_utf16().count();
            if index > start
                && (index - start >= MAX_TEXTS || batch_characters + characters > MAX_CHARACTERS)
            {
                translations.append(
                    &mut self
                        .batch(&texts[start..index], params, &protection)
                        .await?,
                );
                start = index;
                batch_characters = 0;
            }
            batch_characters += characters;
        }
        if start < texts.len() {
            translations.append(&mut self.batch(&texts[start..], params, &protection).await?);
        }
        Ok(TranslationResult { translations })
    }

    async fn supported_languages(
        &self,
        _language_type: Option<LanguageType>,
    ) -> Result<Vec<SupportedLanguage>, HttpError> {
        let response = self
            .with_retry(|| {
                Ok(self
                    .client
                    .request(Method::GET, &["language", "translate", "v2", "languages"])?
                    .query(&[("target", "en")]))
            })
            .await?;
        let response: Envelope<LanguagesResponse> = json(response).await?;
        Ok(response
            .data
            .languages
            .into_iter()
            .map(|language| SupportedLanguage {
                name: language.name.unwrap_or_else(|| language.language.clone()),
                language: language.language,
                supports_formality: None,
            })
            .collect())
    }

    async fn usage(&self) -> Result<TranslationUsage, HttpError> {
        Ok(TranslationUsage {
            character_count: self.characters_sent.load(Ordering::Relaxed),
            character_limit: None,
        })
    }
}
