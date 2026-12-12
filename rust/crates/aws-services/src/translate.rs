use std::sync::{
    Arc, LazyLock,
    atomic::{AtomicU64, Ordering},
};

use async_trait::async_trait;
use molecule_api::{
    ai_translation::{
        Formality, LanguageType, SupportedLanguage, TranslateParams, TranslatedText,
        TranslationResult, TranslationUsage, Translator,
    },
    analytics::{BondFailure, BondFailures},
    http::HttpError,
};
use regex_lite::{Captures, Regex};
use serde::{Deserialize, Serialize};

use crate::{AwsCredentials, AwsJson, Config, SigningCredentials};

const MAX_BYTES_PER_TEXT: usize = 10_000;
const TRANSLATE: &str = "AWSShineFrontendService_20170701.TranslateText";
const LANGUAGES: &str = "AWSShineFrontendService_20170701.ListLanguages";
static PLACEHOLDER: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\{\{\s*([0-9]+)\s*\}\}").unwrap());

pub struct AmazonTranslate {
    client: AwsJson,
    characters_sent: AtomicU64,
    failures: Option<Arc<BondFailures>>,
}

impl AmazonTranslate {
    pub fn new(credentials: AwsCredentials, config: Config) -> Result<Self, HttpError> {
        Ok(Self {
            client: AwsJson::new("translate", credentials, config)?,
            characters_sent: AtomicU64::default(),
            failures: None,
        })
    }

    pub fn from_env() -> Result<Self, HttpError> {
        Self::with_default_credentials(Config::from_env(
            "AWS_TRANSLATE_REGION",
            "AWS_TRANSLATE_ENDPOINT",
        ))
    }

    /// Resolve the AWS credential chain on first use while preserving explicit endpoint settings.
    pub fn with_default_credentials(config: Config) -> Result<Self, HttpError> {
        Ok(Self {
            client: AwsJson::with_credentials(
                "translate",
                SigningCredentials::DefaultChain(Box::default()),
                config,
            )?,
            characters_sent: AtomicU64::default(),
            failures: None,
        })
    }

    pub fn with_failure_tracking(mut self, failures: Arc<BondFailures>) -> Self {
        self.failures = Some(failures);
        self
    }

    fn report_failure(&self, error: &HttpError) {
        let Some(failures) = &self.failures else {
            return;
        };
        if let HttpError::Rejected(status) = error {
            failures.track_http(
                "ai-translation-amazon",
                "translate",
                "AwsTranslateHttp",
                *status,
            );
        } else {
            failures.track(BondFailure {
                bond: "ai-translation-amazon",
                operation: "translate",
                error_name: "AwsTranslateRequestFailed",
                message: None,
                detail: None,
            });
        }
    }

    async fn translate_one(
        &self,
        text: &str,
        params: &TranslateParams,
        protection: &Protection,
    ) -> Result<TranslatedText, HttpError> {
        if text.is_empty() || text.len() > MAX_BYTES_PER_TEXT {
            return Err(HttpError::InvalidRequest);
        }
        let masked = protection.mask(text)?;
        if masked.text.len() > MAX_BYTES_PER_TEXT {
            return Err(HttpError::InvalidRequest);
        }
        let settings = match params.formality {
            Some(Formality::More | Formality::PreferMore) => Some(Settings {
                formality: "FORMAL",
            }),
            Some(Formality::Less | Formality::PreferLess) => Some(Settings {
                formality: "INFORMAL",
            }),
            _ => None,
        };
        let request = TranslateRequest {
            text: &masked.text,
            source_language_code: params.source_lang.as_deref().unwrap_or("auto"),
            target_language_code: &params.target_lang,
            settings,
            terminology_names: params
                .glossary_id
                .as_deref()
                .filter(|name| !name.is_empty())
                .map(|name| [name]),
        };
        let response: TranslateResponse = self
            .client
            .call(TRANSLATE, &request)
            .await
            .inspect_err(|error| self.report_failure(error))?;
        let amount = text.encode_utf16().count() as u64;
        self.characters_sent.fetch_add(amount, Ordering::Relaxed);
        Ok(TranslatedText {
            text: masked.restore(response.translated_text.as_deref().unwrap_or_default()),
            detected_source_lang: response
                .source_language_code
                .or_else(|| params.source_lang.clone())
                .unwrap_or_default(),
        })
    }
}

#[derive(Serialize)]
#[serde(rename_all = "PascalCase")]
struct Settings {
    formality: &'static str,
}

#[derive(Serialize)]
#[serde(rename_all = "PascalCase")]
struct TranslateRequest<'a> {
    text: &'a str,
    source_language_code: &'a str,
    target_language_code: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    settings: Option<Settings>,
    #[serde(skip_serializing_if = "Option::is_none")]
    terminology_names: Option<[&'a str; 1]>,
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct TranslateResponse {
    translated_text: Option<String>,
    source_language_code: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "PascalCase")]
struct LanguagesRequest {
    display_language_code: &'static str,
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct LanguagesResponse {
    languages: Option<Vec<Language>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct Language {
    language_code: Option<String>,
    language_name: Option<String>,
}

#[async_trait]
impl Translator for AmazonTranslate {
    fn name(&self) -> &'static str {
        "amazon"
    }

    async fn translate(&self, params: &TranslateParams) -> Result<TranslationResult, HttpError> {
        let protection = Protection::new(&params.protect)?;
        let mut translations = Vec::new();
        for input in params.text.as_slice() {
            translations.push(self.translate_one(input, params, &protection).await?);
        }
        Ok(TranslationResult { translations })
    }

    async fn supported_languages(
        &self,
        _language_type: Option<LanguageType>,
    ) -> Result<Vec<SupportedLanguage>, HttpError> {
        let response: LanguagesResponse = self
            .client
            .call(
                LANGUAGES,
                &LanguagesRequest {
                    display_language_code: "en",
                },
            )
            .await?;
        Ok(response
            .languages
            .unwrap_or_default()
            .into_iter()
            .map(|language| {
                let code = language.language_code.unwrap_or_default();
                SupportedLanguage {
                    name: language.language_name.unwrap_or_else(|| code.clone()),
                    language: code,
                    supports_formality: None,
                }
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

struct Protection(Option<Regex>);

impl Protection {
    fn new(literal: &[String]) -> Result<Self, HttpError> {
        let mut tokens: Vec<_> = literal.iter().filter(|value| !value.is_empty()).collect();
        if tokens.is_empty() {
            return Ok(Self(None));
        }
        tokens.sort_by_key(|value| std::cmp::Reverse(value.encode_utf16().count()));
        let pattern = tokens
            .into_iter()
            .map(|value| regex_lite::escape(value))
            .collect::<Vec<_>>()
            .join("|");
        Ok(Self(Some(
            Regex::new(&pattern).map_err(|_| HttpError::InvalidRequest)?,
        )))
    }

    fn mask<'a>(&self, text: &'a str) -> Result<Masked<'a>, HttpError> {
        let Some(tokens) = &self.0 else {
            return Ok(Masked {
                text: text.to_owned(),
                originals: Vec::new(),
                offset: 0,
            });
        };
        let maximum = PLACEHOLDER
            .captures_iter(text)
            .map(|marker| marker[1].parse::<usize>())
            .collect::<Result<Vec<_>, _>>()
            .map_err(|_| HttpError::InvalidRequest)?
            .into_iter()
            .max();
        let offset = maximum
            .map_or(Some(0), |value| value.checked_add(1))
            .ok_or(HttpError::InvalidRequest)?;
        let mut position = 0;
        let mut result = Masked {
            text: String::new(),
            originals: Vec::new(),
            offset,
        };
        for occurrence in tokens.find_iter(text) {
            let index = offset
                .checked_add(result.originals.len())
                .ok_or(HttpError::InvalidRequest)?;
            result.text.push_str(&text[position..occurrence.start()]);
            result.text.push_str(&format!("{{{{{index}}}}}"));
            result.originals.push(occurrence.as_str());
            position = occurrence.end();
        }
        result.text.push_str(&text[position..]);
        Ok(result)
    }
}

struct Masked<'a> {
    text: String,
    originals: Vec<&'a str>,
    offset: usize,
}

impl Masked<'_> {
    fn restore(&self, restored: &str) -> String {
        if self.originals.is_empty() {
            return restored.to_owned();
        }
        PLACEHOLDER
            .replace_all(restored, |marker: &Captures<'_>| {
                marker[1]
                    .parse::<usize>()
                    .ok()
                    .and_then(|value| value.checked_sub(self.offset))
                    .and_then(|index| self.originals.get(index).copied())
                    .unwrap_or(&marker[0])
                    .to_owned()
            })
            .into_owned()
    }
}
