use std::sync::atomic::{AtomicU64, Ordering};

use async_trait::async_trait;
use molecule_api::{
    ai_translation::{
        LanguageType, SupportedLanguage, Text, TranslateParams, TranslationResult,
        TranslationUsage, Translator, supported_model_languages,
    },
    http::HttpError,
};
use serde::Serialize;

use crate::{Gateway, GatewayConfig, ServiceError};

pub struct Translation {
    gateway: Gateway,
    characters: AtomicU64,
}

impl Translation {
    pub fn new(key: Option<&str>, config: GatewayConfig) -> Result<Self, HttpError> {
        Ok(Self {
            gateway: Gateway::new(key, config)?,
            characters: AtomicU64::new(0),
        })
    }

    pub fn from_env() -> Result<Self, HttpError> {
        Self::new(
            std::env::var("MOLECULE_API_KEY").ok().as_deref(),
            GatewayConfig::environment(),
        )
    }

    pub async fn translate_text(
        &self,
        params: &TranslateParams,
    ) -> Result<TranslationResult, ServiceError> {
        let texts = params.text.as_slice();
        if texts.is_empty() || params.target_lang.trim().is_empty() {
            return Err(ServiceError::refused(
                400,
                Some("hostedServices.error.invalidInput"),
            ));
        }
        let character_count = texts.iter().fold(0_u64, |count, text| {
            count.saturating_add(text.encode_utf16().count() as u64)
        });
        let input = Input {
            text: &params.text,
            target_lang: &params.target_lang,
            source_lang: params
                .source_lang
                .as_deref()
                .filter(|text| !text.is_empty()),
            protect: &params.protect,
            context: params.context.as_deref().filter(|text| !text.is_empty()),
        };
        let translated: TranslationResult = self
            .gateway
            .post(
                "translation",
                "translate",
                &input,
                "aiTranslationMolecule.error.missingKey",
            )
            .await?;
        if translated.translations.len() != texts.len() {
            return Err(HttpError::InvalidResponse.into());
        }
        self.characters
            .fetch_add(character_count, Ordering::Relaxed);
        Ok(translated)
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Input<'a> {
    text: &'a Text,
    target_lang: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    source_lang: Option<&'a str>,
    #[serde(skip_serializing_if = "<[String]>::is_empty")]
    protect: &'a [String],
    #[serde(skip_serializing_if = "Option::is_none")]
    context: Option<&'a str>,
}

#[async_trait]
impl Translator for Translation {
    fn name(&self) -> &'static str {
        "molecule"
    }

    async fn translate(&self, params: &TranslateParams) -> Result<TranslationResult, HttpError> {
        self.translate_text(params)
            .await
            .map_err(|error| error.kind)
    }

    async fn supported_languages(
        &self,
        _language_type: Option<LanguageType>,
    ) -> Result<Vec<SupportedLanguage>, HttpError> {
        Ok(supported_model_languages().to_vec())
    }

    async fn usage(&self) -> Result<TranslationUsage, HttpError> {
        Ok(TranslationUsage {
            character_count: self.characters.load(Ordering::Relaxed),
            character_limit: None,
        })
    }
}
