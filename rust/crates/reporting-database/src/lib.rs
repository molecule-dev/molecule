//! Parameterized aggregate and time-series reporting over SQLite and PostgreSQL.

pub mod cron;
mod export;
pub mod query;
mod schedule;

use std::{num::NonZeroU32, sync::Arc};

use async_trait::async_trait;
use molecule_api::{
    database::{Cell, Database, Row},
    reporting::{
        AggregateQuery, AggregateResult, ExportFormat, ReportError, ReportQuery, ReportRow,
        ReportingProvider, ScheduledReport, TimeSeriesPoint, TimeSeriesQuery, TimeSeriesResult,
    },
};
use serde_json::Value;
use uuid::Uuid;

pub use cron::{cron_matches, parse_cron_field};
pub use schedule::{
    Delivery, DueOptions, DuePredicate, DueRun, FailedReport, ReportDelivery, StoredSchedule,
    is_schedule_due,
};

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Dialect {
    Sqlite,
    Postgres,
}

#[derive(Clone, Debug)]
pub struct Options {
    pub table_prefix: String,
    pub max_rows: NonZeroU32,
}

impl Default for Options {
    fn default() -> Self {
        Self {
            table_prefix: "_reporting_".to_owned(),
            max_rows: NonZeroU32::new(10_000).expect("default limit is positive"),
        }
    }
}

#[derive(Clone)]
pub struct DatabaseReporting {
    database: Arc<dyn Database>,
    dialect: Dialect,
    max_rows: NonZeroU32,
    schedules: String,
}

impl DatabaseReporting {
    pub async fn open(
        database: Arc<dyn Database>,
        dialect: Dialect,
        options: Options,
    ) -> Result<Self, ReportError> {
        let prefix = query::sanitize_identifier(&options.table_prefix);
        if prefix.is_empty() || prefix.len() > 54 {
            return Err(ReportError::InvalidSchedule);
        }
        let schedules = format!("\"{prefix}schedules\"");
        let result = Self {
            database,
            dialect,
            max_rows: options.max_rows,
            schedules,
        };
        result.ensure_schedules().await?;
        Ok(result)
    }

    async fn aggregate_rows(&self, query: &AggregateQuery) -> Result<Vec<ReportRow>, ReportError> {
        let built = query::aggregate(query, self.max_rows)?;
        let result = self.database.query(&built.sql, &built.parameters).await?;
        Ok(result
            .rows
            .into_iter()
            .map(|row| project(row, &built.columns))
            .collect())
    }
}

#[async_trait]
impl ReportingProvider for DatabaseReporting {
    async fn aggregate(&self, query: &AggregateQuery) -> Result<AggregateResult, ReportError> {
        let count = query::aggregate_count(query)?;
        let (rows, result) = tokio::try_join!(self.aggregate_rows(query), async {
            self.database
                .query(&count.sql, &count.parameters)
                .await
                .map_err(ReportError::from)
        })?;
        let total = match result
            .rows
            .into_iter()
            .next()
            .and_then(|mut row| row.remove("total"))
        {
            Some(Cell::Integer(value)) => {
                u64::try_from(value).map_err(|_| ReportError::Encoding)?
            }
            Some(Cell::Text(value)) => value.parse().map_err(|_| ReportError::Encoding)?,
            None => 0,
            _ => return Err(ReportError::Encoding),
        };
        Ok(AggregateResult { rows, total })
    }

    async fn time_series(&self, query: &TimeSeriesQuery) -> Result<TimeSeriesResult, ReportError> {
        let built = query::time_series(query, self.dialect, self.max_rows)?;
        let rows = self
            .database
            .query(&built.sql, &built.parameters)
            .await?
            .rows;
        let points = rows
            .into_iter()
            .map(|mut row| {
                let date = match row.remove("date") {
                    Some(Cell::Text(date)) => date,
                    _ => return Err(ReportError::Encoding),
                };
                let values = built.columns[1..]
                    .iter()
                    .map(|name| {
                        let value = match row.remove(name) {
                            Some(Cell::Float(value)) => value,
                            Some(Cell::Integer(value)) => value as f64,
                            Some(Cell::Text(value)) => {
                                value.parse::<f64>().map_err(|_| ReportError::Encoding)?
                            }
                            Some(Cell::Boolean(value)) => f64::from(u8::from(value)),
                            Some(Cell::Null) | None => 0.0,
                            _ => return Err(ReportError::Encoding),
                        };
                        if !value.is_finite() {
                            return Err(ReportError::Encoding);
                        }
                        Ok((name.clone(), value))
                    })
                    .collect::<Result<_, _>>()?;
                Ok(TimeSeriesPoint { date, values })
            })
            .collect::<Result<_, _>>()?;
        Ok(TimeSeriesResult {
            points,
            interval: query.interval,
        })
    }

    async fn export(
        &self,
        query: &ReportQuery,
        format: ExportFormat,
    ) -> Result<Vec<u8>, ReportError> {
        let rows = match query {
            ReportQuery::Aggregate(query) => self.aggregate_rows(query).await?,
            ReportQuery::TimeSeries(query) => self
                .time_series(query)
                .await?
                .points
                .into_iter()
                .map(|point| {
                    std::iter::once(("date".to_owned(), Value::String(point.date)))
                        .chain(
                            point
                                .values
                                .into_iter()
                                .map(|(key, value)| (key, number_to_json(value))),
                        )
                        .collect::<ReportRow>()
                })
                .collect(),
        };
        export::encode(&rows, format)
    }

    async fn schedule(&self, report: ScheduledReport) -> Result<Uuid, ReportError> {
        self.store_schedule(report).await
    }

    async fn cancel_schedule(&self, id: Uuid) -> Result<(), ReportError> {
        self.remove_schedule(id).await
    }
}

fn project(mut row: Row, columns: &[String]) -> ReportRow {
    columns
        .iter()
        .map(|name| (name.clone(), row.remove(name).map_or(Value::Null, to_json)))
        .collect()
}

fn number_to_json(value: f64) -> Value {
    const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;
    if value.fract() == 0.0 && (-MAX_SAFE_INTEGER..=MAX_SAFE_INTEGER).contains(&value) {
        Value::from(value as i64)
    } else {
        Value::from(value)
    }
}

fn to_json(value: Cell) -> Value {
    match value {
        Cell::Null => Value::Null,
        Cell::Boolean(value) => value.into(),
        Cell::Integer(value) => value.into(),
        Cell::Float(value) => value.into(),
        Cell::Text(value) => value.into(),
        Cell::Bytes(value) => value.into(),
        Cell::Json(value) => value,
    }
}
