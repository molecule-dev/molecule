use std::sync::Arc;

use chrono::{DateTime, Utc};
use molecule_api::database::{
    Cell, Connection, Database, DatabaseError, ErrorKind, Parameter, Row,
};
use uuid::Uuid;

use crate::{Config, Streak, Update, compute_update, consume_freeze, is_stale};

const TABLE: &str = r#"CREATE TABLE IF NOT EXISTS streaks (
    id UUID PRIMARY KEY NOT NULL,
    user_id UUID NOT NULL,
    activity_kind VARCHAR(64) NOT NULL,
    current_streak BIGINT NOT NULL DEFAULT 0 CHECK (current_streak >= 0),
    longest_streak BIGINT NOT NULL DEFAULT 0 CHECK (longest_streak >= current_streak),
    last_activity_date TIMESTAMPTZ,
    freezes_used BIGINT NOT NULL DEFAULT 0 CHECK (freezes_used >= 0),
    "createdAt" TIMESTAMPTZ NOT NULL,
    "updatedAt" TIMESTAMPTZ NOT NULL,
    UNIQUE (user_id, activity_kind)
)"#;

/// Streak persistence over the selected SQLite or PostgreSQL bond.
#[derive(Clone)]
pub struct Streaks(Arc<dyn Database>);

impl Streaks {
    pub async fn open(database: Arc<dyn Database>) -> Result<Self, DatabaseError> {
        let mut transaction = database.begin().await?;
        transaction.query(TABLE, &[]).await?;
        transaction
            .query(
                "CREATE INDEX IF NOT EXISTS idx_streaks_activity ON streaks (activity_kind)",
                &[],
            )
            .await?;
        transaction.commit().await?;
        Ok(Self(database))
    }

    /// Return zero counters for an activity whose first event has not arrived.
    pub async fn read(&self, user: Uuid, kind: &str) -> Result<Streak, DatabaseError> {
        let result = self.0.query(
            "SELECT current_streak, longest_streak, last_activity_date, freezes_used FROM streaks WHERE user_id = $1 AND activity_kind = $2",
            &[Parameter::Uuid(user),Parameter::Text(kind)],
        ).await?;
        result.rows.first().map_or_else(
            || Ok(Streak::empty(user, kind)),
            |row| parse(row, user, kind),
        )
    }

    /// Record activity at a trusted time, serializing changes to each persisted streak.
    pub async fn record(
        &self,
        user: Uuid,
        config: &Config,
        when: DateTime<Utc>,
    ) -> Result<Update, DatabaseError> {
        let kind = &config.activity_kind;
        let mut tx = self.0.begin().await?;
        let created = tx.query(
            r#"INSERT INTO streaks (id, user_id, activity_kind, current_streak, longest_streak, last_activity_date, "createdAt", "updatedAt")
               VALUES ($1, $2, $3, 1, 1, $4, $5, $5) ON CONFLICT (user_id, activity_kind) DO NOTHING RETURNING id"#,
            &[Parameter::Uuid(Uuid::new_v4()), Parameter::Uuid(user), Parameter::Text(kind), Parameter::Timestamp(when), Parameter::Timestamp(Utc::now())],
        ).await?;
        let result = if created.rows.is_empty() {
            let previous = lock_streak(&mut *tx, user, kind)
                .await?
                .ok_or_else(decode_error)?;
            let result = compute_update(Some(previous), user, config, when);
            write_counters(&mut *tx, &result.state, Utc::now()).await?;
            result
        } else {
            Update::unchanged(Streak::initial(user, kind, when))
        };
        tx.commit().await?;
        Ok(result)
    }

    /// Consume one server-granted freeze. An unused activity stays uninitialized.
    pub async fn freeze(&self, user: Uuid, config: &Config) -> Result<Update, DatabaseError> {
        let kind = &config.activity_kind;
        let mut tx = self.0.begin().await?;
        let result = match lock_streak(&mut *tx, user, kind).await? {
            Some(state) => consume_freeze(state, config),
            None => Update::unchanged(Streak::empty(user, kind)),
        };
        if result.freeze_consumed {
            write_counters(&mut *tx, &result.state, Utc::now()).await?;
        }
        tx.commit().await?;
        Ok(result)
    }

    /// Reset expired streaks while preserving the previous activity date and best count.
    pub async fn audit(
        &self,
        user: Uuid,
        config: &Config,
        now: DateTime<Utc>,
    ) -> Result<bool, DatabaseError> {
        let mut tx = self.0.begin().await?;
        let previous = lock_streak(&mut *tx, user, &config.activity_kind).await?;
        let mut stale = false;
        if let Some(mut state) = previous.filter(|state| is_stale(state, config, now)) {
            state.current_streak = 0;
            state.freezes_used = 0;
            write_counters(&mut *tx, &state, Utc::now()).await?;
            stale = true;
        }
        tx.commit().await?;
        Ok(stale)
    }
}

async fn lock_streak(
    connection: &mut dyn Connection,
    user: Uuid,
    kind: &str,
) -> Result<Option<Streak>, DatabaseError> {
    // Both engines take the write lock before returning state to the transition.
    let result = connection.query(
        "UPDATE streaks SET current_streak = current_streak WHERE user_id = $1 AND activity_kind = $2 RETURNING current_streak, longest_streak, last_activity_date, freezes_used",
        &[Parameter::Uuid(user),Parameter::Text(kind)],
    ).await?;
    result
        .rows
        .first()
        .map(|row| parse(row, user, kind))
        .transpose()
}

async fn write_counters(
    connection: &mut dyn Connection,
    state: &Streak,
    updated_at: DateTime<Utc>,
) -> Result<(), DatabaseError> {
    let date = state.last_activity_date.map_or(
        Parameter::Null(molecule_api::database::ParameterType::Timestamp),
        Parameter::Timestamp,
    );
    connection.query(
        r#"UPDATE streaks SET current_streak = $3, longest_streak = $4, last_activity_date = $5, freezes_used = $6, "updatedAt" = $7 WHERE user_id = $1 AND activity_kind = $2"#,
        &[Parameter::Uuid(state.user_id), Parameter::Text(&state.activity_kind), Parameter::Integer(i64::from(state.current_streak)), Parameter::Integer(i64::from(state.longest_streak)),date,Parameter::Integer(i64::from(state.freezes_used)),Parameter::Timestamp(updated_at)],
    ).await?;
    Ok(())
}

fn parse(row: &Row, user: Uuid, kind: &str) -> Result<Streak, DatabaseError> {
    let number = |column| match row.get(column) {
        Some(Cell::Integer(value)) => u32::try_from(*value).map_err(|_| decode_error()),
        _ => Err(decode_error()),
    };
    let last_activity_date = match row.get("last_activity_date") {
        Some(Cell::Text(value)) => {
            Some(value.parse::<DateTime<Utc>>().map_err(|_| decode_error())?)
        }
        Some(Cell::Null) => None,
        _ => return Err(decode_error()),
    };
    Ok(Streak {
        user_id: user,
        activity_kind: kind.to_owned(),
        current_streak: number("current_streak")?,
        longest_streak: number("longest_streak")?,
        last_activity_date,
        freezes_used: number("freezes_used")?,
    })
}

fn decode_error() -> DatabaseError {
    DatabaseError::new(ErrorKind::Decode, None, None)
}
