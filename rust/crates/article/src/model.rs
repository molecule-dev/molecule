use std::{collections::HashSet, fmt};

use chrono::{DateTime, Utc};
use molecule_api::middleware::validation::trim_coercion_whitespace;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use uuid::Uuid;

#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Status {
    Draft,
    #[default]
    Published,
}

impl Status {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::Draft => "draft",
            Self::Published => "published",
        }
    }
}

#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum StatusFilter {
    Draft,
    #[default]
    Published,
    All,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum PreserveSlug {
    #[default]
    Never,
    Always,
    Published,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Article {
    pub id: Uuid,
    pub slug: String,
    pub title: String,
    pub description: String,
    pub body: String,
    pub tag_list: Vec<String>,
    pub author_id: Uuid,
    pub status: Status,
    pub published_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub metadata: Option<Map<String, Value>>,
    pub created_at: String,
    pub updated_at: String,
    pub favorites_count: u64,
    pub favorited: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub author: Option<PublicAuthor>,
}

#[derive(Clone, Debug, Serialize)]
pub struct PublicAuthor {
    pub id: Uuid,
    pub username: Option<String>,
    pub name: Option<String>,
    pub bio: Option<String>,
    pub avatar: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct ArticlePage {
    pub data: Vec<Article>,
    pub total: u64,
    pub limit: u32,
    pub offset: u32,
}

#[derive(Debug, Serialize)]
pub struct TagCount {
    pub tag: String,
    pub count: u64,
}

#[derive(Debug)]
pub enum AuthorChange<T> {
    Changed(T),
    NotFound,
    Forbidden,
}

#[derive(Clone, Debug)]
pub struct ListArticles {
    pub tag: Option<String>,
    pub author_id: Option<String>,
    pub favorited_by: Option<String>,
    pub q: Option<String>,
    pub status: StatusFilter,
    pub viewer: Option<Uuid>,
    pub limit: u32,
    pub offset: u32,
}

impl Default for ListArticles {
    fn default() -> Self {
        Self {
            tag: None,
            author_id: None,
            favorited_by: None,
            q: None,
            status: StatusFilter::default(),
            viewer: None,
            limit: 20,
            offset: 0,
        }
    }
}

#[derive(Debug, Default)]
pub(crate) struct Fields {
    pub title: Option<String>,
    pub description: Option<String>,
    pub body: Option<String>,
    pub tags: Option<Vec<String>>,
    pub status: Option<Status>,
    pub preserve_slug: PreserveSlug,
    pub metadata: Option<Map<String, Value>>,
}

#[derive(Debug)]
pub struct ArticleInputError(pub(crate) String);

impl fmt::Display for ArticleInputError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        self.0.fmt(formatter)
    }
}

impl std::error::Error for ArticleInputError {}

pub struct NewArticle(pub(crate) Fields);

impl NewArticle {
    pub fn from_request(input: &Value) -> Result<Self, ArticleInputError> {
        Fields::parse(input, true).map(Self)
    }

    /// Construct a validated programmatic article payload (service-layer path without the 20-tag HTTP cap).
    pub fn new(
        title: impl Into<String>,
        body: impl Into<String>,
    ) -> Result<Self, ArticleInputError> {
        let title = trim_coercion_whitespace(&title.into()).to_owned();
        let body = trim_coercion_whitespace(&body.into()).to_owned();
        if title.is_empty() {
            return Err(ArticleInputError(
                "title: Too small: expected string to have >=1 characters".into(),
            ));
        }
        if body.is_empty() {
            return Err(ArticleInputError(
                "body: Too small: expected string to have >=1 characters".into(),
            ));
        }
        Ok(Self(Fields {
            title: Some(title),
            body: Some(body),
            ..Fields::default()
        }))
    }

    pub fn with_description(mut self, description: impl Into<String>) -> Self {
        self.0.description = Some(description.into());
        self
    }

    pub fn with_tags<I, S>(mut self, tags: I) -> Self
    where
        I: IntoIterator<Item = S>,
        S: AsRef<str>,
    {
        self.0.tags = Some(normalize_tags(tags));
        self
    }

    pub fn with_status(mut self, status: Status) -> Self {
        self.0.status = Some(status);
        self
    }

    pub fn with_metadata(mut self, metadata: Map<String, Value>) -> Self {
        self.0.metadata = Some(metadata);
        self
    }
}

#[derive(Default)]
pub struct UpdateArticle(pub(crate) Fields);

impl UpdateArticle {
    pub fn from_request(input: &Value) -> Result<Self, ArticleInputError> {
        Fields::parse(input, false).map(Self)
    }

    pub fn with_title(mut self, title: impl Into<String>) -> Self {
        self.0.title = Some(trim_coercion_whitespace(&title.into()).to_owned());
        self
    }

    pub fn with_description(mut self, description: impl Into<String>) -> Self {
        self.0.description = Some(description.into());
        self
    }

    pub fn with_body(mut self, body: impl Into<String>) -> Self {
        self.0.body = Some(trim_coercion_whitespace(&body.into()).to_owned());
        self
    }

    pub fn with_tags<I, S>(mut self, tags: I) -> Self
    where
        I: IntoIterator<Item = S>,
        S: AsRef<str>,
    {
        self.0.tags = Some(normalize_tags(tags));
        self
    }

    pub fn with_status(mut self, status: Status) -> Self {
        self.0.status = Some(status);
        self
    }

    pub fn with_preserve_slug(mut self, preserve_slug: PreserveSlug) -> Self {
        self.0.preserve_slug = preserve_slug;
        self
    }

    pub fn with_metadata(mut self, metadata: Map<String, Value>) -> Self {
        self.0.metadata = Some(metadata);
        self
    }
}

fn normalize_tags<I, S>(values: I) -> Vec<String>
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    let mut seen = HashSet::new();
    values
        .into_iter()
        .map(|value| trim_coercion_whitespace(value.as_ref()).to_owned())
        .filter(|value| !value.is_empty() && seen.insert(value.clone()))
        .collect()
}

impl Fields {
    fn parse(input: &Value, creating: bool) -> Result<Self, ArticleInputError> {
        let Some(object) = input.as_object() else {
            return Err(ArticleInputError(format!(
                ": Invalid input: expected object, received {}",
                value_type(input)
            )));
        };
        let mut issues = Vec::new();
        let title = field(object, "title", 300, true, creating, &mut issues);
        let description = field(object, "description", 1_000, false, false, &mut issues);
        let body = field(object, "body", 200_000, true, creating, &mut issues);
        let tags = object
            .get("tagList")
            .and_then(|value| tags(value, &mut issues));
        let status = object.get("status").and_then(|value| match value.as_str() {
            Some("draft") => Some(Status::Draft),
            Some("published") => Some(Status::Published),
            _ => {
                issues
                    .push("status: Invalid option: expected one of \"draft\"|\"published\"".into());
                None
            }
        });
        let preserve_slug = if creating {
            PreserveSlug::Never
        } else {
            match object.get("preserveSlug") {
                None | Some(Value::Bool(false)) => PreserveSlug::Never,
                Some(Value::Bool(true)) => PreserveSlug::Always,
                Some(Value::String(value)) if value == "published" => PreserveSlug::Published,
                Some(_) => {
                    issues.push("preserveSlug: Invalid input".into());
                    PreserveSlug::Never
                }
            }
        };
        let metadata = object.get("metadata").and_then(|value| {
            let Some(metadata) = value.as_object() else {
                issues.push(format!(
                    "metadata: Invalid input: expected record, received {}",
                    value_type(value)
                ));
                return None;
            };
            if value.to_string().encode_utf16().count() > 16_384 {
                issues.push("metadata: metadata must be at most 16 KB serialized".into());
            }
            Some(metadata.clone())
        });
        if !issues.is_empty() {
            return Err(ArticleInputError(issues.join(", ")));
        }
        Ok(Self {
            title,
            description,
            body,
            tags,
            status,
            preserve_slug,
            metadata,
        })
    }
}

fn field(
    object: &Map<String, Value>,
    name: &str,
    maximum: usize,
    trim: bool,
    required: bool,
    issues: &mut Vec<String>,
) -> Option<String> {
    let value = object.get(name);
    if value.is_none() && !required {
        return None;
    }
    checked_string(value, name, maximum, trim, issues)
}

fn checked_string(
    value: Option<&Value>,
    name: &str,
    maximum: usize,
    trim: bool,
    issues: &mut Vec<String>,
) -> Option<String> {
    let Some(raw) = value.and_then(Value::as_str) else {
        issues.push(format!(
            "{name}: Invalid input: expected string, received {}",
            value.map_or("undefined", value_type)
        ));
        return None;
    };
    let value = if trim {
        trim_coercion_whitespace(raw)
    } else {
        raw
    };
    if trim && value.is_empty() {
        issues.push(format!(
            "{name}: Too small: expected string to have >=1 characters"
        ));
    } else if value.encode_utf16().count() > maximum {
        issues.push(format!(
            "{name}: Too big: expected string to have <={maximum} characters"
        ));
    }
    Some(value.to_owned())
}

fn tags(value: &Value, issues: &mut Vec<String>) -> Option<Vec<String>> {
    let Some(values) = value.as_array() else {
        issues.push(format!(
            "tagList: Invalid input: expected array, received {}",
            value_type(value)
        ));
        return None;
    };
    let mut seen = HashSet::new();
    let result = values
        .iter()
        .enumerate()
        .filter_map(|(index, value)| {
            checked_string(Some(value), &format!("tagList.{index}"), 50, true, issues)
        })
        .filter(|value| seen.insert(value.clone()))
        .collect();
    if values.len() > 20 {
        issues.push("tagList: Too big: expected array to have <=20 items".into());
    }
    Some(result)
}

fn value_type(value: &Value) -> &'static str {
    match value {
        Value::Object(_) => "object",
        Value::Array(_) => "array",
        Value::Bool(_) => "boolean",
        Value::Null => "null",
        Value::Number(_) => "number",
        Value::String(_) => "string",
    }
}

pub(crate) fn iso(time: DateTime<Utc>) -> String {
    time.to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}
