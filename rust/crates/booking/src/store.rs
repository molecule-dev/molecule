use std::{fmt, num::NonZeroU32, sync::Arc};

use chrono::{DateTime, NaiveDate, Utc};
use molecule_api::{
    data_store::{Comparison, DataStore, Filter, Identifier, Order, Page},
    database::{
        Cell, Database, DatabaseError, ErrorKind, Parameter, ParameterType, Row, Transaction,
    },
};
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::{
    Booking, BookingPage, CreateBooking, ListOptions, ResourceKey, Status, TimeSlot,
    compute_end_time, generate_time_slots, parse_time,
};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Dialect {
    Sqlite,
    Postgres,
}

#[derive(Debug)]
pub enum StoreError {
    InvalidDuration,
    InvalidTime,
    Missing,
    Forbidden,
    Conflict,
    InvalidStatus(Status),
    Database(DatabaseError),
}

impl fmt::Display for StoreError {
    fn fmt(&self, out: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidDuration => {
                out.write_str("Booking duration is outside the supported range")
            }
            Self::InvalidTime => out.write_str("Booking time is invalid"),
            Self::Missing => out.write_str("Booking not found"),
            Self::Forbidden => out.write_str("Booking belongs to another user"),
            Self::Conflict => out.write_str("Booking overlaps another reservation"),
            Self::InvalidStatus(status) => write!(
                out,
                "Booking operation is unavailable in {} status",
                status.as_str()
            ),
            Self::Database(error) => error.fmt(out),
        }
    }
}

impl std::error::Error for StoreError {}

impl From<DatabaseError> for StoreError {
    fn from(error: DatabaseError) -> Self {
        Self::Database(error)
    }
}

type Result<T> = std::result::Result<T, StoreError>;

#[derive(Clone)]
pub struct BookingStore {
    database: Arc<dyn Database>,
    dialect: Dialect,
}

impl BookingStore {
    pub async fn open(database: Arc<dyn Database>, dialect: Dialect) -> Result<Self> {
        let schema = match dialect {
            Dialect::Sqlite => include_str!("../schema/sqlite.sql"),
            Dialect::Postgres => include_str!("../schema/postgresql.sql"),
        };
        let mut tx = database.begin_schema("bookings").await?;
        for statement in schema
            .split(';')
            .map(str::trim)
            .filter(|sql| !sql.is_empty())
        {
            tx.query(statement, &[]).await?;
        }
        tx.commit().await?;
        Ok(Self { database, dialect })
    }

    pub async fn create(&self, user: &str, input: CreateBooking<'_>) -> Result<Booking> {
        let duration = duration_param(input.duration)?;
        let end =
            compute_end_time(input.start_time, input.duration).ok_or(StoreError::InvalidTime)?;
        let mut tx = self.database.begin().await?;
        self.lock_resource(tx.as_mut(), input.resource).await?;
        let data = DataStore::in_transaction(tx.as_mut());
        check_conflict(&data, input.resource, input.start_time, end, None).await?;
        let now = Utc::now();
        let metadata = input.metadata.map(Value::Object);
        let fields = [
            (column("id"), Parameter::Uuid(Uuid::new_v4())),
            (column("userId"), Parameter::Text(user)),
            (column("resourceType"), Parameter::Text(input.resource.kind)),
            (column("resourceId"), Parameter::Text(input.resource.id)),
            (column("status"), Parameter::Text(Status::Pending.as_str())),
            (column("startTime"), Parameter::Timestamp(input.start_time)),
            (column("endTime"), Parameter::Timestamp(end)),
            (column("duration"), duration),
            (
                column("notes"),
                input
                    .notes
                    .map_or(Parameter::Null(ParameterType::Text), Parameter::Text),
            ),
            (column("metadata"), metadata_param(metadata.as_ref())),
            (column("createdAt"), Parameter::Timestamp(now)),
            (column("updatedAt"), Parameter::Timestamp(now)),
        ];
        let row = data
            .create(&column("bookings"), &fields, &[])
            .await?
            .ok_or_else(decode_error)?;
        let booking = decode(row)?;
        tx.commit().await?;
        Ok(booking)
    }

    pub async fn get(&self, id: Uuid, user: &str) -> Result<Booking> {
        get_owned(&self.data(), id, user).await
    }

    pub async fn list(&self, user: &str, query: &ListOptions) -> Result<BookingPage> {
        let page = query.page.map_or(1, NonZeroU32::get);
        let limit = query.limit.map_or(20, NonZeroU32::get).min(100);
        let mut filters = vec![filter("userId", Comparison::Equal(Parameter::Text(user)))];
        if let Some(status) = query.status {
            filters.push(filter(
                "status",
                Comparison::Equal(Parameter::Text(status.as_str())),
            ));
        }
        if let Some(from) = query.from {
            filters.push(filter(
                "startTime",
                Comparison::AtLeast(Parameter::Timestamp(from)),
            ));
        }
        if let Some(to) = query.to {
            filters.push(filter(
                "startTime",
                Comparison::AtMost(Parameter::Timestamp(to)),
            ));
        }
        let (rows, total) = self
            .data()
            .find_many_with_count(
                &column("bookings"),
                &filters,
                &[
                    Order {
                        column: column("startTime"),
                        descending: true,
                    },
                    Order {
                        column: column("id"),
                        descending: false,
                    },
                ],
                Page {
                    limit: NonZeroU32::new(limit).expect("capped limit remains positive"),
                    offset: (page - 1).saturating_mul(limit),
                },
            )
            .await?;
        let data = rows
            .into_iter()
            .map(decode)
            .collect::<std::result::Result<Vec<_>, _>>()?;
        Ok(BookingPage {
            data,
            total,
            page,
            limit,
        })
    }

    pub async fn availability(
        &self,
        resource: ResourceKey<'_>,
        date: NaiveDate,
        duration: NonZeroU32,
    ) -> Result<Vec<TimeSlot>> {
        let start = date.and_hms_opt(8, 0, 0).expect("valid hour").and_utc();
        let last_start = date.and_hms_opt(19, 0, 0).expect("valid hour").and_utc();
        let end = compute_end_time(last_start, duration).ok_or(StoreError::InvalidTime)?;
        let rows = self
            .data()
            .find_all(&column("bookings"), &overlap(resource, start, end), &[])
            .await?;
        let bookings = rows
            .into_iter()
            .map(decode)
            .collect::<std::result::Result<Vec<_>, _>>()?;
        Ok(generate_time_slots(date, duration, &bookings))
    }

    pub async fn reschedule(
        &self,
        id: Uuid,
        user: &str,
        start: DateTime<Utc>,
        duration: Option<NonZeroU32>,
    ) -> Result<Booking> {
        let previous = self.get(id, user).await?;
        let mut tx = self.database.begin().await?;
        self.lock_resource(tx.as_mut(), previous.resource()).await?;
        let data = DataStore::in_transaction(tx.as_mut());
        let current = get_owned(&data, id, user).await?;
        if !current.status.can_reschedule() {
            return Err(StoreError::InvalidStatus(current.status));
        }
        let duration = duration.unwrap_or(current.duration);
        let end = compute_end_time(start, duration).ok_or(StoreError::InvalidTime)?;
        let duration = duration_param(duration)?;
        check_conflict(&data, current.resource(), start, end, Some(id)).await?;
        let updated = patch(
            &data,
            id,
            user,
            &[
                (column("startTime"), Parameter::Timestamp(start)),
                (column("endTime"), Parameter::Timestamp(end)),
                (column("duration"), duration),
                (column("updatedAt"), Parameter::Timestamp(Utc::now())),
            ],
        )
        .await?;
        tx.commit().await?;
        Ok(updated)
    }

    pub async fn transition(
        &self,
        id: Uuid,
        user: &str,
        next: Status,
        cancellation_reason: Option<&str>,
    ) -> Result<Booking> {
        let previous = self.get(id, user).await?;
        let mut tx = self.database.begin().await?;
        self.lock_resource(tx.as_mut(), previous.resource()).await?;
        let data = DataStore::in_transaction(tx.as_mut());
        let current = get_owned(&data, id, user).await?;
        if !current.status.permits(next) {
            return Err(StoreError::InvalidStatus(current.status));
        }
        let mut fields = vec![
            (column("status"), Parameter::Text(next.as_str())),
            (column("updatedAt"), Parameter::Timestamp(Utc::now())),
        ];
        let mut metadata = current.metadata.unwrap_or_default();
        if next == Status::Cancelled {
            if let Some(reason) = cancellation_reason.filter(|reason| !reason.is_empty()) {
                metadata.insert(
                    "cancellationReason".to_owned(),
                    Value::String(reason.to_owned()),
                );
            }
        }
        let metadata = (!metadata.is_empty()).then_some(Value::Object(metadata));
        if next == Status::Cancelled {
            fields.push((column("metadata"), metadata_param(metadata.as_ref())));
        }
        let updated = patch(&data, id, user, &fields).await?;
        tx.commit().await?;
        Ok(updated)
    }

    fn data(&self) -> DataStore<'static> {
        DataStore::new(self.database.clone())
    }

    async fn lock_resource(
        &self,
        tx: &mut dyn Transaction,
        resource: ResourceKey<'_>,
    ) -> Result<()> {
        match self.dialect {
            Dialect::Postgres => {
                let mut hash = Sha256::new();
                hash.update(b"molecule-booking-resource\0");
                hash.update((resource.kind.len() as u64).to_be_bytes());
                hash.update(resource.kind.as_bytes());
                hash.update(resource.id.as_bytes());
                let digest = hash.finalize();
                let lock = i64::from_be_bytes(digest[..8].try_into().expect("fixed digest length"));
                tx.query(
                    "SELECT 1 FROM pg_advisory_xact_lock($1)",
                    &[Parameter::Integer(lock)],
                )
                .await?;
            }
            Dialect::Sqlite => {
                // A write transaction is acquired even when the predicate matches zero rows.
                tx.query(
                    "UPDATE bookings SET \"updatedAt\" = \"updatedAt\" WHERE 0",
                    &[],
                )
                .await?;
            }
        }
        Ok(())
    }
}

async fn get_owned(data: &DataStore<'_>, id: Uuid, user: &str) -> Result<Booking> {
    let booking = data
        .find_one(
            &column("bookings"),
            &[filter("id", Comparison::Equal(Parameter::Uuid(id)))],
        )
        .await?
        .map(decode)
        .transpose()?
        .ok_or(StoreError::Missing)?;
    if booking.user_id != user {
        return Err(StoreError::Forbidden);
    }
    Ok(booking)
}

async fn patch(
    data: &DataStore<'_>,
    id: Uuid,
    user: &str,
    fields: &[(Identifier, Parameter<'_>)],
) -> Result<Booking> {
    let row = data
        .update_where(
            &column("bookings"),
            &[
                filter("id", Comparison::Equal(Parameter::Uuid(id))),
                filter("userId", Comparison::Equal(Parameter::Text(user))),
            ],
            fields,
        )
        .await?
        .into_iter()
        .next()
        .ok_or(StoreError::Missing)?;
    Ok(decode(row)?)
}

async fn check_conflict(
    data: &DataStore<'_>,
    resource: ResourceKey<'_>,
    from: DateTime<Utc>,
    to: DateTime<Utc>,
    except: Option<Uuid>,
) -> Result<()> {
    let mut filters = overlap(resource, from, to).into_iter().collect::<Vec<_>>();
    if let Some(id) = except {
        filters.push(filter("id", Comparison::NotEqual(Parameter::Uuid(id))));
    }
    if data
        .find_one(&column("bookings"), &filters)
        .await?
        .is_some()
    {
        return Err(StoreError::Conflict);
    }
    Ok(())
}

fn overlap(resource: ResourceKey<'_>, from: DateTime<Utc>, to: DateTime<Utc>) -> [Filter<'_>; 5] {
    [
        filter(
            "resourceType",
            Comparison::Equal(Parameter::Text(resource.kind)),
        ),
        filter(
            "resourceId",
            Comparison::Equal(Parameter::Text(resource.id)),
        ),
        filter(
            "status",
            Comparison::NotEqual(Parameter::Text(Status::Cancelled.as_str())),
        ),
        filter("startTime", Comparison::LessThan(Parameter::Timestamp(to))),
        filter(
            "endTime",
            Comparison::GreaterThan(Parameter::Timestamp(from)),
        ),
    ]
}

fn metadata_param(value: Option<&Value>) -> Parameter<'_> {
    value.map_or(Parameter::Null(ParameterType::Json), Parameter::Json)
}

fn duration_param(value: NonZeroU32) -> Result<Parameter<'static>> {
    let value = i32::try_from(value.get()).map_err(|_| StoreError::InvalidDuration)?;
    Ok(Parameter::Integer(i64::from(value)))
}

fn column(name: &str) -> Identifier {
    Identifier::new(name).expect("booking identifiers are fixed")
}

fn filter<'a>(name: &str, comparison: Comparison<'a>) -> Filter<'a> {
    Filter {
        column: column(name),
        comparison,
    }
}

fn decode(row: Row) -> std::result::Result<Booking, DatabaseError> {
    let fields = row
        .into_iter()
        .map(|(key, cell)| {
            let value = match cell {
                Cell::Text(value) if key == "metadata" => metadata_value(&value),
                Cell::Json(Value::String(value)) if key == "metadata" => metadata_value(&value),
                Cell::Json(value) if key == "metadata" && value.is_object() => value,
                Cell::Json(_) if key == "metadata" => Value::Null,
                Cell::Text(value) if key == "notes" && value.is_empty() => Value::Null,
                Cell::Text(value)
                    if matches!(
                        key.as_str(),
                        "startTime" | "endTime" | "createdAt" | "updatedAt"
                    ) =>
                {
                    Value::String(parse_time(&value).ok_or_else(decode_error)?.to_rfc3339())
                }
                Cell::Text(value) => Value::String(value),
                Cell::Integer(value) => Value::from(value),
                Cell::Null => Value::Null,
                _ => return Err(decode_error()),
            };
            Ok((key, value))
        })
        .collect::<std::result::Result<Map<String, Value>, DatabaseError>>()?;
    serde_json::from_value(Value::Object(fields)).map_err(|_| decode_error())
}

fn metadata_value(raw: &str) -> Value {
    serde_json::from_str::<Map<String, Value>>(raw)
        .map(Value::Object)
        .unwrap_or(Value::Null)
}

fn decode_error() -> DatabaseError {
    DatabaseError::new(ErrorKind::Decode, None, None)
}
