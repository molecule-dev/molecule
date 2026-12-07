//! Normalized transcripts with prose and file edits kept in distinct fields.

use std::{fmt, sync::Arc};

use serde::{Deserialize, Serialize};

use crate::bond::{Category, MissingBond, Registry};

pub const AGENT_TRANSCRIPT: Category<dyn TranscriptReader> = Category::new("agent-transcript");

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Role {
    User,
    Assistant,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum WriteKind {
    Create,
    Edit,
}

#[derive(Clone, Deserialize, PartialEq, Eq, Serialize)]
pub struct FileWrite {
    pub path: String,
    pub kind: WriteKind,
    pub text: String,
    pub complete: bool,
}

#[derive(Clone, Deserialize, PartialEq, Eq, Serialize)]
pub struct Turn {
    pub role: Role,
    pub text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub timestamp: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    pub files: Vec<FileWrite>,
}

impl Turn {
    pub fn new(role: Role, timestamp: Option<String>) -> Self {
        Self {
            role,
            timestamp,
            model: None,
            text: String::new(),
            files: Vec::new(),
        }
    }
}

#[derive(Clone, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Session {
    pub format: String,
    pub harness: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub harness_version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub started_at: Option<String>,
    pub turns: Vec<Turn>,
}

impl fmt::Debug for Session {
    fn fmt(&self, out: &mut fmt::Formatter<'_>) -> fmt::Result {
        out.debug_struct("Session")
            .field("format", &self.format)
            .field("turn_count", &self.turns.len())
            .finish_non_exhaustive()
    }
}

#[derive(Clone, Copy)]
pub struct Input<'a> {
    pub text: &'a str,
    pub file_name: Option<&'a str>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TranscriptError {
    UnsupportedFormat,
    TooLarge,
}

impl fmt::Display for TranscriptError {
    fn fmt(&self, out: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::UnsupportedFormat => out.write_str("Transcript format was not recognized"),
            Self::TooLarge => out.write_str("Transcript exceeds the size limit"),
        }
    }
}

impl std::error::Error for TranscriptError {}

pub trait TranscriptReader: Send + Sync {
    fn format(&self) -> &'static str;
    fn label(&self) -> &str;
    fn detect(&self, input: Input<'_>) -> bool;
    fn read(&self, input: Input<'_>) -> Result<Session, TranscriptError>;
}

pub fn provider(registry: &Registry) -> Result<Arc<dyn TranscriptReader>, MissingBond> {
    registry.require(AGENT_TRANSCRIPT)
}
