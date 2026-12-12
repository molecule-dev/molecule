//! Typed records read from files with front matter.

use std::{error::Error, fmt};

use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::bond::Category;

pub const CONTENT: Category<dyn ContentProvider> = Category::new("content");
pub const CONTENT_VALIDATION: &str = "CONTENT_VALIDATION";

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ContentRecord {
    pub slug: String,
    pub path: String,
    pub front_matter: Map<String, Value>,
    pub body: String,
    pub draft: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub date: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct ContentReadOptions {
    pub include_drafts: bool,
    pub required_fields: Vec<String>,
}

#[derive(Clone, Copy, Debug)]
pub struct ContentSource<'a> {
    pub source: &'a str,
    pub path: &'a str,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
pub struct ContentValidationError {
    code: &'static str,
    pub path: String,
    pub reason: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub line: Option<usize>,
}

impl ContentValidationError {
    pub fn new(path: &str, reason: impl Into<String>, line: Option<usize>) -> Self {
        Self {
            code: CONTENT_VALIDATION,
            path: path.to_owned(),
            reason: reason.into(),
            line,
        }
    }

    pub fn code(&self) -> &'static str {
        self.code
    }
}

impl fmt::Display for ContentValidationError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(formatter, "{}", self.path)?;
        if let Some(line) = self.line {
            write!(formatter, ":{line}")?;
        }
        write!(formatter, ": {}", self.reason)
    }
}

impl Error for ContentValidationError {}

#[async_trait]
pub trait ContentProvider: Send + Sync {
    fn name(&self) -> &'static str;
    fn parse(
        &self,
        input: ContentSource<'_>,
        options: &ContentReadOptions,
    ) -> Result<ContentRecord, ContentValidationError>;
    async fn read_directory(
        &self,
        directory: &str,
        options: &ContentReadOptions,
    ) -> Result<Vec<ContentRecord>, ContentValidationError>;
}
