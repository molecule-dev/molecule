//! Owner-scoped journal, mood links, streaks and portable exports.

mod routes;
mod store;

use chrono::{DateTime, SecondsFormat, Utc};
use serde::{Deserialize, Deserializer, Serialize};
use uuid::Uuid;

pub use routes::JournalEntries;
pub use store::{JournalError, JournalStore};

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Mood {
    Radiant,
    Good,
    #[default]
    Neutral,
    Low,
    Struggling,
}

impl Mood {
    pub fn from_score(score: Option<f64>) -> Self {
        match (score.unwrap_or(3.0).round() as i32).clamp(1, 5) {
            1 => Self::Struggling,
            2 => Self::Low,
            4 => Self::Good,
            5 => Self::Radiant,
            _ => Self::Neutral,
        }
    }

    pub fn normalized_score(score: Option<f64>) -> f64 {
        score.map_or(0.5, |value| ((value - 1.0) / 4.0).clamp(0.0, 1.0))
    }

    pub const fn score(self) -> i64 {
        match self {
            Self::Struggling => 1,
            Self::Low => 2,
            Self::Neutral => 3,
            Self::Good => 4,
            Self::Radiant => 5,
        }
    }

    pub const fn label(self) -> &'static str {
        match self {
            Self::Struggling => "struggling",
            Self::Low => "low",
            Self::Neutral => "neutral",
            Self::Good => "good",
            Self::Radiant => "radiant",
        }
    }
}

#[derive(Clone, Debug, Serialize)]
pub struct Entry {
    pub id: Uuid,
    pub date: String,
    pub title: String,
    pub preview: String,
    pub body: String,
    pub mood: Mood,
    pub tags: Vec<String>,
    pub word_count: i64,
    pub ai_summary: Option<String>,
    pub ai_themes: Vec<String>,
    pub prompt: Option<Uuid>,
}

#[derive(Clone, Debug, Default, Deserialize)]
pub struct Details {
    #[serde(default, deserialize_with = "non_null")]
    pub mood: Option<Mood>,
    #[serde(default, deserialize_with = "non_null")]
    pub title: Option<String>,
    #[serde(default, deserialize_with = "non_null")]
    pub tags: Option<Vec<String>>,
    #[serde(default, deserialize_with = "non_null")]
    pub prompt_id: Option<Uuid>,
    #[serde(default, deserialize_with = "non_null")]
    pub written_at: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
pub struct CreateEntry {
    #[serde(flatten)]
    pub details: Details,
    pub body: String,
}

#[derive(Clone, Debug, Default, Deserialize)]
pub struct UpdateEntry {
    #[serde(flatten)]
    pub details: Details,
    #[serde(default, deserialize_with = "non_null")]
    pub body: Option<String>,
}

fn non_null<'de, D: Deserializer<'de>, T: Deserialize<'de>>(
    input: D,
) -> Result<Option<T>, D::Error> {
    T::deserialize(input).map(Some)
}

fn timestamp(date: DateTime<Utc>) -> String {
    date.to_rfc3339_opts(SecondsFormat::Millis, true)
}

pub fn preview_text(body: &str) -> String {
    let body = words(body).collect::<Vec<_>>().join(" ");
    if body.encode_utf16().count() <= 200 {
        return body;
    }
    let mut length = 0;
    let preview = body.chars().take_while(|character| {
        length += character.len_utf16();
        length <= 197
    });
    preview.chain(std::iter::once('…')).collect()
}

fn words(body: &str) -> impl Iterator<Item = &str> {
    body.split(|character: char| {
        character == '\u{feff}' || (character.is_whitespace() && character != '\u{0085}')
    })
    .filter(|word| !word.is_empty())
}

#[derive(Clone, Debug, Serialize)]
pub struct ExportRecord {
    pub id: Uuid,
    pub date: String,
    pub title: String,
    pub mood: Mood,
    pub tags: Vec<String>,
    pub word_count: i64,
    pub body: String,
}

impl From<Entry> for ExportRecord {
    fn from(entry: Entry) -> Self {
        Self {
            id: entry.id,
            date: entry.date,
            title: entry.title,
            mood: entry.mood,
            tags: entry.tags,
            word_count: entry.word_count,
            body: entry.body,
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ExportFormat {
    Json,
    Csv,
    Text,
}

impl ExportFormat {
    pub fn parse(format: &str) -> Option<Self> {
        match format.to_ascii_lowercase().as_str() {
            "json" => Some(Self::Json),
            "csv" => Some(Self::Csv),
            "txt" => Some(Self::Text),
            _ => None,
        }
    }

    pub const fn extension(self) -> &'static str {
        match self {
            Self::Json => "json",
            Self::Csv => "csv",
            Self::Text => "txt",
        }
    }
}

pub fn format_export(
    records: &[ExportRecord],
    format: ExportFormat,
    at: DateTime<Utc>,
) -> Result<(&'static str, String), serde_json::Error> {
    match format {
        ExportFormat::Json => {
            #[derive(Serialize)]
            struct Export<'a> {
                exported_at: String,
                records: &'a [ExportRecord],
            }
            Ok((
                "application/json; charset=utf-8",
                serde_json::to_string_pretty(&Export {
                    exported_at: timestamp(at),
                    records,
                })?,
            ))
        }
        ExportFormat::Csv => {
            let mut rows = vec!["id,date,title,mood,tags,word_count,body".to_owned()];
            for record in records {
                rows.push(
                    [
                        record.id.to_string(),
                        csv_escape(&record.date),
                        csv_escape(&record.title),
                        record.mood.label().to_owned(),
                        csv_escape(&record.tags.join("|")),
                        record.word_count.to_string(),
                        csv_escape(&record.body),
                    ]
                    .join(","),
                );
            }
            Ok(("text/csv; charset=utf-8", rows.join("\n")))
        }
        ExportFormat::Text => {
            let mut rows = vec![format!("Journal export — {}", timestamp(at)), String::new()];
            for record in records {
                rows.push(format!(
                    "# {}  •  {}",
                    record.date,
                    record.mood.label().to_uppercase()
                ));
                if !record.title.is_empty() {
                    rows.push(format!("## {}", record.title));
                }
                rows.extend([String::new(), record.body.clone()]);
                if !record.tags.is_empty() {
                    rows.push(format!("Tags: {}", record.tags.join(", ")));
                }
                rows.extend([String::new(), "-----".to_owned(), String::new()]);
            }
            Ok(("text/plain; charset=utf-8", rows.join("\n")))
        }
    }
}

fn csv_escape(value: &str) -> String {
    if value.contains(['"', ',', '\n', '\r']) {
        format!("\"{}\"", value.replace('"', "\"\""))
    } else {
        value.to_owned()
    }
}
