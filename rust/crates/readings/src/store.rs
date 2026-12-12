//! The readings schema, bound owner filters, and time-bucket queries.

use std::sync::Arc;

use chrono::{DateTime, NaiveDateTime, Utc};
use molecule_api::data_store::{Comparison, DataStore, Filter, Identifier};
use molecule_api::database::{
    Cell, Database, DatabaseError, ErrorKind, Parameter, ParameterType, Row, SqlDialect,
};
use serde_json::Value;
use uuid::Uuid;

use crate::{
    AggregatedPoint, Granularity, ReadingInput, ReadingPoint, ReadingQuery, ReadingRow,
    parse_timestamp, timestamp,
};

const SCHEMA: &str = "CREATE TABLE IF NOT EXISTS readings (
    id UUID PRIMARY KEY NOT NULL,
    owner_id UUID NOT NULL,
    sensor_id VARCHAR(120) NOT NULL,
    metric VARCHAR(80) NOT NULL,
    value DOUBLE PRECISION NOT NULL,
    unit VARCHAR(40),
    recorded_at TIMESTAMPTZ NOT NULL DEFAULT current_timestamp,
    metadata JSONB
)";
const INDEXES: [&str; 3] = [
    "CREATE INDEX IF NOT EXISTS readings_owner_sensor_metric_index ON readings (owner_id,sensor_id,metric)",
    "CREATE INDEX IF NOT EXISTS readings_recorded_at_index ON readings (recorded_at DESC)",
    "CREATE INDEX IF NOT EXISTS readings_owner_metric_recorded_at_index ON readings (owner_id,metric,recorded_at DESC)",
];
const FILTER: &str =
    "owner_id = $1 AND ($2 IS NULL OR sensor_id = $2) AND ($3 IS NULL OR metric = $3)
    AND ($4 IS NULL OR recorded_at >= $4) AND ($5 IS NULL OR recorded_at <= $5)";

/// SQL time aggregation is selected alongside the already-bonded database.
#[derive(Clone, Copy)]
pub enum AggregationDialect {
    Sqlite,
    Postgres,
}

#[derive(Clone)]
pub struct ReadingStore {
    database: Arc<dyn Database>,
    dialect: AggregationDialect,
    table: Identifier,
}

impl ReadingStore {
    /// Prepare a store using the normal resource schema and selected database bond.
    pub async fn open(
        database: Arc<dyn Database>,
        dialect: AggregationDialect,
    ) -> Result<Self, DatabaseError> {
        let mut tx = database.begin_schema("readings").await?;
        tx.query(SCHEMA, &[]).await?;
        if database.sql_dialect() == SqlDialect::Postgres {
            // Preserve the published schema default for both new tables and existing Rust tables.
            let missing_default = tx
                .query(
                    "SELECT 1 FROM pg_catalog.pg_attribute
                     WHERE attrelid = 'readings'::regclass AND attname = 'id' AND NOT atthasdef",
                    &[],
                )
                .await?;
            if !missing_default.rows.is_empty() {
                tx.query(
                    "ALTER TABLE readings ALTER COLUMN id SET DEFAULT gen_random_uuid()",
                    &[],
                )
                .await?;
            }
        }
        for index in INDEXES {
            tx.query(index, &[]).await?;
        }
        tx.commit().await?;
        Ok(Self {
            database,
            dialect,
            table: name("readings"),
        })
    }

    pub async fn ingest(
        &self,
        user: Uuid,
        input: &ReadingInput,
    ) -> Result<ReadingRow, DatabaseError> {
        let store = DataStore::new(self.database.clone());
        let row = insert(&store, &self.table, user, input).await?;
        Ok(ReadingRow {
            id: row_id(&row, "id")?,
            owner_id: user,
            point: point(&row)?,
            metadata: match row.get("metadata") {
                Some(Cell::Json(Value::Object(metadata))) => Some(metadata.clone()),
                Some(Cell::Text(encoded)) => {
                    Some(serde_json::from_str(encoded).map_err(|_| error(ErrorKind::Decode))?)
                }
                Some(Cell::Null) => None,
                _ => return Err(error(ErrorKind::Decode)),
            },
        })
    }

    /// Persist one bulk payload within a transaction so a failed insert cannot leave a partial batch.
    pub async fn ingest_bulk(
        &self,
        user: Uuid,
        inputs: &[ReadingInput],
    ) -> Result<usize, DatabaseError> {
        if inputs.is_empty() {
            return Ok(0);
        }
        let mut tx = self.database.begin().await?;
        let store = DataStore::in_transaction(tx.as_mut());
        for input in inputs {
            insert(&store, &self.table, user, input).await?;
        }
        tx.commit().await?;
        Ok(inputs.len())
    }

    pub async fn list_raw(
        &self,
        user: Uuid,
        options: &ReadingQuery,
    ) -> Result<Vec<ReadingPoint>, DatabaseError> {
        let mut params = filters(user, options);
        params.push(Parameter::Integer(i64::from(options.limit.unwrap_or(1000))));
        let query = format!(
            "SELECT recorded_at,value,metric,sensor_id,unit FROM readings WHERE {FILTER} ORDER BY recorded_at ASC LIMIT $6"
        );
        let response = self.database.query(&query, &params).await?;
        response.rows.iter().map(point).collect()
    }

    pub async fn list_aggregated(
        &self,
        user: Uuid,
        granularity: Granularity,
        options: &ReadingQuery,
    ) -> Result<Vec<AggregatedPoint>, DatabaseError> {
        let bucket_width = granularity
            .seconds()
            .ok_or_else(|| error(ErrorKind::InvalidParameters))?;
        let mut params = filters(user, options);
        let bucket = match self.dialect {
            AggregationDialect::Sqlite => {
                params.push(Parameter::Integer(bucket_width));
                "epoch - ((epoch % $6 + $6) % $6)"
            }
            AggregationDialect::Postgres => match granularity {
                Granularity::FiveMinutes => {
                    "CAST(EXTRACT(epoch FROM (
                    date_trunc('minute', recorded_at)
                    - (EXTRACT(minute FROM recorded_at)::int % 5) * interval '1 minute'
                )) AS BIGINT)"
                }
                Granularity::Hour => {
                    "CAST(EXTRACT(epoch FROM date_trunc('hour', recorded_at)) AS BIGINT)"
                }
                Granularity::Day => {
                    "CAST(EXTRACT(epoch FROM date_trunc('day', recorded_at)) AS BIGINT)"
                }
                Granularity::Raw => return Err(error(ErrorKind::InvalidParameters)),
            },
        };
        params.push(Parameter::Integer(i64::from(options.limit.unwrap_or(5000))));
        let source = match self.dialect {
            AggregationDialect::Sqlite => "CAST(strftime('%s', recorded_at) AS BIGINT) AS epoch",
            AggregationDialect::Postgres => "recorded_at",
        };
        let limit = params.len();
        let query = format!(
            "WITH filtered AS (SELECT {source}, metric,sensor_id,value FROM readings WHERE {FILTER})
             SELECT {bucket} AS bucket, metric, sensor_id,
                    MIN(value) AS min, MAX(value) AS max, AVG(value) AS avg, SUM(value) AS total, COUNT(*) AS count
             FROM filtered GROUP BY bucket,metric,sensor_id ORDER BY bucket ASC, metric ASC, sensor_id ASC LIMIT ${limit}"
        );
        let response = self.database.query(&query, &params).await?;
        response.rows.iter().map(aggregate).collect()
    }

    pub async fn count(&self, user: Uuid) -> Result<u64, DatabaseError> {
        DataStore::new(self.database.clone())
            .count(
                &self.table,
                &[Filter {
                    column: name("owner_id"),
                    comparison: Comparison::Equal(Parameter::Uuid(user)),
                }],
            )
            .await
    }
}

fn filters(user: Uuid, query: &ReadingQuery) -> Vec<Parameter<'_>> {
    let time = |value: Option<DateTime<Utc>>| {
        value.map_or(
            Parameter::Null(ParameterType::Timestamp),
            Parameter::Timestamp,
        )
    };
    vec![
        Parameter::Uuid(user),
        text(nonempty(query.sensor_id.as_deref())),
        text(nonempty(query.metric.as_deref())),
        time(query.from),
        time(query.to),
    ]
}

async fn insert(
    store: &DataStore<'_>,
    table: &Identifier,
    user: Uuid,
    input: &ReadingInput,
) -> Result<Row, DatabaseError> {
    let time = input
        .recorded_at
        .as_deref()
        .map(parse_timestamp)
        .map(|value| value.ok_or_else(|| error(ErrorKind::InvalidParameters)))
        .transpose()?
        .unwrap_or_else(Utc::now);
    let metadata = input.metadata.clone().map(Value::Object);
    let fields = [
        (name("id"), Parameter::Uuid(Uuid::new_v4())),
        (name("owner_id"), Parameter::Uuid(user)),
        (name("sensor_id"), Parameter::Text(&input.sensor_id)),
        (name("metric"), Parameter::Text(&input.metric)),
        (name("value"), Parameter::Float(input.value)),
        (name("unit"), text(input.unit.as_deref())),
        (name("recorded_at"), Parameter::Timestamp(time)),
        (
            name("metadata"),
            metadata
                .as_ref()
                .map_or(Parameter::Null(ParameterType::Json), Parameter::Json),
        ),
    ];
    store
        .create(table, &fields, &[])
        .await?
        .ok_or_else(|| error(ErrorKind::Decode))
}

fn nonempty(value: Option<&str>) -> Option<&str> {
    value.filter(|value| !value.is_empty())
}

fn text(value: Option<&str>) -> Parameter<'_> {
    value.map_or(Parameter::Null(ParameterType::Text), Parameter::Text)
}

fn name(value: &'static str) -> Identifier {
    Identifier::new(value).expect("fixed SQL identifier")
}

fn error(kind: ErrorKind) -> DatabaseError {
    DatabaseError::new(kind, None, None)
}

fn row_id(row: &Row, key: &str) -> Result<Uuid, DatabaseError> {
    row_text(row, key)?
        .parse()
        .map_err(|_| error(ErrorKind::Decode))
}

fn row_text(row: &Row, key: &str) -> Result<String, DatabaseError> {
    match row.get(key) {
        Some(Cell::Text(value)) => Ok(value.clone()),
        _ => Err(error(ErrorKind::Decode)),
    }
}

fn integer(row: &Row, key: &str) -> Result<i64, DatabaseError> {
    match row.get(key) {
        Some(Cell::Integer(value)) => Ok(*value),
        Some(Cell::Text(value)) => value.parse::<i64>().map_err(|_| error(ErrorKind::Decode)),
        _ => Err(error(ErrorKind::Decode)),
    }
}

fn number(row: &Row, key: &str) -> Result<f64, DatabaseError> {
    let value = match row.get(key) {
        Some(Cell::Float(value)) => *value,
        Some(Cell::Integer(value)) => *value as f64,
        Some(Cell::Text(value)) => value.parse::<f64>().map_err(|_| error(ErrorKind::Decode))?,
        _ => return Err(error(ErrorKind::Decode)),
    };
    if !value.is_finite() {
        return Err(error(ErrorKind::Decode));
    }
    Ok(value)
}

fn point(row: &Row) -> Result<ReadingPoint, DatabaseError> {
    let recorded = row_text(row, "recorded_at")?;
    let time = parse_timestamp(&recorded)
        .or_else(|| {
            NaiveDateTime::parse_from_str(&recorded, "%Y-%m-%d %H:%M:%S%.f")
                .ok()
                .map(|dt| dt.and_utc())
        })
        .ok_or_else(|| error(ErrorKind::Decode))?;
    Ok(ReadingPoint {
        recorded_at: timestamp(time),
        metric: row_text(row, "metric")?,
        sensor_id: row_text(row, "sensor_id")?,
        value: number(row, "value")?,
        unit: match row.get("unit") {
            Some(Cell::Text(value)) => Some(value.clone()),
            Some(Cell::Null) => None,
            _ => return Err(error(ErrorKind::Decode)),
        },
    })
}

fn aggregate(row: &Row) -> Result<AggregatedPoint, DatabaseError> {
    let time = DateTime::from_timestamp(integer(row, "bucket")?, 0)
        .ok_or_else(|| error(ErrorKind::Decode))?;
    Ok(AggregatedPoint {
        bucket_at: timestamp(time),
        metric: row_text(row, "metric")?,
        sensor_id: row_text(row, "sensor_id")?,
        min: number(row, "min")?,
        max: number(row, "max")?,
        avg: number(row, "avg")?,
        sum: number(row, "total")?,
        count: u64::try_from(integer(row, "count")?).map_err(|_| error(ErrorKind::Decode))?,
    })
}
