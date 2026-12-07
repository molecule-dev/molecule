//! Provider-neutral speech synthesis and streamed audio.

use std::collections::BTreeMap;
use std::pin::Pin;

use async_trait::async_trait;
use futures_util::Stream;
use serde::{Deserialize, Serialize};

use crate::bond::Category;
use crate::http::HttpError;

pub const SPEECH: Category<dyn SpeechProvider> = Category::new("ai-speech");

/// A provider's voice and model identifiers and adjustable speech parameters.
#[derive(Clone, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SpeechParams {
    pub text: String,
    pub voice_id: String,
    pub model: Option<String>,
    pub output_format: Option<String>,
    pub stability: Option<f64>,
    pub similarity_boost: Option<f64>,
    pub style: Option<f64>,
    pub use_speaker_boost: Option<bool>,
    pub speed: Option<f64>,
    pub language_code: Option<String>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SpeechResult {
    pub audio: Vec<u8>,
    pub content_type: String,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Voice {
    pub voice_id: String,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub category: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub labels: Option<BTreeMap<String, String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub languages: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub preview_url: Option<String>,
}

pub type AudioStream = Pin<Box<dyn Stream<Item = Result<Vec<u8>, HttpError>> + Send>>;

/// A text-to-speech bond with typed options and provider-specific voices.
#[async_trait]
pub trait SpeechProvider: Send + Sync {
    fn name(&self) -> &str;
    async fn synthesize(&self, params: &SpeechParams) -> Result<SpeechResult, HttpError>;
    async fn stream(&self, params: &SpeechParams) -> Result<AudioStream, HttpError>;
    async fn list_voices(&self) -> Result<Vec<Voice>, HttpError>;
}
