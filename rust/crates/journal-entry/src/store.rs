use std::collections::BTreeSet;
use std::fmt;
use std::sync::Arc;

use chrono::{DateTime, Days, NaiveDate, NaiveDateTime, Utc};
use molecule_api::{
    bond::Registry,
    database::{Cell, Database, DatabaseError, Parameter, ParameterType, Row, Transaction},
    encryption::{ENCRYPTION, EncryptionError},
};
use serde_json::{Value, json};
use uuid::Uuid;

use crate::{CreateEntry, Entry, ExportRecord, Mood, UpdateEntry, preview_text, timestamp};

const SCHEMA: &str = include_str!("schema.sql");
const JOIN: &str = "SELECT j.*, m.score AS mood_score FROM journal_entries j
LEFT JOIN mood_entries m ON m.id=j.mood_id AND m.user_id=j.user_id";

#[derive(Debug)]
pub enum JournalError {
    Database(DatabaseError),
    Encryption(EncryptionError),
    InvalidWrittenAt,
    InvalidStoredEntry,
}

impl fmt::Display for JournalError {
    fn fmt(&self, out: &mut fmt::Formatter<'_>) -> fmt::Result {
        out.write_str(match self {
            Self::Database(_) => "journal database operation failed",
            Self::Encryption(_) => "journal encryption operation failed",
            Self::InvalidWrittenAt => "invalid journal timestamp",
            Self::InvalidStoredEntry => "invalid stored journal entry",
        })
    }
}

impl std::error::Error for JournalError {}

impl From<DatabaseError> for JournalError {
    fn from(error: DatabaseError) -> Self {
        Self::Database(error)
    }
}

impl From<EncryptionError> for JournalError {
    fn from(error: EncryptionError) -> Self {
        Self::Encryption(error)
    }
}

#[derive(Clone)]
pub struct JournalStore {
    db: Arc<dyn Database>,
    registry: Arc<Registry>,
}

impl JournalStore {
    pub async fn open(
        db: Arc<dyn Database>,
        registry: Arc<Registry>,
    ) -> Result<Self, JournalError> {
        let mut tx = db.begin().await?;
        for statement in SCHEMA
            .split(';')
            .map(str::trim)
            .filter(|sql| !sql.is_empty())
        {
            tx.query(statement, &[]).await?;
        }
        tx.commit().await?;
        Ok(Self { db, registry })
    }

    pub fn registry(&self) -> &Registry {
        &self.registry
    }

    async fn list_with_limit(&self, owner: Uuid, limit: u32) -> Result<Vec<Entry>, JournalError> {
        let sql =
            format!("{JOIN} WHERE j.user_id=$1 ORDER BY j.written_at DESC, j.id DESC LIMIT $2");
        let rows = self
            .db
            .query(
                &sql,
                &[Parameter::Uuid(owner), Parameter::Integer(i64::from(limit))],
            )
            .await?
            .rows;
        let mut entries = Vec::with_capacity(rows.len());
        for row in rows {
            entries.push(self.shape(owner, &row).await?);
        }
        Ok(entries)
    }

    pub async fn list(&self, owner: Uuid, limit: u32) -> Result<Vec<Entry>, JournalError> {
        self.list_with_limit(owner, limit.clamp(1, 200)).await
    }

    pub async fn get(&self, owner: Uuid, id: Uuid) -> Result<Option<Entry>, JournalError> {
        let sql = format!("{JOIN} WHERE j.user_id=$1 AND j.id=$2");
        let rows = self.db.query(&sql, &entry_params(owner, id)).await?.rows;
        match rows.first() {
            Some(row) => self.shape(owner, row).await.map(Some),
            None => Ok(None),
        }
    }

    pub async fn create(&self, owner: Uuid, input: &CreateEntry) -> Result<Entry, JournalError> {
        let at = Utc::now();
        let written_at = parse_date(input.details.written_at.as_deref(), at)?;
        let id = Uuid::new_v4();
        let encrypted = self.encrypt(owner, &input.body).await?;
        let plaintext = encrypted.is_none().then_some(input.body.as_str());
        let tags = json!(input.details.tags.as_deref().unwrap_or_default());
        let mut tx = self.db.begin().await?;
        let mood_id = match input.details.mood {
            Some(mood) => Some(associate_today(tx.as_mut(), owner, id, mood, at).await?),
            None => None,
        };
        tx.query("INSERT INTO journal_entries
            (id,user_id,written_at,title,body,body_encrypted,mood_id,prompt_id,tags,word_count,created_at)
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)", &[
                Parameter::Uuid(id), Parameter::Uuid(owner), Parameter::Timestamp(written_at),
                optional_text(input.details.title.as_deref()), optional_text(plaintext),
                optional_text(encrypted.as_deref()), optional_uuid(mood_id), optional_uuid(input.details.prompt_id),
                Parameter::Json(&tags), Parameter::Integer(word_count(&input.body)), Parameter::Timestamp(at),
            ]).await?;
        let row = select_entry(tx.as_mut(), owner, id)
            .await?
            .ok_or(JournalError::InvalidStoredEntry)?;
        tx.commit().await?;
        self.shape(owner, &row).await
    }

    pub async fn update(
        &self,
        owner: Uuid,
        id: Uuid,
        patch: &UpdateEntry,
    ) -> Result<Option<Entry>, JournalError> {
        let at = Utc::now();
        let mut tx = self.db.begin().await?;
        // A write lock up front serializes concurrent patches to the entry on both databases.
        let locked = tx.query("UPDATE journal_entries SET updated_at=$3 WHERE user_id=$1 AND id=$2 RETURNING mood_id, body_encrypted", &[
            Parameter::Uuid(owner), Parameter::Uuid(id), Parameter::Timestamp(at),
        ]).await?;
        let Some(existing) = locked.rows.first() else {
            tx.rollback().await?;
            return Ok(None);
        };
        let previous_mood = optional_id(existing, "mood_id")?;
        let mood = match (previous_mood, patch.details.mood) {
            (Some(mood_id), Some(mood)) => {
                let result = tx.query("UPDATE mood_entries SET score=$3,label=$4 WHERE user_id=$1 AND id=$2 RETURNING id", &[
                    Parameter::Uuid(owner),Parameter::Uuid(mood_id),Parameter::Integer(mood.score()),Parameter::Text(mood.label()),
                ]).await?;
                if result.rows.is_empty() {
                    Some(insert_mood(tx.as_mut(), owner, id, mood, at).await?)
                } else {
                    Some(mood_id)
                }
            }
            (None, Some(mood)) => Some(insert_mood(tx.as_mut(), owner, id, mood, at).await?),
            (mood, None) => mood,
        };
        let encrypted = match patch.body.as_deref() {
            Some(body) => {
                let encrypted = self.encrypt(owner, body).await?;
                if encrypted.is_none() && text(existing, "body_encrypted")?.is_some() {
                    return Err(EncryptionError::MissingKey.into());
                }
                encrypted
            }
            None => None,
        };
        let plaintext = if encrypted.is_some() {
            None
        } else {
            patch.body.as_deref()
        };
        let tags = patch.details.tags.as_ref().map(|tags| json!(tags));
        tx.query(
            "UPDATE journal_entries SET title=COALESCE($3,title), mood_id=$4,
            tags=COALESCE($5,tags), word_count=COALESCE($6,word_count),
            body=CASE WHEN $7 THEN $8 ELSE body END,
            body_encrypted=CASE WHEN $7 THEN $9 ELSE body_encrypted END
            WHERE user_id=$1 AND id=$2",
            &[
                Parameter::Uuid(owner),
                Parameter::Uuid(id),
                optional_text(patch.details.title.as_deref()),
                optional_uuid(mood),
                tags.as_ref()
                    .map_or(Parameter::Null(ParameterType::Json), Parameter::Json),
                patch
                    .body
                    .as_deref()
                    .map_or(Parameter::Null(ParameterType::Integer), |body| {
                        Parameter::Integer(word_count(body))
                    }),
                Parameter::Boolean(patch.body.is_some()),
                optional_text(plaintext),
                optional_text(encrypted.as_deref()),
            ],
        )
        .await?;
        let row = select_entry(tx.as_mut(), owner, id)
            .await?
            .ok_or(JournalError::InvalidStoredEntry)?;
        tx.commit().await?;
        self.shape(owner, &row).await.map(Some)
    }

    pub async fn delete(&self, owner: Uuid, id: Uuid) -> Result<bool, JournalError> {
        let result = self
            .db
            .query(
                "DELETE FROM journal_entries WHERE user_id=$1 AND id=$2 RETURNING id",
                &entry_params(owner, id),
            )
            .await?;
        Ok(!result.rows.is_empty())
    }

    pub async fn streak(&self, owner: Uuid, at: DateTime<Utc>) -> Result<usize, JournalError> {
        let today = at.date_naive();
        let start = day_start(today - Days::new(364))?;
        let end = day_start(today + Days::new(1))?;
        let rows = self.db.query("SELECT written_at FROM journal_entries WHERE user_id=$1 AND written_at >= $2 AND written_at < $3", &[
            Parameter::Uuid(owner), Parameter::Timestamp(start), Parameter::Timestamp(end),
        ]).await?.rows;
        let distinct = rows
            .iter()
            .map(|row| row_date(row).map(|date| date.date_naive()))
            .collect::<Result<BTreeSet<_>, _>>()?;
        let mut offset = u64::from(!distinct.contains(&today));
        let mut streak = 0;
        while offset < 365 && distinct.contains(&(today - Days::new(offset))) {
            streak += 1;
            offset += 1;
        }
        Ok(streak)
    }

    pub async fn export(&self, owner: Uuid) -> Result<Vec<ExportRecord>, JournalError> {
        Ok(self
            .list_with_limit(owner, 10_000)
            .await?
            .into_iter()
            .map(ExportRecord::from)
            .collect())
    }

    async fn encrypt(&self, owner: Uuid, body: &str) -> Result<Option<String>, JournalError> {
        match self.registry.get(ENCRYPTION) {
            Some(provider) => Ok(Some(
                provider.encrypt(body, Some(&owner.to_string())).await?,
            )),
            None => Ok(None),
        }
    }

    async fn shape(&self, owner: Uuid, row: &Row) -> Result<Entry, JournalError> {
        let original = text(row, "body")?;
        let body = match (text(row, "body_encrypted")?, self.registry.get(ENCRYPTION)) {
            (Some(ciphertext), Some(provider)) => {
                match provider.decrypt(ciphertext, Some(&owner.to_string())).await {
                    Ok(body) => body,
                    Err(error) => original
                        .map(str::to_owned)
                        .ok_or(JournalError::Encryption(error))?,
                }
            }
            (Some(_), None) => original
                .map(str::to_owned)
                .ok_or(JournalError::Encryption(EncryptionError::MissingKey))?,
            (None, _) => original.unwrap_or_default().to_owned(),
        };
        let word_count = match row.get("word_count") {
            Some(Cell::Integer(count)) => *count,
            _ => return Err(JournalError::InvalidStoredEntry),
        };
        let mood = match row.get("mood_score") {
            Some(Cell::Integer(score)) => Mood::from_score(Some(*score as f64)),
            _ => Mood::Neutral,
        };
        Ok(Entry {
            id: optional_id(row, "id")?.ok_or(JournalError::InvalidStoredEntry)?,
            date: timestamp(row_date(row)?),
            title: text(row, "title")?.unwrap_or_default().to_owned(),
            preview: preview_text(&body),
            body,
            mood,
            tags: array(row, "tags"),
            word_count,
            ai_summary: text(row, "ai_summary")?.map(str::to_owned),
            ai_themes: array(row, "ai_themes"),
            prompt: optional_id(row, "prompt_id")?,
        })
    }
}

fn entry_params(owner: Uuid, id: Uuid) -> [Parameter<'static>; 2] {
    [Parameter::Uuid(owner), Parameter::Uuid(id)]
}

async fn select_entry(
    tx: &mut dyn Transaction,
    owner: Uuid,
    id: Uuid,
) -> Result<Option<Row>, JournalError> {
    let sql = format!("{JOIN} WHERE j.user_id=$1 AND j.id=$2");
    Ok(tx
        .query(&sql, &entry_params(owner, id))
        .await?
        .rows
        .into_iter()
        .next())
}

async fn associate_today(
    tx: &mut dyn Transaction,
    owner: Uuid,
    id: Uuid,
    mood: Mood,
    at: DateTime<Utc>,
) -> Result<Uuid, JournalError> {
    let today = at.date_naive();
    let start = day_start(today)?;
    let end = day_start(today + Days::new(1))?;
    let query = "UPDATE mood_entries SET score=$4,label=$5,journal_entry_id=$6 WHERE id=(
        SELECT id FROM mood_entries WHERE user_id=$1 AND recorded_at >= $2 AND recorded_at < $3
        ORDER BY recorded_at DESC,id DESC LIMIT 1) RETURNING id";
    let result = tx
        .query(
            query,
            &[
                Parameter::Uuid(owner),
                Parameter::Timestamp(start),
                Parameter::Timestamp(end),
                Parameter::Integer(mood.score()),
                Parameter::Text(mood.label()),
                Parameter::Uuid(id),
            ],
        )
        .await?;
    if let Some(row) = result.rows.first() {
        return optional_id(row, "id")?.ok_or(JournalError::InvalidStoredEntry);
    }
    insert_mood(tx, owner, id, mood, at).await
}

async fn insert_mood(
    tx: &mut dyn Transaction,
    owner: Uuid,
    id: Uuid,
    mood: Mood,
    at: DateTime<Utc>,
) -> Result<Uuid, JournalError> {
    let mood_id = Uuid::new_v4();
    tx.query(
        "INSERT INTO mood_entries (id,user_id,recorded_at,score,label,journal_entry_id,created_at)
        VALUES ($1,$2,$3,$4,$5,$6,$3)",
        &[
            Parameter::Uuid(mood_id),
            Parameter::Uuid(owner),
            Parameter::Timestamp(at),
            Parameter::Integer(mood.score()),
            Parameter::Text(mood.label()),
            Parameter::Uuid(id),
        ],
    )
    .await?;
    Ok(mood_id)
}

fn text<'a>(row: &'a Row, column: &str) -> Result<Option<&'a str>, JournalError> {
    match row.get(column) {
        Some(Cell::Text(value)) => Ok(Some(value)),
        Some(Cell::Null) => Ok(None),
        _ => Err(JournalError::InvalidStoredEntry),
    }
}

fn optional_id(row: &Row, column: &str) -> Result<Option<Uuid>, JournalError> {
    text(row, column)?
        .map(|value| value.parse().map_err(|_| JournalError::InvalidStoredEntry))
        .transpose()
}

fn optional_text(value: Option<&str>) -> Parameter<'_> {
    value.map_or(Parameter::Null(ParameterType::Text), Parameter::Text)
}

fn optional_uuid(value: Option<Uuid>) -> Parameter<'static> {
    value.map_or(Parameter::Null(ParameterType::Uuid), Parameter::Uuid)
}

fn array(row: &Row, column: &str) -> Vec<String> {
    match row.get(column) {
        Some(Cell::Json(Value::Array(values))) => values
            .iter()
            .filter_map(Value::as_str)
            .map(str::to_owned)
            .collect(),
        Some(Cell::Text(value)) => serde_json::from_str(value).unwrap_or_default(),
        _ => Vec::new(),
    }
}

fn row_date(row: &Row) -> Result<DateTime<Utc>, JournalError> {
    let raw = text(row, "written_at")?.ok_or(JournalError::InvalidStoredEntry)?;
    parse_date(Some(raw), Utc::now()).map_err(|_| JournalError::InvalidStoredEntry)
}

fn day_start(day: NaiveDate) -> Result<DateTime<Utc>, JournalError> {
    day.and_hms_opt(0, 0, 0)
        .map(|time| time.and_utc())
        .ok_or(JournalError::InvalidWrittenAt)
}

fn parse_date(value: Option<&str>, fallback: DateTime<Utc>) -> Result<DateTime<Utc>, JournalError> {
    let Some(value) = value.filter(|value| !value.is_empty()) else {
        return Ok(fallback);
    };
    if let Ok(date) = DateTime::parse_from_rfc3339(value) {
        return Ok(date.with_timezone(&Utc));
    }
    if let Ok(date) = NaiveDate::parse_from_str(value, "%Y-%m-%d") {
        return day_start(date);
    }
    for format in ["%Y-%m-%dT%H:%M:%S%.f", "%Y-%m-%d %H:%M:%S%.f"] {
        if let Ok(time) = NaiveDateTime::parse_from_str(value, format) {
            return Ok(time.and_utc());
        }
    }
    Err(JournalError::InvalidWrittenAt)
}

fn word_count(body: &str) -> i64 {
    i64::try_from(body.split_whitespace().count()).unwrap_or(i64::MAX)
}
