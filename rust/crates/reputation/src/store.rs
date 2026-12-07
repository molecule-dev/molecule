use std::sync::Arc;

use chrono::{DateTime, Utc};
use molecule_api::database::{
    Cell, Database, DatabaseError, ErrorKind, Parameter, ParameterType, Row,
};
use serde_json::Value;
use uuid::Uuid;

use crate::{Badge, DEFAULT_LEVEL_THRESHOLDS, Event, EventSource, Score, compute_level};

const SCHEMA: &[&str] = &[
    r#"CREATE TABLE IF NOT EXISTS reputation_scores (
        "userId" UUID PRIMARY KEY NOT NULL, score INTEGER NOT NULL DEFAULT 0,
        level INTEGER NOT NULL DEFAULT 0, "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
        CHECK (score BETWEEN -2147483648 AND 2147483647)
    )"#,
    r#"CREATE TABLE IF NOT EXISTS reputation_events (
        id UUID PRIMARY KEY NOT NULL, "userId" UUID NOT NULL, kind VARCHAR(64) NOT NULL,
        delta INTEGER NOT NULL, "sourceId" TEXT, metadata JSONB,
        "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
    )"#,
    r#"CREATE TABLE IF NOT EXISTS badges (
        id UUID PRIMARY KEY NOT NULL, "userId" UUID NOT NULL, kind VARCHAR(64) NOT NULL,
        "awardedAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP, UNIQUE ("userId", kind)
    )"#,
    r#"CREATE INDEX IF NOT EXISTS "reputation_scores_score_index" ON reputation_scores (score)"#,
    r#"CREATE INDEX IF NOT EXISTS "reputation_scores_level_index" ON reputation_scores (level)"#,
    r#"CREATE INDEX IF NOT EXISTS "reputation_scores_updatedAt_index" ON reputation_scores ("updatedAt")"#,
    r#"CREATE INDEX IF NOT EXISTS "reputation_events_userId_index" ON reputation_events ("userId")"#,
    r#"CREATE INDEX IF NOT EXISTS "reputation_events_kind_index" ON reputation_events (kind)"#,
    r#"CREATE INDEX IF NOT EXISTS "reputation_events_sourceId_index" ON reputation_events ("sourceId")"#,
    r#"CREATE INDEX IF NOT EXISTS "reputation_events_createdAt_index" ON reputation_events ("createdAt")"#,
    r#"CREATE INDEX IF NOT EXISTS "badges_kind_index" ON badges (kind)"#,
    r#"CREATE INDEX IF NOT EXISTS "badges_awardedAt_index" ON badges ("awardedAt")"#,
];

/// Database-backed service with one transaction per materialized score change.
#[derive(Clone)]
pub struct Reputation(Arc<dyn Database>);

impl Reputation {
    pub async fn open(database: Arc<dyn Database>) -> Result<Self, DatabaseError> {
        let mut tx = database.begin().await?;
        for statement in SCHEMA {
            tx.query(statement, &[]).await?;
        }
        tx.commit().await?;
        Ok(Self(database))
    }

    pub async fn record(
        &self,
        user: Uuid,
        kind: &str,
        delta: i32,
        source: EventSource,
    ) -> Result<Score, DatabaseError> {
        let mut tx = self.0.begin().await?;
        let now = Utc::now();
        let metadata = source.metadata.map(Value::Object);
        tx.query(
            r#"INSERT INTO reputation_events (id, "userId", kind, delta, "sourceId", metadata, "createdAt") VALUES ($1,$2,$3,$4,$5,$6,$7)"#,
            &[
                Parameter::Uuid(Uuid::new_v4()), Parameter::Uuid(user), Parameter::Text(kind),
                Parameter::Integer(i64::from(delta)), source.source_id.as_deref().map_or(Parameter::Null(ParameterType::Text),Parameter::Text),
                metadata.as_ref().map_or(Parameter::Null(ParameterType::Json),Parameter::Json),Parameter::Timestamp(now),
            ],
        ).await?;
        let snapshot = tx.query(
            r#"INSERT INTO reputation_scores ("userId", score, level, "updatedAt") VALUES ($1,$2,0,$3)
               ON CONFLICT ("userId") DO UPDATE SET score = reputation_scores.score + excluded.score,
                 "updatedAt" = CASE WHEN reputation_scores."updatedAt" > excluded."updatedAt" THEN reputation_scores."updatedAt" ELSE excluded."updatedAt" END
               RETURNING score, "updatedAt""#,
            &[Parameter::Uuid(user),Parameter::Integer(i64::from(delta)),Parameter::Timestamp(now)],
        ).await?;
        let row = snapshot.rows.first().ok_or_else(decode_error)?;
        let score = number(row, "score")?;
        let level = compute_level(score, DEFAULT_LEVEL_THRESHOLDS);
        let updated_at = timestamp(row, "updatedAt")?;
        tx.query(
            r#"UPDATE reputation_scores SET level = $2 WHERE "userId" = $1"#,
            &[Parameter::Uuid(user), Parameter::Integer(level as i64)],
        )
        .await?;
        tx.commit().await?;
        Ok(Score {
            user_id: user,
            score,
            level,
            updated_at,
        })
    }

    pub async fn score(&self, user: Uuid) -> Result<Score, DatabaseError> {
        let result = self
            .0
            .query(
                r#"SELECT score, level, "updatedAt" FROM reputation_scores WHERE "userId" = $1"#,
                &[Parameter::Uuid(user)],
            )
            .await?;
        match result.rows.first() {
            Some(row) => Ok(Score {
                user_id: user,
                score: number(row, "score")?,
                level: usize::try_from(number(row, "level")?).map_err(|_| decode_error())?,
                updated_at: timestamp(row, "updatedAt")?,
            }),
            None => Ok(Score {
                user_id: user,
                score: 0,
                level: 0,
                updated_at: DateTime::UNIX_EPOCH,
            }),
        }
    }

    pub async fn events(&self, user: Uuid, limit: u32) -> Result<Vec<Event>, DatabaseError> {
        let result = self.0.query(r#"SELECT id, kind, delta, "sourceId", metadata, "createdAt" FROM reputation_events WHERE "userId" = $1 ORDER BY "createdAt" DESC, id DESC LIMIT $2"#, &[Parameter::Uuid(user),Parameter::Integer(i64::from(limit))]).await?;
        result
            .rows
            .iter()
            .map(|row| {
                let metadata = match row.get("metadata") {
                    Some(Cell::Json(value)) => {
                        Some(value.as_object().cloned().ok_or_else(decode_error)?)
                    }
                    Some(Cell::Text(value)) => {
                        Some(serde_json::from_str(value).map_err(|_| decode_error())?)
                    }
                    Some(Cell::Null) => None,
                    _ => return Err(decode_error()),
                };
                let source_id = match row.get("sourceId") {
                    Some(Cell::Text(value)) => Some(value.clone()),
                    Some(Cell::Null) => None,
                    _ => return Err(decode_error()),
                };
                Ok(Event {
                    id: text(row, "id")?.parse().map_err(|_| decode_error())?,
                    user_id: user,
                    kind: text(row, "kind")?.to_owned(),
                    delta: number(row, "delta")?,
                    source_id,
                    metadata,
                    created_at: timestamp(row, "createdAt")?,
                })
            })
            .collect()
    }

    pub async fn award_badge(&self, user: Uuid, kind: &str) -> Result<Badge, DatabaseError> {
        let mut tx = self.0.begin().await?;
        tx.query(r#"INSERT INTO badges (id,"userId",kind,"awardedAt") VALUES ($1,$2,$3,$4) ON CONFLICT ("userId",kind) DO NOTHING"#, &[Parameter::Uuid(Uuid::new_v4()),Parameter::Uuid(user),Parameter::Text(kind),Parameter::Timestamp(Utc::now())]).await?;
        let result = tx
            .query(
                r#"SELECT id, kind, "awardedAt" FROM badges WHERE "userId" = $1 AND kind = $2"#,
                &[Parameter::Uuid(user), Parameter::Text(kind)],
            )
            .await?;
        let badge = parse_badge(result.rows.first().ok_or_else(decode_error)?, user)?;
        tx.commit().await?;
        Ok(badge)
    }

    pub async fn list_badges(&self, user: Uuid) -> Result<Vec<Badge>, DatabaseError> {
        let result = self.0.query(r#"SELECT id, kind, "awardedAt" FROM badges WHERE "userId" = $1 ORDER BY "awardedAt" DESC, id DESC"#, &[Parameter::Uuid(user)]).await?;
        result
            .rows
            .iter()
            .map(|row| parse_badge(row, user))
            .collect()
    }

    pub async fn revoke_badge(&self, user: Uuid, kind: &str) -> Result<bool, DatabaseError> {
        let result = self
            .0
            .query(
                r#"DELETE FROM badges WHERE "userId" = $1 AND kind = $2 RETURNING id"#,
                &[Parameter::Uuid(user), Parameter::Text(kind)],
            )
            .await?;
        Ok(!result.rows.is_empty())
    }
}

fn parse_badge(row: &Row, user: Uuid) -> Result<Badge, DatabaseError> {
    Ok(Badge {
        id: text(row, "id")?.parse().map_err(|_| decode_error())?,
        user_id: user,
        kind: text(row, "kind")?.to_owned(),
        awarded_at: timestamp(row, "awardedAt")?,
    })
}

fn number(row: &Row, name: &str) -> Result<i32, DatabaseError> {
    match row.get(name) {
        Some(Cell::Integer(value)) => i32::try_from(*value).map_err(|_| decode_error()),
        _ => Err(decode_error()),
    }
}

fn text<'a>(row: &'a Row, name: &str) -> Result<&'a str, DatabaseError> {
    match row.get(name) {
        Some(Cell::Text(value)) => Ok(value),
        _ => Err(decode_error()),
    }
}

fn timestamp(row: &Row, name: &str) -> Result<DateTime<Utc>, DatabaseError> {
    text(row, name)?.parse().map_err(|_| decode_error())
}

fn decode_error() -> DatabaseError {
    DatabaseError::new(ErrorKind::Decode, None, None)
}
