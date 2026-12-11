//! Competition ranking over UTC windows and optional scope partitions.

use std::collections::HashMap;
use std::fmt;
use std::sync::Arc;

use chrono::{DateTime, Datelike, Days, Months, TimeDelta, Utc};
use molecule_api::bond::Registry;
use molecule_api::data_store::{Comparison, DataStore, Filter, Identifier, Order};
use molecule_api::database::{
    Cell, DATABASE, Database, DatabaseError, ErrorKind, Parameter, ParameterType, Row, SqlDialect,
    with_transaction,
};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

const TABLE: &str = "leaderboard_events";
const ROLLUPS: &str = "leaderboard_rollups";
const ROLLUP_LOCK: &str = "leaderboard_rollup_lock";
const SCHEMA: &str = include_str!(
    "../../../../packages/api/utilities/leaderboard/src/__setup__/leaderboard_events.sql"
);
const MYSQL_SCHEMA: &str = include_str!("leaderboard.mysql.sql");

/// Built-in calendar windows in UTC.
#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum NamedWindow {
    Daily,
    Weekly,
    Monthly,
    AllTime,
}

/// A named period or a custom half-open interval.
#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(untagged)]
pub enum Window {
    Named(NamedWindow),
    Custom {
        start: DateTime<Utc>,
        end: DateTime<Utc>,
    },
}

/// Inclusive start and exclusive end. The absence of either edge leaves it unbounded.
#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct ResolvedWindow {
    pub start: Option<DateTime<Utc>>,
    pub end: Option<DateTime<Utc>>,
}

impl ResolvedWindow {
    pub fn contains(self, timestamp: DateTime<Utc>) -> bool {
        self.start.is_none_or(|start| timestamp >= start)
            && self.end.is_none_or(|end| timestamp < end)
    }
}

/// Resolve the containing day, ISO week or month against a reference instant.
pub fn resolve_window(
    window: Window,
    now: DateTime<Utc>,
) -> Result<ResolvedWindow, LeaderboardError> {
    let day = now.date_naive();
    let (start, end) = match window {
        Window::Custom { start, end } if start < end => {
            return Ok(ResolvedWindow {
                start: Some(start),
                end: Some(end),
            });
        }
        Window::Custom { .. } => return Err(LeaderboardError::InvalidWindow),
        Window::Named(NamedWindow::AllTime) => {
            return Ok(ResolvedWindow {
                start: None,
                end: None,
            });
        }
        Window::Named(NamedWindow::Daily) => (day, day.checked_add_days(Days::new(1))),
        Window::Named(NamedWindow::Weekly) => {
            let start = day
                .checked_sub_days(Days::new(u64::from(day.weekday().num_days_from_monday())))
                .ok_or(LeaderboardError::InvalidWindow)?;
            (start, start.checked_add_days(Days::new(7)))
        }
        Window::Named(NamedWindow::Monthly) => {
            let start = day.with_day(1).ok_or(LeaderboardError::InvalidWindow)?;
            (start, start.checked_add_months(Months::new(1)))
        }
    };
    let start = start
        .and_hms_opt(0, 0, 0)
        .ok_or(LeaderboardError::InvalidWindow)?
        .and_utc();
    let end = end
        .and_then(|date| date.and_hms_opt(0, 0, 0))
        .ok_or(LeaderboardError::InvalidWindow)?
        .and_utc();
    Ok(ResolvedWindow {
        start: Some(start),
        end: Some(end),
    })
}

/// Score aggregation for one user's eligible events.
#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Aggregation {
    #[default]
    Sum,
    Max,
    Count,
    Latest,
}

/// Tie ordering within one shared competition rank.
#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum TieBreak {
    #[default]
    None,
    Earliest,
    UserId,
}

/// Scope, calendar window and page for one metric.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Options {
    pub metric: String,
    pub window: Window,
    pub scope_key: Option<String>,
    #[serde(default)]
    pub tie_break: TieBreak,
    pub limit: Option<usize>,
    #[serde(default)]
    pub offset: usize,
    pub now: Option<DateTime<Utc>>,
}

/// An event for the pure ranking engine. Store-backed events use canonical UUIDs.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Event {
    #[serde(rename = "user_id")]
    pub user_id: String,
    pub value: f64,
    pub when: DateTime<Utc>,
    pub scope_key: Option<String>,
}

/// One globally ranked entry before or after pagination.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct Entry {
    pub user_id: String,
    pub rank: usize,
    pub score: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tied: Option<bool>,
}

/// Validation and persistence errors for this utility.
#[derive(Debug)]
pub enum LeaderboardError {
    InvalidWindow,
    InvalidScore,
    Database(DatabaseError),
}

impl From<DatabaseError> for LeaderboardError {
    fn from(error: DatabaseError) -> Self {
        Self::Database(error)
    }
}

impl fmt::Display for LeaderboardError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidWindow => {
                formatter.write_str("leaderboard window end must be after its valid start")
            }
            Self::InvalidScore => formatter.write_str("leaderboard score must be finite"),
            Self::Database(error) => fmt::Display::fmt(error, formatter),
        }
    }
}

impl std::error::Error for LeaderboardError {}

struct Bucket<'a> {
    user_id: &'a str,
    score: f64,
    earliest: DateTime<Utc>,
    latest: DateTime<Utc>,
}

/// Rank all eligible events, mark tied ranks, and then apply the page.
pub fn compute(
    events: &[Event],
    options: &Options,
    aggregation: Aggregation,
) -> Result<Vec<Entry>, LeaderboardError> {
    let window = resolve_window(options.window, options.now.unwrap_or_else(Utc::now))?;
    rank(events, options, aggregation, window)
}

fn rank(
    events: &[Event],
    options: &Options,
    aggregation: Aggregation,
    window: ResolvedWindow,
) -> Result<Vec<Entry>, LeaderboardError> {
    let mut positions = HashMap::new();
    let mut buckets: Vec<Bucket<'_>> = Vec::new();
    for event in events
        .iter()
        .filter(|event| event.scope_key == options.scope_key && window.contains(event.when))
    {
        if !event.value.is_finite() {
            return Err(LeaderboardError::InvalidScore);
        }
        let next = buckets.len();
        let index = *positions.entry(event.user_id.as_str()).or_insert(next);
        if let Some(bucket) = buckets.get_mut(index) {
            bucket.earliest = bucket.earliest.min(event.when);
            bucket.score = match aggregation {
                Aggregation::Sum => bucket.score + event.value,
                Aggregation::Max => bucket.score.max(event.value),
                Aggregation::Count => bucket.score + 1.0,
                Aggregation::Latest if event.when >= bucket.latest => event.value,
                Aggregation::Latest => bucket.score,
            };
            if !bucket.score.is_finite() {
                return Err(LeaderboardError::InvalidScore);
            }
            bucket.latest = bucket.latest.max(event.when);
        } else {
            buckets.push(Bucket {
                user_id: &event.user_id,
                score: if aggregation == Aggregation::Count {
                    1.0
                } else {
                    event.value
                },
                earliest: event.when,
                latest: event.when,
            });
        }
    }
    buckets.sort_by(|first, second| {
        second
            .score
            .partial_cmp(&first.score)
            .expect("scores are finite")
            .then_with(|| match options.tie_break {
                TieBreak::None => std::cmp::Ordering::Equal,
                TieBreak::Earliest => first.earliest.cmp(&second.earliest),
                TieBreak::UserId => first
                    .user_id
                    .encode_utf16()
                    .cmp(second.user_id.encode_utf16()),
            })
    });
    let mut place = 1;
    let mut entries = Vec::with_capacity(buckets.len());
    for (index, bucket) in buckets.iter().enumerate() {
        let tied_previous = index > 0 && buckets[index - 1].score == bucket.score;
        if !tied_previous {
            place = index + 1;
        }
        let tied_next = buckets
            .get(index + 1)
            .is_some_and(|next| next.score == bucket.score);
        entries.push(Entry {
            user_id: bucket.user_id.to_owned(),
            rank: place,
            score: bucket.score,
            tied: (tied_previous || tied_next).then_some(true),
        });
    }
    Ok(entries
        .into_iter()
        .skip(options.offset)
        .take(options.limit.unwrap_or(usize::MAX))
        .collect())
}

/// Persistent metric events and scoped leaderboard queries using the application's DataStore.
pub struct Leaderboard {
    database: Arc<dyn Database>,
    data: DataStore<'static>,
}

impl Leaderboard {
    /// Open a leaderboard on the database bonded to this application.
    pub async fn from_registry(registry: &Registry) -> Result<Self, DatabaseError> {
        let database = registry.require(DATABASE).map_err(|source| {
            DatabaseError::new(ErrorKind::InvalidParameters, None, Some(Box::new(source)))
        })?;
        Self::open(database).await
    }

    /// Open the leaderboard tables for the selected database dialect.
    pub async fn open(database: Arc<dyn Database>) -> Result<Self, DatabaseError> {
        let (schema, seed_lock) = match database.sql_dialect() {
            SqlDialect::Mysql => (
                MYSQL_SCHEMA,
                "INSERT INTO leaderboard_rollup_lock (id) VALUES (1) ON DUPLICATE KEY UPDATE id = 1",
            ),
            SqlDialect::Postgres | SqlDialect::Sqlite | SqlDialect::DuckDb => (
                SCHEMA,
                "INSERT INTO leaderboard_rollup_lock (id) VALUES (1) ON CONFLICT (id) DO NOTHING",
            ),
        };
        let schema = schema
            .lines()
            .filter(|line| !line.trim_start().starts_with("--"))
            .collect::<Vec<_>>()
            .join("\n");
        for statement in schema
            .split(';')
            .map(str::trim)
            .filter(|statement| !statement.is_empty())
        {
            database.query(statement, &[]).await?;
        }
        database.query("CREATE TABLE IF NOT EXISTS leaderboard_rollup_lock (id INT PRIMARY KEY NOT NULL CHECK (id = 1))", &[]).await?;
        database.query(seed_lock, &[]).await?;
        Ok(Self {
            data: DataStore::new(database.clone()),
            database,
        })
    }

    /// Persist one score contribution. Each call creates a new event.
    pub async fn record_metric(
        &self,
        user: Uuid,
        metric: &str,
        value: f64,
        when: DateTime<Utc>,
        scope: Option<&str>,
    ) -> Result<(), LeaderboardError> {
        if !value.is_finite() {
            return Err(LeaderboardError::InvalidScore);
        }
        self.data
            .create(
                &name(TABLE),
                &[
                    (name("id"), Parameter::Uuid(Uuid::new_v4())),
                    (name("user_id"), Parameter::Uuid(user)),
                    (name("metric"), Parameter::Text(metric)),
                    (name("value"), Parameter::Float(value)),
                    (
                        name("scope_key"),
                        scope.map_or(Parameter::Null(ParameterType::Text), Parameter::Text),
                    ),
                    (name("occurred_at"), Parameter::Timestamp(when)),
                    (name("createdAt"), Parameter::Timestamp(Utc::now())),
                ],
                &[],
            )
            .await?
            .ok_or_else(decode_error)?;
        Ok(())
    }

    /// Query the metric, explicit scope, and calendar bounds before ranking the events.
    pub async fn get(
        &self,
        options: &Options,
        aggregation: Aggregation,
    ) -> Result<Vec<Entry>, LeaderboardError> {
        let window = resolve_window(options.window, options.now.unwrap_or_else(Utc::now))?;
        get_entries(&self.data, options, aggregation, window).await
    }

    /// Recompute and atomically replace an entire rollup, ignoring the query page.
    pub async fn rollup(
        &self,
        mut options: Options,
        aggregation: Aggregation,
    ) -> Result<Vec<Entry>, LeaderboardError> {
        options.limit = None;
        options.offset = 0;
        let window = resolve_window(options.window, options.now.unwrap_or_else(Utc::now))?;
        let mysql = self.database.sql_dialect() == SqlDialect::Mysql;
        let (unbounded_start, unbounded_end) = if mysql {
            // Existing MySQL migrations use TIMESTAMP, whose range excludes the Unix epoch.
            (
                DateTime::from_timestamp(1, 0).expect("valid MySQL timestamp"),
                DateTime::from_timestamp(i64::from(i32::MAX), 0).expect("valid MySQL timestamp"),
            )
        } else {
            (DateTime::UNIX_EPOCH, DateTime::<Utc>::MAX_UTC)
        };
        let window_start = Parameter::Timestamp(window.start.unwrap_or(unbounded_start));
        let window_end = Parameter::Timestamp(window.end.unwrap_or(unbounded_end));
        let kind = match options.window {
            Window::Custom { .. } => "custom",
            Window::Named(NamedWindow::Daily) => "daily",
            Window::Named(NamedWindow::Weekly) => "weekly",
            Window::Named(NamedWindow::Monthly) => "monthly",
            Window::Named(NamedWindow::AllTime) => "all-time",
        };
        with_transaction(self.database.as_ref(), |transaction| {
            Box::pin(async move {
                let locked = if mysql {
                    // MySQL can report zero changed rows for a no-op UPDATE.
                    transaction
                        .query(
                            "SELECT id FROM leaderboard_rollup_lock WHERE id = 1 FOR UPDATE",
                            &[],
                        )
                        .await?
                        .rows
                        .len()
                        == 1
                } else {
                    let lock_id = Parameter::Integer(1);
                    DataStore::in_transaction(transaction)
                        .update_count(
                            &name(ROLLUP_LOCK),
                            &[filter("id", Comparison::Equal(lock_id))],
                            &[(name("id"), lock_id)],
                        )
                        .await?
                        == 1
                };
                if !locked {
                    return Err(decode_error().into());
                }
                let store = DataStore::in_transaction(transaction);
                let entries = get_entries(&store, &options, aggregation, window).await?;
                let scope = options.scope_key.as_deref();
                let fields = [
                    filter(
                        "metric",
                        Comparison::Equal(Parameter::Text(&options.metric)),
                    ),
                    filter("window_kind", Comparison::Equal(Parameter::Text(kind))),
                    filter("window_start", Comparison::Equal(window_start)),
                    filter("scope_key", scope_comparison(scope)),
                ];
                let table = name(ROLLUPS);
                store.delete_count(&table, &fields).await?;
                for entry in &entries {
                    let user_id = Uuid::parse_str(&entry.user_id).map_err(|_| decode_error())?;
                    let rank = i32::try_from(entry.rank).map_err(|_| decode_error())?;
                    store
                        .create(
                            &table,
                            &[
                                (name("id"), Parameter::Uuid(Uuid::new_v4())),
                                (name("metric"), Parameter::Text(&options.metric)),
                                (name("window_kind"), Parameter::Text(kind)),
                                (name("window_start"), window_start),
                                (name("window_end"), window_end),
                                (
                                    name("scope_key"),
                                    scope.map_or(
                                        Parameter::Null(ParameterType::Text),
                                        Parameter::Text,
                                    ),
                                ),
                                (name("user_id"), Parameter::Uuid(user_id)),
                                (name("score"), Parameter::Float(entry.score)),
                                (name("rank"), Parameter::Integer(i64::from(rank))),
                            ],
                            &[],
                        )
                        .await?
                        .ok_or_else(decode_error)?;
                }
                Ok(entries)
            })
        })
        .await
    }

    /// Remove events for a metric, optionally limited to a specific scope or the unscoped board.
    pub async fn delete_events(
        &self,
        metric: &str,
        scope: EventScope<'_>,
    ) -> Result<(), LeaderboardError> {
        let mut filters = vec![filter("metric", Comparison::Equal(Parameter::Text(metric)))];
        match scope {
            EventScope::All => {}
            EventScope::Unscoped => filters.push(filter("scope_key", Comparison::IsNull)),
            EventScope::Named(scope) => filters.push(filter(
                "scope_key",
                Comparison::Equal(Parameter::Text(scope)),
            )),
        }
        self.data.delete_count(&name(TABLE), &filters).await?;
        Ok(())
    }
}

async fn get_entries(
    store: &DataStore<'_>,
    options: &Options,
    aggregation: Aggregation,
    window: ResolvedWindow,
) -> Result<Vec<Entry>, LeaderboardError> {
    let mut filters = vec![
        filter(
            "metric",
            Comparison::Equal(Parameter::Text(&options.metric)),
        ),
        filter("scope_key", scope_comparison(options.scope_key.as_deref())),
    ];
    if let Some(start) = window.start {
        // SQLite's SQL timestamp default uses a space where Rust writes `T`. Include the whole
        // first UTC day in the database query, then apply the exact start after decoding.
        let lower_bound = start
            .date_naive()
            .and_hms_opt(0, 0, 0)
            .expect("midnight is valid")
            .and_utc()
            .checked_sub_signed(TimeDelta::milliseconds(1))
            .unwrap_or(start);
        filters.push(filter(
            "occurred_at",
            Comparison::AtLeast(Parameter::Timestamp(lower_bound)),
        ));
    }
    if let Some(end) = window.end {
        filters.push(filter(
            "occurred_at",
            Comparison::LessThan(Parameter::Timestamp(end)),
        ));
    }
    let order = [
        Order {
            column: name("occurred_at"),
            descending: false,
        },
        Order {
            column: name("createdAt"),
            descending: false,
        },
        Order {
            column: name("id"),
            descending: false,
        },
    ];
    let events = store
        .find_all(&name(TABLE), &filters, &order)
        .await?
        .into_iter()
        .map(event)
        .collect::<Result<Vec<_>, _>>()?;
    rank(&events, options, aggregation, window)
}

fn scope_comparison(scope: Option<&str>) -> Comparison<'_> {
    scope.map_or(Comparison::IsNull, |value| {
        Comparison::Equal(Parameter::Text(value))
    })
}

/// Scope of a trusted metric deletion.
pub enum EventScope<'a> {
    All,
    Unscoped,
    Named(&'a str),
}

fn name(value: &'static str) -> Identifier {
    Identifier::new(value).expect("fixed leaderboard identifier")
}

fn filter<'a>(key: &'static str, comparison: Comparison<'a>) -> Filter<'a> {
    Filter {
        column: name(key),
        comparison,
    }
}

fn decode_error() -> DatabaseError {
    DatabaseError::new(ErrorKind::Decode, None, None)
}

fn event(mut row: Row) -> Result<Event, DatabaseError> {
    let Some(Cell::Text(user_id)) = row.remove("user_id") else {
        return Err(decode_error());
    };
    let value = match row.remove("value") {
        Some(Cell::Float(value)) => value,
        Some(Cell::Integer(value)) => value as f64,
        _ => return Err(decode_error()),
    };
    let Some(Cell::Text(timestamp)) = row.remove("occurred_at") else {
        return Err(decode_error());
    };
    let when = DateTime::parse_from_rfc3339(&timestamp)
        .map(|timestamp| timestamp.to_utc())
        .or_else(|_| {
            chrono::NaiveDateTime::parse_from_str(&timestamp, "%Y-%m-%d %H:%M:%S%.f")
                .map(|timestamp| timestamp.and_utc())
        })
        .map_err(|_| decode_error())?;
    let scope_key = match row.remove("scope_key") {
        Some(Cell::Text(scope)) => Some(scope),
        Some(Cell::Null) => None,
        _ => return Err(decode_error()),
    };
    Ok(Event {
        user_id,
        value,
        when,
        scope_key,
    })
}
