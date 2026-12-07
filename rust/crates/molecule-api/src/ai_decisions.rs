//! Named providers for typed decisions and probability distributions.

use std::{fmt, sync::Arc};

use async_trait::async_trait;
use indexmap::IndexMap;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use tokio_util::sync::CancellationToken;

use crate::{
    bond::{Category, Registry},
    http::HttpError,
};

pub const AI_DECISIONS: Category<dyn DecisionsProvider> = Category::new("ai-decisions");

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(untagged)]
pub enum State {
    Text(String),
    Object(Map<String, Value>),
    Array(Vec<Value>),
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
pub struct YesNoCriteria {
    pub yes: Option<String>,
    pub no: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum Question {
    Choice {
        instructions: String,
        criteria: IndexMap<String, String>,
    },
    Score {
        instructions: String,
        criteria: Vec<String>,
    },
    YesNo {
        instructions: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        criteria: Option<YesNoCriteria>,
    },
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Image {
    pub mime_type: String,
    pub data: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Input {
    pub state: State,
    pub questions: IndexMap<String, Question>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub images: Vec<Image>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub min_confidence: Option<f64>,
    #[serde(skip)]
    pub cancellation: Option<CancellationToken>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Confidence {
    pub confidence: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub low_confidence: Option<bool>,
}

impl Confidence {
    pub fn new(confidence: f64, threshold: Option<f64>) -> Self {
        Self {
            confidence,
            low_confidence: threshold.map(|threshold| confidence < threshold),
        }
    }
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum Answer {
    Choice {
        choice: String,
        probabilities: IndexMap<String, f64>,
        #[serde(flatten)]
        confidence: Confidence,
    },
    Score {
        score: f64,
        level: usize,
        probabilities: Vec<f64>,
        #[serde(flatten)]
        confidence: Confidence,
    },
    YesNo {
        probability: f64,
        answer: bool,
        #[serde(flatten)]
        confidence: Confidence,
    },
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Usage {
    pub input_tokens: u64,
    pub output_tokens: u64,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct Outcome {
    pub answers: IndexMap<String, Answer>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub usage: Option<Usage>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub enum DecisionError {
    MissingProvider,
    MissingApiKey,
    Configuration,
    InvalidQuestions,
    InvalidThreshold,
    InvalidModel,
    ImagesUnsupported,
    RequestTooLarge,
    InvalidAnswer,
    Cancelled,
    Http(HttpError),
    Service { status: u16, key: Option<String> },
}

impl fmt::Display for DecisionError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::MissingProvider => f.write_str("AI decisions provider is unavailable"),
            Self::MissingApiKey => f.write_str("AI decisions provider credential is missing"),
            Self::Configuration => f.write_str("AI decisions provider configuration is invalid"),
            Self::InvalidQuestions => {
                f.write_str("AI decision questions need unique IDs and valid criteria")
            }
            Self::InvalidThreshold => {
                f.write_str("AI decision confidence threshold must be between zero and one")
            }
            Self::InvalidModel => f.write_str("AI decision model is invalid"),
            Self::ImagesUnsupported => f.write_str("AI decisions provider does not accept images"),
            Self::RequestTooLarge => f.write_str("AI decision request exceeds its size limit"),
            Self::InvalidAnswer => {
                f.write_str("AI decisions provider returned a missing or invalid answer")
            }
            Self::Cancelled => f.write_str("AI decision request was cancelled"),
            Self::Http(error) => error.fmt(f),
            Self::Service { status, .. } => {
                write!(f, "Hosted decision service rejected the request ({status})")
            }
        }
    }
}

impl std::error::Error for DecisionError {}

impl From<HttpError> for DecisionError {
    fn from(error: HttpError) -> Self {
        Self::Http(error)
    }
}

#[async_trait]
pub trait DecisionsProvider: Send + Sync {
    fn name(&self) -> &str;
    async fn decide(&self, input: Input) -> Result<Outcome, DecisionError>;
}

pub fn bond_named(registry: &Registry, name: &str, provider: Arc<dyn DecisionsProvider>) {
    registry.bond_named(AI_DECISIONS, name, provider.clone());
    registry.get_or_bond(AI_DECISIONS, provider);
}

pub fn get(registry: &Registry) -> Option<Arc<dyn DecisionsProvider>> {
    registry.get(AI_DECISIONS).or_else(|| {
        let mut named = registry.named_in_order(AI_DECISIONS).into_iter();
        let head = named.next().map(|(_, provider)| provider);
        if named.next().is_some() { None } else { head }
    })
}

pub fn require(registry: &Registry) -> Result<Arc<dyn DecisionsProvider>, DecisionError> {
    get(registry).ok_or(DecisionError::MissingProvider)
}
