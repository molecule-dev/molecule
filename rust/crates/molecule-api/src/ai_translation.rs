//! Text translation, supported languages, and character usage contracts.

use std::sync::LazyLock;

use async_trait::async_trait;
use serde::{Deserialize, Serialize};

use crate::bond::Category;
use crate::http::HttpError;

pub const TRANSLATION: Category<dyn Translator> = Category::new("ai-translation");

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(untagged)]
pub enum Text {
    One(String),
    Many(Vec<String>),
}

impl Text {
    pub fn as_slice(&self) -> &[String] {
        match self {
            Self::One(text) => std::slice::from_ref(text),
            Self::Many(texts) => texts,
        }
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Formality {
    #[default]
    Default,
    More,
    Less,
    PreferMore,
    PreferLess,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ModelType {
    QualityOptimized,
    PreferQualityOptimized,
    #[default]
    LatencyOptimized,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum TagHandling {
    Xml,
    Html,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum LanguageType {
    Source,
    Target,
}

impl LanguageType {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Source => "source",
            Self::Target => "target",
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TranslateParams {
    pub text: Text,
    pub target_lang: String,
    pub source_lang: Option<String>,
    pub formality: Option<Formality>,
    pub preserve_formatting: Option<bool>,
    pub glossary_id: Option<String>,
    pub tag_handling: Option<TagHandling>,
    pub context: Option<String>,
    pub model_type: Option<ModelType>,
    /// Literal substrings that must survive translation exactly, including repetitions.
    #[serde(default)]
    pub protect: Vec<String>,
}

impl TranslateParams {
    pub fn new(text: Text, target_lang: impl Into<String>) -> Self {
        Self {
            text,
            target_lang: target_lang.into(),
            source_lang: None,
            formality: None,
            preserve_formatting: None,
            glossary_id: None,
            tag_handling: None,
            context: None,
            model_type: None,
            protect: Vec::new(),
        }
    }
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TranslatedText {
    pub text: String,
    pub detected_source_lang: String,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq, Eq, Serialize)]
pub struct TranslationResult {
    pub translations: Vec<TranslatedText>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SupportedLanguage {
    pub language: String,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub supports_formality: Option<bool>,
}

static MODEL_LANGUAGES: LazyLock<Vec<SupportedLanguage>> = LazyLock::new(|| {
    serde_json::from_str(include_str!("model_translation_languages.json"))
        .expect("catalog of supported translation languages")
});

/// The language picker catalog shared by the hosted and LLM bonds.
pub fn supported_model_languages() -> &'static [SupportedLanguage] {
    &MODEL_LANGUAGES
}

/// English name for a known model translation language code.
pub fn language_name(code: &str) -> &str {
    MODEL_LANGUAGES
        .iter()
        .find(|item| item.language.eq_ignore_ascii_case(code))
        .map_or(code, |item| item.name.as_str())
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TranslationUsage {
    pub character_count: u64,
    /// A finite quota, or an unlimited provider when no quota is reported.
    pub character_limit: Option<u64>,
}

#[async_trait]
pub trait Translator: Send + Sync {
    fn name(&self) -> &'static str;
    async fn translate(&self, params: &TranslateParams) -> Result<TranslationResult, HttpError>;
    async fn supported_languages(
        &self,
        language_type: Option<LanguageType>,
    ) -> Result<Vec<SupportedLanguage>, HttpError>;
    async fn usage(&self) -> Result<TranslationUsage, HttpError>;
}
