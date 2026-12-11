//! DeepL REST v2 translation, language discovery, and billing-period usage.

mod protect;

use std::time::Duration;

use async_trait::async_trait;
use http::{Method, header::AUTHORIZATION};
use molecule_api::ai_translation::{
    Formality, LanguageType, ModelType, SupportedLanguage, TagHandling, TranslateParams,
    TranslatedText, TranslationResult, TranslationUsage, Translator,
};
use molecule_api::http::HttpError;
use molecule_api::secrets::{Definition, Definitions};
use molecule_api_http::ai_transport::{retry_after, secure_endpoint};
use molecule_api_http::{ServiceClient, accepted, json, send};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use url::Url;

use protect::{Masked, Protector};

const MAX_BATCH: usize = 50;
const MAX_RETRIES: u64 = 3;

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Config {
    pub base_url: Option<String>,
    pub default_formality: Formality,
    pub default_model_type: ModelType,
    pub timeout: Duration,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            base_url: None,
            default_formality: Formality::Default,
            default_model_type: ModelType::LatencyOptimized,
            timeout: Duration::from_secs(30),
        }
    }
}

pub struct DeepL {
    client: ServiceClient,
    formality: Formality,
    model_type: ModelType,
}

impl DeepL {
    pub fn register_secrets(definitions: &Definitions) {
        definitions.register(Definition {
            help_url: Some("https://www.deepl.com/en/your-account/keys".to_owned()),
            example: Some("279a2e9d-...:fx".to_owned()),
            ..Definition::required(
                "DEEPL_API_KEY",
                "DeepL API key — Copy the authentication key from your DeepL account (free keys end with \":fx\").",
            )
        });
    }

    /// Choose the API tier by key type unless the deployment provides a trusted override.
    pub fn new(key: &str, config: Config) -> Result<Self, HttpError> {
        let base = config
            .base_url
            .as_deref()
            .filter(|url| !url.is_empty())
            .unwrap_or_else(|| {
                if key.ends_with(":fx") {
                    "https://api-free.deepl.com"
                } else {
                    "https://api.deepl.com"
                }
            });
        let url = Url::parse(base).map_err(|_| HttpError::InvalidConfiguration)?;
        if key.is_empty() || !secure_endpoint(&url) {
            return Err(HttpError::InvalidConfiguration);
        }
        let client = ServiceClient::new(
            url.as_str(),
            Some((AUTHORIZATION, format!("DeepL-Auth-Key {key}"))),
            config.timeout,
        )?;
        Ok(Self {
            client,
            formality: config.default_formality,
            model_type: config.default_model_type,
        })
    }

    pub fn from_environment() -> Result<Self, HttpError> {
        Self::from_environment_with_config(Config::default())
    }

    pub fn from_environment_with_config(mut config: Config) -> Result<Self, HttpError> {
        let key = std::env::var("DEEPL_API_KEY").map_err(|_| HttpError::InvalidConfiguration)?;
        if config.base_url.as_deref().is_none_or(str::is_empty) {
            config.base_url = std::env::var("DEEPL_BASE_URL")
                .ok()
                .filter(|url| !url.is_empty());
        }
        Self::new(&key, config)
    }

    async fn request<T: DeserializeOwned>(
        &self,
        method: Method,
        action: &str,
        query: &[(&str, &str)],
        payload: Option<&WireRequest<'_>>,
    ) -> Result<T, HttpError> {
        for attempt in 0..=MAX_RETRIES {
            let mut request = self
                .client
                .request(method.clone(), &["v2", action])?
                .query(query);
            if let Some(payload) = payload {
                request = request.json(payload);
            }
            let response = send(request).await?;
            if attempt < MAX_RETRIES
                && matches!(
                    response.status().as_u16(),
                    429 | 500 | 502 | 503 | 504 | 529
                )
            {
                tokio::time::sleep(retry_after(
                    response.headers().get(http::header::RETRY_AFTER),
                    attempt,
                ))
                .await;
                continue;
            }
            return json(accepted(response)?).await;
        }
        Err(HttpError::Unavailable)
    }
}

#[derive(Serialize)]
struct WireRequest<'a> {
    text: Vec<&'a str>,
    target_lang: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    source_lang: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    formality: Option<Formality>,
    #[serde(skip_serializing_if = "Option::is_none")]
    preserve_formatting: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    glossary_id: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    tag_handling: Option<TagHandling>,
    #[serde(skip_serializing_if = "Option::is_none")]
    ignore_tags: Option<[&'a str; 1]>,
    #[serde(skip_serializing_if = "Option::is_none")]
    context: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    model_type: Option<ModelType>,
}

#[derive(Deserialize)]
struct WireTranslations {
    translations: Vec<WireText>,
}

#[derive(Deserialize)]
struct WireText {
    text: String,
    detected_source_language: String,
}

#[derive(Deserialize)]
struct WireLanguage {
    language: String,
    name: String,
    supports_formality: Option<bool>,
}

#[derive(Deserialize)]
struct WireUsage {
    character_count: u64,
    character_limit: u64,
}

#[async_trait]
impl Translator for DeepL {
    fn name(&self) -> &'static str {
        "deepl"
    }

    async fn translate(&self, params: &TranslateParams) -> Result<TranslationResult, HttpError> {
        let inputs = params.text.as_slice();
        if inputs.is_empty() {
            return Ok(TranslationResult::default());
        }
        if params.target_lang.is_empty() {
            return Err(HttpError::InvalidRequest);
        }
        let protector = (!params.protect.is_empty())
            .then(|| Protector::new(&params.protect, inputs, params.tag_handling.is_some()))
            .transpose()?;
        let mut translations = Vec::with_capacity(inputs.len());
        for texts in inputs.chunks(MAX_BATCH) {
            let masked: Vec<Masked> = protector
                .as_ref()
                .map(|mask| texts.iter().map(|input| mask.mask(input)).collect())
                .unwrap_or_default();
            let formality = params.formality.unwrap_or(self.formality);
            let model_type = params.model_type.unwrap_or(self.model_type);
            let body = WireRequest {
                text: if protector.is_some() {
                    masked.iter().map(|item| item.wire.as_str()).collect()
                } else {
                    texts.iter().map(String::as_str).collect()
                },
                target_lang: &params.target_lang,
                source_lang: nonempty(params.source_lang.as_deref()),
                formality: (formality != Formality::Default).then_some(formality),
                preserve_formatting: params.preserve_formatting,
                glossary_id: nonempty(params.glossary_id.as_deref()),
                tag_handling: params
                    .tag_handling
                    .or_else(|| protector.as_ref().map(|_| TagHandling::Xml)),
                ignore_tags: protector.as_ref().map(|mask| [mask.marker()]),
                context: nonempty(params.context.as_deref()),
                model_type: (model_type != ModelType::LatencyOptimized).then_some(model_type),
            };
            let reply: WireTranslations = self
                .request(Method::POST, "translate", &[], Some(&body))
                .await?;
            if reply.translations.len() != texts.len() {
                return Err(HttpError::InvalidResponse);
            }
            for (index, item) in reply.translations.into_iter().enumerate() {
                let text = match &protector {
                    Some(protector) => protector.restore(&item.text, &masked[index])?,
                    None => item.text,
                };
                translations.push(TranslatedText {
                    text,
                    detected_source_lang: item.detected_source_language,
                });
            }
        }
        Ok(TranslationResult { translations })
    }

    async fn supported_languages(
        &self,
        language_type: Option<LanguageType>,
    ) -> Result<Vec<SupportedLanguage>, HttpError> {
        let query = language_type.map(|kind| [("type", kind.as_str())]);
        let languages: Vec<WireLanguage> = self
            .request(
                Method::GET,
                "languages",
                query.as_ref().map_or(&[], |query| query.as_slice()),
                None,
            )
            .await?;
        Ok(languages
            .into_iter()
            .map(|item| SupportedLanguage {
                language: item.language,
                name: item.name,
                supports_formality: item.supports_formality,
            })
            .collect())
    }

    async fn usage(&self) -> Result<TranslationUsage, HttpError> {
        let usage: WireUsage = self.request(Method::GET, "usage", &[], None).await?;
        Ok(TranslationUsage {
            character_count: usage.character_count,
            character_limit: Some(usage.character_limit),
        })
    }
}

fn nonempty(value: Option<&str>) -> Option<&str> {
    value.filter(|value| !value.is_empty())
}
