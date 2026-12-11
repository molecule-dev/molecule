use std::time::Duration;

use async_trait::async_trait;
use chrono::{DateTime, TimeDelta, Utc};
use molecule_api::{
    database::{Cell, DatabaseError, Parameter, ParameterType, Row, with_transaction},
    reporting::{ExportFormat, ReportError, ReportingProvider, ScheduledReport},
};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::Value;
use uuid::Uuid;

use crate::{DatabaseReporting, Dialect, cron::Cron};

const LEASE_SECONDS: i64 = 300;
const DELIVERY_TIMEOUT: u64 = 240;

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredSchedule {
    pub id: Uuid,
    #[serde(flatten)]
    pub report: ScheduledReport,
    pub created_at: Option<DateTime<Utc>>,
    pub last_run_at: Option<DateTime<Utc>>,
}

pub struct ReportDelivery {
    pub schedule: StoredSchedule,
    pub data: Vec<u8>,
    pub recipients: Vec<String>,
    pub format: ExportFormat,
}

#[async_trait]
pub trait Delivery: Send + Sync {
    async fn deliver(&self, report: ReportDelivery) -> Result<(), ReportError>;
}

pub type DuePredicate = dyn Fn(&StoredSchedule, DateTime<Utc>) -> bool + Send + Sync;

pub struct DueOptions<'a> {
    pub now: DateTime<Utc>,
    pub due: Option<&'a DuePredicate>,
}

impl Default for DueOptions<'_> {
    fn default() -> Self {
        Self {
            now: Utc::now(),
            due: None,
        }
    }
}

#[derive(Debug, Default, Serialize)]
pub struct DueRun {
    pub delivered: Vec<Uuid>,
    pub skipped: Vec<Uuid>,
    pub failed: Vec<FailedReport>,
}

#[derive(Debug, Serialize)]
pub struct FailedReport {
    pub id: Uuid,
    pub error: String,
}

pub fn is_schedule_due(schedule: &StoredSchedule, now: DateTime<Utc>) -> Result<bool, ReportError> {
    let cron = Cron::parse(&schedule.report.schedule)?;
    if !cron.matches(now) {
        return Ok(false);
    }
    let (first, next) = minute_window(now)?;
    Ok(schedule
        .last_run_at
        .is_none_or(|last| last < first || last >= next))
}

fn minute_window(now: DateTime<Utc>) -> Result<(DateTime<Utc>, DateTime<Utc>), ReportError> {
    let first = DateTime::from_timestamp(now.timestamp().div_euclid(60) * 60, 0)
        .ok_or(ReportError::InvalidSchedule)?;
    let next = first
        .checked_add_signed(TimeDelta::minutes(1))
        .ok_or(ReportError::InvalidSchedule)?;
    Ok((first, next))
}

impl DatabaseReporting {
    pub(crate) async fn ensure_schedules(&self) -> Result<(), DatabaseError> {
        let table = self.schedules.clone();
        let dialect = self.dialect;
        with_transaction(self.database.as_ref(), |transaction| {
            Box::pin(async move {
                let created_at = match dialect {
                    Dialect::Postgres => "TIMESTAMPTZ DEFAULT NOW()",
                    Dialect::Sqlite => "TIMESTAMPTZ",
                };
                transaction
                    .query(
                        &format!(
                            "CREATE TABLE IF NOT EXISTS {table} (
                                id TEXT PRIMARY KEY, name TEXT NOT NULL, query JSONB NOT NULL,
                                format TEXT NOT NULL, schedule TEXT NOT NULL, recipients JSONB,
                                created_at {created_at}, last_run_at TIMESTAMPTZ,
                                claim_token TEXT, claimed_until TIMESTAMPTZ
                            )"
                        ),
                        &[],
                    )
                    .await?;
                for (name, kind) in [
                    ("last_run_at", "TIMESTAMPTZ"),
                    ("claim_token", "TEXT"),
                    ("claimed_until", "TIMESTAMPTZ"),
                ] {
                    match dialect {
                        Dialect::Postgres => {
                            let migration = format!(
                                "ALTER TABLE {table} ADD COLUMN IF NOT EXISTS {name} {kind}"
                            );
                            transaction.query(&migration, &[]).await?;
                        }
                        Dialect::Sqlite => {
                            let lookup = format!(
                                "SELECT name FROM pragma_table_info('{table}') WHERE name = $1"
                            );
                            let lookup = lookup.replace('"', "");
                            if transaction
                                .query(&lookup, &[Parameter::Text(name)])
                                .await?
                                .rows
                                .is_empty()
                            {
                                let migration =
                                    format!("ALTER TABLE {table} ADD COLUMN {name} {kind}");
                                transaction.query(&migration, &[]).await?;
                            }
                        }
                    }
                }
                if dialect == Dialect::Postgres {
                    // The published provider relies on the database default when it inserts.
                    let missing = transaction
                        .query(
                            "SELECT 1 FROM pg_catalog.pg_attribute
                             WHERE attrelid = pg_catalog.to_regclass($1)
                             AND attname = 'created_at' AND NOT atthasdef AND NOT attisdropped",
                            &[Parameter::Text(&table)],
                        )
                        .await?;
                    if !missing.rows.is_empty() {
                        transaction
                            .query(
                                &format!(
                                    "ALTER TABLE {table} ALTER COLUMN created_at SET DEFAULT NOW()"
                                ),
                                &[],
                            )
                            .await?;
                    }
                }
                Ok(())
            })
        })
        .await
    }

    pub(crate) async fn store_schedule(
        &self,
        report: ScheduledReport,
    ) -> Result<Uuid, ReportError> {
        if report.name.trim().is_empty() {
            return Err(ReportError::InvalidSchedule);
        }
        Cron::parse(&report.schedule)?;
        match &report.query {
            molecule_api::reporting::ReportQuery::Aggregate(query) => {
                crate::query::aggregate(query, self.max_rows)?;
            }
            molecule_api::reporting::ReportQuery::TimeSeries(query) => {
                crate::query::time_series(query, self.dialect, self.max_rows)?;
            }
        }
        let id = Uuid::new_v4();
        let query = serde_json::to_value(&report.query).map_err(|_| ReportError::Encoding)?;
        let recipients =
            serde_json::to_value(&report.recipients).map_err(|_| ReportError::Encoding)?;
        self.database.query(
            &format!("INSERT INTO {} (id,name,query,format,schedule,recipients,created_at) VALUES ($1,$2,$3,$4,$5,$6,$7)",self.schedules),
            &[
                Parameter::Text(&id.to_string()),Parameter::Text(&report.name),Parameter::Json(&query),
                Parameter::Text(report.format.as_str()),Parameter::Text(&report.schedule),
                Parameter::Json(&recipients),Parameter::Timestamp(Utc::now()),
            ],
        ).await?;
        Ok(id)
    }

    pub(crate) async fn remove_schedule(&self, id: Uuid) -> Result<(), ReportError> {
        self.database
            .query(
                &format!("DELETE FROM {} WHERE id = $1", self.schedules),
                &[Parameter::Text(&id.to_string())],
            )
            .await?;
        Ok(())
    }

    pub async fn list_schedules(&self) -> Result<Vec<StoredSchedule>, ReportError> {
        let query = format!(
            "SELECT id,name,query,format,schedule,recipients,created_at,last_run_at FROM {} ORDER BY created_at ASC,id ASC",
            self.schedules
        );
        self.database
            .query(&query, &[])
            .await?
            .rows
            .into_iter()
            .map(decode_schedule)
            .collect()
    }

    pub async fn run_due(
        &self,
        delivery: &dyn Delivery,
        options: DueOptions<'_>,
    ) -> Result<DueRun, ReportError> {
        let DueOptions { now, due } = options;
        let window = minute_window(now)?;
        let mut outcome = DueRun::default();
        let endpoint = format!(
            "SELECT id,name,query,format,schedule,recipients,created_at,last_run_at FROM {} ORDER BY created_at,id",
            self.schedules
        );
        for row in self.database.query(&endpoint, &[]).await?.rows {
            let id = parse_id(row.get("id")).ok_or(ReportError::Encoding)?;
            let schedule = match decode_schedule(row) {
                Ok(schedule) => schedule,
                Err(error) => {
                    outcome.failed.push(failed(id, &error));
                    continue;
                }
            };
            let is_due = if let Some(due) = due {
                due(&schedule, now)
            } else {
                match is_schedule_due(&schedule, now) {
                    Ok(due) => due,
                    Err(error) => {
                        outcome.failed.push(failed(id, &error));
                        continue;
                    }
                }
            };
            if !is_due {
                outcome.skipped.push(id);
                continue;
            }
            let token = Uuid::new_v4().to_string();
            let same_minute_guard = if due.is_some() { None } else { Some(window) };
            if !self.claim(id, &token, same_minute_guard).await? {
                outcome.skipped.push(id);
                continue;
            }
            let work = async {
                let data = self
                    .export(&schedule.report.query, schedule.report.format)
                    .await?;
                let format = schedule.report.format;
                let recipients = schedule.report.recipients.clone();
                delivery
                    .deliver(ReportDelivery {
                        schedule,
                        data,
                        recipients,
                        format,
                    })
                    .await
            };
            let result = tokio::time::timeout(Duration::from_secs(DELIVERY_TIMEOUT), work)
                .await
                .unwrap_or(Err(ReportError::Delivery));
            match result {
                Ok(()) => {
                    self.release(id, &token, Some(now)).await?;
                    outcome.delivered.push(id);
                }
                Err(error) => {
                    self.release(id, &token, None).await?;
                    outcome.failed.push(failed(id, &error));
                }
            }
        }
        Ok(outcome)
    }

    async fn claim(
        &self,
        id: Uuid,
        token: &str,
        same_minute_guard: Option<(DateTime<Utc>, DateTime<Utc>)>,
    ) -> Result<bool, ReportError> {
        let wall = Utc::now();
        let until = wall + TimeDelta::seconds(LEASE_SECONDS);
        let result = if let Some((first, next)) = same_minute_guard {
            let sql = format!(
                r#"UPDATE {} SET claim_token = $1, claimed_until = $2
                WHERE id = $3 AND (claimed_until IS NULL OR claimed_until <= $4)
                AND (last_run_at IS NULL OR last_run_at < $5 OR last_run_at >= $6) RETURNING id"#,
                self.schedules
            );
            self.database
                .query(
                    &sql,
                    &[
                        Parameter::Text(token),
                        Parameter::Timestamp(until),
                        Parameter::Text(&id.to_string()),
                        Parameter::Timestamp(wall),
                        Parameter::Timestamp(first),
                        Parameter::Timestamp(next),
                    ],
                )
                .await?
        } else {
            let sql = format!(
                r#"UPDATE {} SET claim_token = $1, claimed_until = $2
                WHERE id = $3 AND (claimed_until IS NULL OR claimed_until <= $4) RETURNING id"#,
                self.schedules
            );
            self.database
                .query(
                    &sql,
                    &[
                        Parameter::Text(token),
                        Parameter::Timestamp(until),
                        Parameter::Text(&id.to_string()),
                        Parameter::Timestamp(wall),
                    ],
                )
                .await?
        };
        Ok(!result.rows.is_empty())
    }

    async fn release(
        &self,
        id: Uuid,
        token: &str,
        stamp: Option<DateTime<Utc>>,
    ) -> Result<(), ReportError> {
        let sql = format!(
            "UPDATE {} SET last_run_at = COALESCE($1,last_run_at), claim_token = NULL,
            claimed_until = NULL WHERE id = $2 AND claim_token = $3",
            self.schedules
        );
        self.database
            .query(
                &sql,
                &[
                    stamp.map_or(
                        Parameter::Null(ParameterType::Timestamp),
                        Parameter::Timestamp,
                    ),
                    Parameter::Text(&id.to_string()),
                    Parameter::Text(token),
                ],
            )
            .await?;
        Ok(())
    }
}

fn decode_schedule(mut row: Row) -> Result<StoredSchedule, ReportError> {
    let id = parse_id(row.get("id")).ok_or(ReportError::Encoding)?;
    let query = json_column(&mut row, "query")?.ok_or(ReportError::Encoding)?;
    let name = text(&mut row, "name")?;
    let schedule = text(&mut row, "schedule")?;
    let format = match text(&mut row, "format")?.as_str() {
        "csv" => ExportFormat::Csv,
        "json" => ExportFormat::Json,
        "xlsx" => ExportFormat::Xlsx,
        _ => return Err(ReportError::Encoding),
    };
    let recipients = json_column(&mut row, "recipients")?.unwrap_or_default();
    let created_at = timestamp(&mut row, "created_at")?;
    let last_run_at = timestamp(&mut row, "last_run_at")?;
    Ok(StoredSchedule {
        id,
        report: ScheduledReport {
            name,
            query,
            format,
            schedule,
            recipients,
        },
        created_at,
        last_run_at,
    })
}

fn parse_id(cell: Option<&Cell>) -> Option<Uuid> {
    if let Some(Cell::Text(value)) = cell {
        value.parse().ok()
    } else {
        None
    }
}

fn json_column<T: DeserializeOwned>(row: &mut Row, key: &str) -> Result<Option<T>, ReportError> {
    match row.remove(key) {
        Some(Cell::Json(Value::String(value)) | Cell::Text(value)) => serde_json::from_str(&value)
            .map(Some)
            .map_err(|_| ReportError::Encoding),
        Some(Cell::Json(value)) => serde_json::from_value(value)
            .map(Some)
            .map_err(|_| ReportError::Encoding),
        Some(Cell::Null) | None => Ok(None),
        _ => Err(ReportError::Encoding),
    }
}

fn timestamp(row: &mut Row, key: &str) -> Result<Option<DateTime<Utc>>, ReportError> {
    match row.remove(key) {
        Some(Cell::Text(value)) => DateTime::parse_from_rfc3339(&value)
            .map(|stamp| Some(stamp.with_timezone(&Utc)))
            .map_err(|_| ReportError::Encoding),
        Some(Cell::Null) | None => Ok(None),
        _ => Err(ReportError::Encoding),
    }
}

fn text(row: &mut Row, key: &str) -> Result<String, ReportError> {
    match row.remove(key) {
        Some(Cell::Text(value)) => Ok(value),
        _ => Err(ReportError::Encoding),
    }
}

fn failed(id: Uuid, error: &ReportError) -> FailedReport {
    FailedReport {
        id,
        error: error.to_string(),
    }
}
