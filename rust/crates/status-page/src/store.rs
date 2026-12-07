use std::{num::NonZeroU32, sync::Arc};

use chrono::{DateTime, NaiveDateTime, SecondsFormat, Utc};
use molecule_api::data_store::{Comparison, DataStore, Filter, Identifier, Order, Page};
use molecule_api::database::{
    Cell, Database, DatabaseError, ErrorKind, Parameter, ParameterType, Row,
};
use serde_json::{Map, Value, json};
use uuid::Uuid;

use crate::{IncidentInput, IncidentPatch, ServiceInput, ServicePatch};

const SCHEMA: [&str; 4] = [
    include_str!("../schema/services.sql"),
    include_str!("../schema/checks.sql"),
    include_str!("../schema/incidents.sql"),
    include_str!("../schema/uptimeWindows.sql"),
];

type Record = Map<String, Value>;

#[derive(Clone)]
pub struct StatusStore {
    database: Arc<dyn Database>,
}

impl StatusStore {
    pub async fn open(database: Arc<dyn Database>) -> Result<Self, DatabaseError> {
        let mut migration = database.begin().await?;
        for statement in SCHEMA
            .into_iter()
            .flat_map(|sql| sql.split(';'))
            .map(str::trim)
            .filter(|sql| !sql.is_empty())
        {
            migration.query(statement, &[]).await?;
        }
        migration.commit().await?;
        Ok(Self { database })
    }

    fn data(&self) -> DataStore<'static> {
        DataStore::new(self.database.clone())
    }

    pub async fn services(&self, enabled_only: bool) -> Result<Vec<Record>, DatabaseError> {
        let enabled = [equal("enabled", Parameter::Boolean(true))];
        let filters = if enabled_only {
            enabled.as_slice()
        } else {
            &[]
        };
        let services = self
            .data()
            .find_all(&identifier("services"), filters, &[ordered("name", false)])
            .await?;
        let mut output = Vec::with_capacity(services.len());
        for service in services {
            let id = row_id(&service)?;
            let latest = self.checks(id, NonZeroU32::MIN).await?.into_iter().next();
            let mut service = record(service)?;
            service.insert(
                "latestCheck".to_owned(),
                latest.map_or(Value::Null, Value::Object),
            );
            output.push(service);
        }
        Ok(output)
    }

    pub async fn service(&self, id: Uuid) -> Result<Option<Record>, DatabaseError> {
        let Some(service) = self
            .data()
            .find_by_id(&identifier("services"), Parameter::Uuid(id))
            .await?
        else {
            return Ok(None);
        };
        let mut service = record(service)?;
        service.insert(
            "recentChecks".to_owned(),
            json!(
                self.checks(id, NonZeroU32::new(50).expect("fixed positive limit"))
                    .await?
            ),
        );
        Ok(Some(service))
    }

    async fn checks(&self, id: Uuid, limit: NonZeroU32) -> Result<Vec<Record>, DatabaseError> {
        self.data()
            .find_many(
                &identifier("checks"),
                &[equal("serviceId", Parameter::Uuid(id))],
                &[ordered("checkedAt", true)],
                Page { limit, offset: 0 },
            )
            .await?
            .into_iter()
            .map(record)
            .collect()
    }

    pub async fn incidents(
        &self,
        status: Option<&str>,
        page: Page,
    ) -> Result<Vec<Record>, DatabaseError> {
        let status = status
            .filter(|status| !status.is_empty())
            .map(|status| equal("status", Parameter::Text(status)));
        self.data()
            .find_many(
                &identifier("incidents"),
                status.as_slice(),
                &[ordered("startedAt", true)],
                page,
            )
            .await?
            .into_iter()
            .map(record)
            .collect()
    }

    pub async fn uptime(&self, service: Option<Uuid>) -> Result<Vec<Record>, DatabaseError> {
        let filter = service.map(|id| equal("serviceId", Parameter::Uuid(id)));
        self.data()
            .find_all(
                &identifier("uptimeWindows"),
                filter.as_slice(),
                &[ordered("serviceId", false)],
            )
            .await?
            .into_iter()
            .map(record)
            .collect()
    }

    pub async fn create_service(&self, input: &ServiceInput) -> Result<Record, DatabaseError> {
        self.create(
            "services",
            &[
                field("name", Parameter::Text(&input.name)),
                field("url", Parameter::Text(&input.url)),
                field("method", Parameter::Text(input.method.as_str())),
                field(
                    "expectedStatus",
                    Parameter::Integer(i64::from(input.expected_status)),
                ),
                field("timeoutMs", Parameter::Integer(i64::from(input.timeout_ms))),
                field(
                    "intervalMs",
                    Parameter::Integer(i64::from(input.interval_ms)),
                ),
                field(
                    "groupName",
                    input
                        .group_name
                        .as_deref()
                        .map_or(Parameter::Null(ParameterType::Text), Parameter::Text),
                ),
                field("enabled", Parameter::Boolean(input.enabled)),
            ],
        )
        .await
    }

    pub async fn update_service(
        &self,
        id: Uuid,
        input: &ServicePatch,
    ) -> Result<Option<Record>, DatabaseError> {
        self.update(
            "services",
            id,
            [
                ("name", input.name.as_deref().map(Parameter::Text)),
                ("url", input.url.as_deref().map(Parameter::Text)),
                (
                    "method",
                    input.method.map(|value| Parameter::Text(value.as_str())),
                ),
                (
                    "expectedStatus",
                    input
                        .expected_status
                        .map(|value| Parameter::Integer(i64::from(value))),
                ),
                (
                    "timeoutMs",
                    input
                        .timeout_ms
                        .map(|value| Parameter::Integer(i64::from(value))),
                ),
                (
                    "intervalMs",
                    input
                        .interval_ms
                        .map(|value| Parameter::Integer(i64::from(value))),
                ),
                (
                    "groupName",
                    input.group_name.as_deref().map(Parameter::Text),
                ),
                ("enabled", input.enabled.map(Parameter::Boolean)),
            ],
        )
        .await
    }

    pub async fn delete_service(&self, id: Uuid) -> Result<bool, DatabaseError> {
        self.data()
            .delete_by_id(&identifier("services"), Parameter::Uuid(id))
            .await
            .map(|row| row.is_some())
    }

    pub async fn create_incident(&self, input: &IncidentInput) -> Result<Record, DatabaseError> {
        self.create(
            "incidents",
            &[
                field("serviceId", Parameter::Uuid(input.service_id)),
                field("title", Parameter::Text(&input.title)),
                field(
                    "description",
                    input
                        .description
                        .as_deref()
                        .map_or(Parameter::Null(ParameterType::Text), Parameter::Text),
                ),
                field("severity", Parameter::Text(input.severity.as_str())),
                field("status", Parameter::Text(input.status.as_str())),
                field("autoDetected", Parameter::Boolean(input.auto_detected)),
                field("startedAt", Parameter::Timestamp(input.started_at)),
            ],
        )
        .await
    }

    pub async fn update_incident(
        &self,
        id: Uuid,
        input: &IncidentPatch,
    ) -> Result<Option<Record>, DatabaseError> {
        self.update(
            "incidents",
            id,
            [
                ("title", input.title.as_deref().map(Parameter::Text)),
                (
                    "description",
                    input.description.as_deref().map(Parameter::Text),
                ),
                (
                    "severity",
                    input.severity.map(|value| Parameter::Text(value.as_str())),
                ),
                (
                    "status",
                    input.status.map(|value| Parameter::Text(value.as_str())),
                ),
                ("resolvedAt", input.resolved_at.map(Parameter::Timestamp)),
            ],
        )
        .await
    }

    pub(crate) async fn exists(&self, table: &str, id: Uuid) -> Result<bool, DatabaseError> {
        self.data()
            .find_by_id(&identifier(table), Parameter::Uuid(id))
            .await
            .map(|row| row.is_some())
    }

    async fn create(
        &self,
        table: &str,
        fields: &[(Identifier, Parameter<'_>)],
    ) -> Result<Record, DatabaseError> {
        let now = Utc::now();
        let mut values = vec![
            field("id", Parameter::Uuid(Uuid::new_v4())),
            field("createdAt", Parameter::Timestamp(now)),
            field("updatedAt", Parameter::Timestamp(now)),
        ];
        values.extend_from_slice(fields);
        let row = self
            .data()
            .create(&identifier(table), &values, &[])
            .await?
            .ok_or_else(decode_error)?;
        record(row)
    }

    async fn update<'a>(
        &self,
        table: &str,
        id: Uuid,
        values: impl IntoIterator<Item = (&'static str, Option<Parameter<'a>>)>,
    ) -> Result<Option<Record>, DatabaseError> {
        let mut fields = vec![field("updatedAt", Parameter::Timestamp(Utc::now()))];
        fields.extend(
            values
                .into_iter()
                .filter_map(|(key, value)| value.map(|value| field(key, value))),
        );
        self.data()
            .update_by_id(&identifier(table), Parameter::Uuid(id), &fields)
            .await?
            .map(record)
            .transpose()
    }
}

fn identifier(name: &str) -> Identifier {
    Identifier::new(name).expect("known schema identifier")
}
fn ordered(name: &str, descending: bool) -> Order {
    Order {
        column: identifier(name),
        descending,
    }
}
fn equal<'a>(name: &str, value: Parameter<'a>) -> Filter<'a> {
    Filter {
        column: identifier(name),
        comparison: Comparison::Equal(value),
    }
}
fn field<'a>(name: &str, value: Parameter<'a>) -> (Identifier, Parameter<'a>) {
    (identifier(name), value)
}

fn row_id(row: &Row) -> Result<Uuid, DatabaseError> {
    if let Some(Cell::Text(id)) = row.get("id") {
        id.parse().map_err(|_| decode_error())
    } else {
        Err(decode_error())
    }
}

fn record(row: Row) -> Result<Record, DatabaseError> {
    row.into_iter()
        .map(|(name, value)| {
            let value = match value {
                Cell::Null => Value::Null,
                Cell::Boolean(value) => Value::Bool(value),
                Cell::Integer(value) if matches!(name.as_str(), "enabled" | "autoDetected") => {
                    Value::Bool(value != 0)
                }
                Cell::Integer(value) => json!(value),
                Cell::Float(value) => json!(value),
                Cell::Json(value) => value,
                Cell::Text(value)
                    if matches!(
                        name.as_str(),
                        "createdAt" | "updatedAt" | "checkedAt" | "startedAt" | "resolvedAt"
                    ) =>
                {
                    Value::String(normalize_time(&value)?)
                }
                Cell::Text(value) if matches!(name.as_str(), "uptimePct" | "avgLatencyMs") => {
                    json!(value.parse::<f64>().map_err(|_| decode_error())?)
                }
                Cell::Text(value) => Value::String(value),
                Cell::Bytes(_) => return Err(decode_error()),
            };
            Ok((name, value))
        })
        .collect()
}

fn normalize_time(value: &str) -> Result<String, DatabaseError> {
    DateTime::parse_from_rfc3339(value)
        .map(|date| date.with_timezone(&Utc))
        .or_else(|_| {
            NaiveDateTime::parse_from_str(value, "%Y-%m-%d %H:%M:%S%.f").map(|date| date.and_utc())
        })
        .map(|date| date.to_rfc3339_opts(SecondsFormat::Millis, true))
        .map_err(|_| decode_error())
}

fn decode_error() -> DatabaseError {
    DatabaseError::new(ErrorKind::Decode, None, None)
}
