//! Attribution of document paragraphs to recorded human and assistant turns.

use std::{fmt, sync::Arc};

use serde::{Deserialize, Serialize};

use crate::{
    agent_transcript::Session,
    bond::{Category, MissingBond, Registry},
};

pub const TEXT_PROVENANCE: Category<dyn TextProvenance> = Category::new("text-provenance");

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Origin {
    Human,
    Ai,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize)]
pub struct Source {
    pub session: usize,
    pub turn: usize,
}

#[derive(Clone, Copy, Default)]
pub struct Options {
    pub min_ai_share: Option<f64>,
}

pub struct Input<'a> {
    pub paragraphs: &'a [String],
    pub sessions: &'a [Session],
    pub options: Options,
}

#[derive(Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ParagraphAttribution {
    pub index: usize,
    pub origin: Origin,
    pub words: usize,
    pub ai_words: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub prompt: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source: Option<Source>,
}

#[derive(Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Attribution {
    pub paragraphs: Vec<ParagraphAttribution>,
    pub words: usize,
    pub ai_words: usize,
    pub ai_share: f64,
    pub prompts: Vec<String>,
}

impl fmt::Debug for Attribution {
    fn fmt(&self, out: &mut fmt::Formatter<'_>) -> fmt::Result {
        out.debug_struct("Attribution")
            .field("paragraph_count", &self.paragraphs.len())
            .field("words", &self.words)
            .field("ai_words", &self.ai_words)
            .finish_non_exhaustive()
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AttributionError {
    TooLarge,
    InvalidMinimumShare,
}

impl fmt::Display for AttributionError {
    fn fmt(&self, out: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::TooLarge => out.write_str("Attribution input exceeds the size limit"),
            Self::InvalidMinimumShare => {
                out.write_str("Minimum AI share must be between zero and one")
            }
        }
    }
}

impl std::error::Error for AttributionError {}

pub trait TextProvenance: Send + Sync {
    fn attribute(&self, input: Input<'_>) -> Result<Attribution, AttributionError>;
}

pub fn provider(registry: &Registry) -> Result<Arc<dyn TextProvenance>, MissingBond> {
    registry.require(TEXT_PROVENANCE)
}
