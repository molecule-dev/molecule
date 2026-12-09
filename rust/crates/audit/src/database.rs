use std::sync::Arc;

use async_trait::async_trait;
use chrono::{DateTime, NaiveDateTime, Utc};
use molecule_api::{
    audit::{
        AuditEntry, AuditError, AuditProvider, AuditQuery, AuditRecord, ExportFormat,
        PaginatedResult,
    },
    bond::Registry,
    data_store::{Comparison, DataStore, Filter, Identifier, Order, Page},
    database::{Cell, DATABASE, Database, DatabaseError, Parameter, ParameterType, Row},
};
use uuid::Uuid;

use crate::{Pagination, export, filtered, make_record};

const SCHEMA: &str = include_str!("../schema/audit_log.sql");
const DEFAULT_TABLE: &str = "audit_log";

pub struct DatabaseAudit {
    database: Arc<dyn Database>,
    table: Identifier,
}

impl DatabaseAudit {
    /// Resolve the application's database and select an existing audit table.
    pub fn from_registry(registry: &Registry, table: Option<&str>) -> Result<Self, AuditError> {
        let database = registry
            .require(DATABASE)
            .map_err(|_| AuditError::Unavailable)?;
        Self::with_table(database, table.unwrap_or(DEFAULT_TABLE))
    }

    /// Install the standard schema on the application's bonded database.
    pub async fn open(database: Arc<dyn Database>) -> Result<Self, AuditError> {
        let mut transaction = database.begin().await.map_err(unavailable)?;
        for statement in SCHEMA
            .split(';')
            .map(str::trim)
            .filter(|sql| !sql.is_empty())
        {
            transaction
                .query(statement, &[])
                .await
                .map_err(unavailable)?;
        }
        transaction.commit().await.map_err(unavailable)?;
        Self::with_table(database, DEFAULT_TABLE)
    }

    /// Use an existing application-managed table with the standard columns.
    pub fn with_table(database: Arc<dyn Database>, table: &str) -> Result<Self, AuditError> {
        Ok(Self {
            database,
            table: Identifier::new(table).map_err(|_| AuditError::InvalidOptions)?,
        })
    }
}

#[async_trait]
impl AuditProvider for DatabaseAudit {
    async fn log(&self, entry: AuditEntry) -> Result<(), AuditError> {
        let record = make_record(entry);
        let details = record.entry.details.as_ref().map(|details| {
            serde_json::to_string(details).expect("JSON values can always be serialized")
        });
        let values = [
            (
                column("id"),
                Parameter::Uuid(Uuid::parse_str(&record.id).expect("new record UUID")),
            ),
            (column("actor"), Parameter::Text(&record.entry.actor)),
            (column("action"), Parameter::Text(&record.entry.action)),
            (column("resource"), Parameter::Text(&record.entry.resource)),
            (
                column("resource_id"),
                optional_text(record.entry.resource_id.as_deref()),
            ),
            (column("details"), optional_text(details.as_deref())),
            (column("ip"), optional_text(record.entry.ip.as_deref())),
            (
                column("user_agent"),
                optional_text(record.entry.user_agent.as_deref()),
            ),
            (column("timestamp"), Parameter::Timestamp(record.timestamp)),
        ];
        DataStore::new(self.database.clone())
            .create(&self.table, &values, &[])
            .await
            .map_err(unavailable)?;
        Ok(())
    }

    async fn query(&self, query: AuditQuery) -> Result<PaginatedResult<AuditRecord>, AuditError> {
        let page = Pagination::from(&query);
        let offset = u32::try_from(page.offset()).map_err(|_| AuditError::InvalidOptions)?;
        let db = DataStore::new(self.database.clone());
        let filters = filters(&query);
        let order = ordering();
        let (rows, total) = db
            .find_many_with_count(
                &self.table,
                &filters,
                &order,
                Page {
                    limit: page.per_page,
                    offset,
                },
            )
            .await
            .map_err(unavailable)?;
        Ok(page.result(records(rows)?, total))
    }

    async fn export(&self, query: AuditQuery, format: ExportFormat) -> Result<Vec<u8>, AuditError> {
        let rows = DataStore::new(self.database.clone())
            .find_all(&self.table, &filters(&query), &ordering())
            .await
            .map_err(unavailable)?;
        export(&records(rows)?, format)
    }
}

fn filters(query: &AuditQuery) -> Vec<Filter<'_>> {
    let mut filters = Vec::with_capacity(6);
    for (name, value) in [
        ("actor", &query.actor),
        ("action", &query.action),
        ("resource", &query.resource),
        ("resource_id", &query.resource_id),
    ] {
        if let Some(value) = filtered(value.as_deref()) {
            filters.push(Filter {
                column: column(name),
                comparison: Comparison::Equal(Parameter::Text(value)),
            });
        }
    }
    if let Some(start) = query.start_date {
        filters.push(Filter {
            column: column("timestamp"),
            comparison: Comparison::AtLeast(Parameter::Timestamp(start)),
        });
    }
    if let Some(end) = query.end_date {
        filters.push(Filter {
            column: column("timestamp"),
            comparison: Comparison::AtMost(Parameter::Timestamp(end)),
        });
    }
    filters
}

fn ordering() -> [Order; 2] {
    [
        Order {
            column: column("timestamp"),
            descending: true,
        },
        Order {
            column: column("id"),
            descending: false,
        },
    ]
}

fn records(rows: Vec<Row>) -> Result<Vec<AuditRecord>, AuditError> {
    rows.into_iter().map(record).collect()
}

fn record(mut row: Row) -> Result<AuditRecord, AuditError> {
    let timestamp = required(&mut row, "timestamp")?;
    let timestamp = DateTime::parse_from_rfc3339(&timestamp)
        .map(|value| value.with_timezone(&Utc))
        .or_else(|_| {
            NaiveDateTime::parse_from_str(&timestamp, "%Y-%m-%d %H:%M:%S%.f")
                .map(|value| value.and_utc())
        })
        .map_err(|_| AuditError::CorruptRecord)?;
    let details = field(&mut row, "details")?
        .map(|value| serde_json::from_str(&value))
        .transpose()
        .map_err(|_| AuditError::CorruptRecord)?;
    Ok(AuditRecord {
        id: required(&mut row, "id")?,
        timestamp,
        entry: AuditEntry {
            actor: required(&mut row, "actor")?,
            action: required(&mut row, "action")?,
            resource: required(&mut row, "resource")?,
            resource_id: field(&mut row, "resource_id")?,
            details,
            ip: field(&mut row, "ip")?,
            user_agent: field(&mut row, "user_agent")?,
        },
    })
}

fn required(row: &mut Row, key: &str) -> Result<String, AuditError> {
    field(row, key)?.ok_or(AuditError::CorruptRecord)
}

fn field(row: &mut Row, key: &str) -> Result<Option<String>, AuditError> {
    match row.remove(key) {
        Some(Cell::Text(value)) => Ok(Some(value)),
        Some(Cell::Null) => Ok(None),
        _ => Err(AuditError::CorruptRecord),
    }
}

fn column(name: &str) -> Identifier {
    Identifier::new(name).expect("audit columns are static identifiers")
}

fn optional_text(value: Option<&str>) -> Parameter<'_> {
    value.map_or(Parameter::Null(ParameterType::Text), Parameter::Text)
}

fn unavailable(_: DatabaseError) -> AuditError {
    AuditError::Unavailable
}
