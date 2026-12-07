use std::num::NonZeroU32;
use std::sync::Arc;

use chrono::{DateTime, NaiveDate, Utc};
use molecule_api::{
    data_store::{Comparison, DataStore, Filter, Identifier, Order},
    database::{Cell, Database, DatabaseError, ErrorKind, Parameter, ParameterType, Row},
};
use serde::de::DeserializeOwned;
use serde_json::Value;
use uuid::Uuid;

use crate::{
    Adherence, CreateMedication, Details, DoseLog, DoseStatus, Frequency, LogDose, Medication,
    UpdateMedication, timestamp,
};

const SCHEMA: &str = include_str!("schema.sql");

#[derive(Clone)]
pub struct MedicationStore {
    db: Arc<dyn Database>,
    medications: Identifier,
}

impl MedicationStore {
    pub async fn open(db: Arc<dyn Database>) -> Result<Self, DatabaseError> {
        let mut tx = db.begin().await?;
        for statement in SCHEMA
            .split(';')
            .map(str::trim)
            .filter(|sql| !sql.is_empty())
        {
            tx.query(statement, &[]).await?;
        }
        tx.commit().await?;
        Ok(Self {
            db,
            medications: identifier("medications"),
        })
    }

    pub async fn list(
        &self,
        user: Uuid,
        include_inactive: bool,
    ) -> Result<Vec<Medication>, DatabaseError> {
        let store = DataStore::new(self.db.clone());
        let mut filters = vec![condition("owner_id", Parameter::Uuid(user))];
        if !include_inactive {
            filters.push(condition("is_active", Parameter::Boolean(true)));
        }
        let rows = store
            .find_all(
                &self.medications,
                &filters,
                &[Order {
                    column: identifier("name"),
                    descending: false,
                }],
            )
            .await?;
        rows.iter().map(medication).collect()
    }

    pub async fn get(&self, user: Uuid, id: Uuid) -> Result<Option<Medication>, DatabaseError> {
        let store = DataStore::new(self.db.clone());
        store
            .find_one(&self.medications, &owner(user, id))
            .await?
            .as_ref()
            .map(medication)
            .transpose()
    }

    pub async fn create(
        &self,
        user: Uuid,
        input: &CreateMedication,
    ) -> Result<Medication, DatabaseError> {
        let store = DataStore::new(self.db.clone());
        let at = Utc::now();
        let times = input
            .details
            .times_of_day
            .as_ref()
            .map(|times| serde_json::json!(times));
        let mut fields = vec![
            field("id", Parameter::Uuid(Uuid::new_v4())),
            field("owner_id", Parameter::Uuid(user)),
            field("name", Parameter::Text(&input.name)),
            field("dosage", Parameter::Text(&input.dosage)),
            field("created_at", Parameter::Timestamp(at)),
            field("updated_at", Parameter::Timestamp(at)),
        ];
        append_details(&mut fields, &input.details, times.as_ref());
        let row = store
            .create(&self.medications, &fields, &[])
            .await?
            .ok_or_else(decode_error)?;
        medication(&row)
    }

    pub async fn update(
        &self,
        user: Uuid,
        id: Uuid,
        patch: &UpdateMedication,
    ) -> Result<Option<Medication>, DatabaseError> {
        let store = DataStore::new(self.db.clone());
        let filter = owner(user, id);
        let times = patch
            .details
            .times_of_day
            .as_ref()
            .map(|times| serde_json::json!(times));
        let mut fields = Vec::new();
        if let Some(name) = &patch.name {
            fields.push(field("name", Parameter::Text(name)));
        }
        if let Some(dosage) = &patch.dosage {
            fields.push(field("dosage", Parameter::Text(dosage)));
        }
        if let Some(active) = patch.is_active {
            fields.push(field("is_active", Parameter::Boolean(active)));
        }
        append_details(&mut fields, &patch.details, times.as_ref());
        if fields.is_empty() {
            return self.get(user, id).await;
        }
        fields.push(field("updated_at", Parameter::Timestamp(Utc::now())));
        let rows = store
            .update_where(&self.medications, &filter, &fields)
            .await?;
        rows.first().map(medication).transpose()
    }

    pub async fn delete(&self, user: Uuid, id: Uuid) -> Result<bool, DatabaseError> {
        let store = DataStore::new(self.db.clone());
        Ok(store
            .delete_count(&self.medications, &owner(user, id))
            .await?
            != 0)
    }

    pub async fn log(
        &self,
        user: Uuid,
        id: Uuid,
        input: &LogDose,
    ) -> Result<Option<DoseLog>, DatabaseError> {
        let at = Utc::now();
        const INSERT: &str = "INSERT INTO medication_logs
            (id,medication_id,owner_id,taken_at,status,notes,created_at)
            SELECT $1,id,owner_id,$4,$5,$6,$7 FROM medications WHERE id=$2 AND owner_id=$3
            RETURNING *";
        let result = self
            .db
            .query(
                INSERT,
                &[
                    Parameter::Uuid(Uuid::new_v4()),
                    Parameter::Uuid(id),
                    Parameter::Uuid(user),
                    Parameter::Timestamp(input.taken_at.unwrap_or(at)),
                    Parameter::Text(input.status.unwrap_or_default().as_str()),
                    text_parameter(input.notes.as_deref()),
                    Parameter::Timestamp(at),
                ],
            )
            .await?;
        result.rows.first().map(log).transpose()
    }

    pub async fn logs(
        &self,
        user: Uuid,
        id: Uuid,
        from: Option<DateTime<Utc>>,
        to: Option<DateTime<Utc>>,
        limit: Option<NonZeroU32>,
    ) -> Result<Option<Vec<DoseLog>>, DatabaseError> {
        const SELECT: &str = "SELECT l.* FROM medications m
            LEFT JOIN medication_logs l ON l.medication_id=m.id AND l.owner_id=m.owner_id
                AND ($3 IS NULL OR l.taken_at >= $3) AND ($4 IS NULL OR l.taken_at <= $4)
            WHERE m.id=$1 AND m.owner_id=$2 ORDER BY l.taken_at DESC, l.id DESC LIMIT $5";
        let result = self
            .db
            .query(
                SELECT,
                &[
                    Parameter::Uuid(id),
                    Parameter::Uuid(user),
                    timestamp_parameter(from),
                    timestamp_parameter(to),
                    Parameter::Integer(i64::from(limit.map(NonZeroU32::get).unwrap_or(200))),
                ],
            )
            .await?;
        if result.rows.is_empty() {
            return Ok(None);
        }
        result
            .rows
            .iter()
            .filter(|row| row.get("id").is_some_and(|id| *id != Cell::Null))
            .map(log)
            .collect::<Result<Vec<_>, _>>()
            .map(Some)
    }

    pub async fn adherence(
        &self,
        user: Uuid,
        from: DateTime<Utc>,
        to: DateTime<Utc>,
    ) -> Result<Adherence, DatabaseError> {
        const SELECT: &str = "SELECT COUNT(*) AS total,
            COUNT(CASE WHEN status = 'taken' THEN 1 END) AS taken
            FROM medication_logs WHERE owner_id=$1 AND taken_at >= $2 AND taken_at <= $3";
        let result = self
            .db
            .query(
                SELECT,
                &[
                    Parameter::Uuid(user),
                    Parameter::Timestamp(from),
                    Parameter::Timestamp(to),
                ],
            )
            .await?;
        let row = result.rows.first().ok_or_else(decode_error)?;
        let taken = count(row, "taken")?;
        let total = count(row, "total")?;
        let rate = if total > 0 {
            taken as f64 / total as f64
        } else {
            0.0
        };
        Ok(Adherence { taken, total, rate })
    }
}

fn owner(user: Uuid, id: Uuid) -> [Filter<'static>; 2] {
    [
        condition("id", Parameter::Uuid(id)),
        condition("owner_id", Parameter::Uuid(user)),
    ]
}

fn identifier(value: &'static str) -> Identifier {
    Identifier::new(value).expect("static medication column")
}

fn field<'a>(name: &'static str, parameter: Parameter<'a>) -> (Identifier, Parameter<'a>) {
    (identifier(name), parameter)
}

fn condition<'a>(name: &'static str, parameter: Parameter<'a>) -> Filter<'a> {
    Filter {
        column: identifier(name),
        comparison: Comparison::Equal(parameter),
    }
}

fn text_parameter(value: Option<&str>) -> Parameter<'_> {
    value.map_or(Parameter::Null(ParameterType::Text), Parameter::Text)
}

fn timestamp_parameter(value: Option<DateTime<Utc>>) -> Parameter<'static> {
    value.map_or(
        Parameter::Null(ParameterType::Timestamp),
        Parameter::Timestamp,
    )
}

fn append_details<'a>(
    fields: &mut Vec<(Identifier, Parameter<'a>)>,
    details: &'a Details,
    times: Option<&'a Value>,
) {
    for (name, value) in [
        ("generic_name", &details.generic_name),
        ("unit", &details.unit),
        ("notes", &details.notes),
    ] {
        if let Some(value) = value {
            fields.push(field(name, text_parameter(value.as_deref())));
        }
    }
    for (name, date) in [
        ("start_date", details.start_date),
        ("end_date", details.end_date),
    ] {
        if let Some(date) = date {
            fields.push(field(
                name,
                date.map_or(Parameter::Null(ParameterType::Date), Parameter::Date),
            ));
        }
    }
    if let Some(frequency) = details.frequency {
        fields.push(field("frequency", Parameter::Text(frequency.as_str())));
    }
    if let Some(times) = times {
        fields.push(field("times_of_day", Parameter::Json(times)));
    }
}

fn medication(row: &Row) -> Result<Medication, DatabaseError> {
    let parse_date = |column| {
        text(row, column)?
            .map(|date| NaiveDate::parse_from_str(date, "%Y-%m-%d").map_err(|_| decode_error()))
            .transpose()
    };
    let times = match row.get("times_of_day") {
        Some(Cell::Json(value)) => serde_json::from_value(value.clone()),
        Some(Cell::Text(value)) => serde_json::from_str(value),
        _ => return Err(decode_error()),
    }
    .map_err(|_| decode_error())?;
    let is_active = match row.get("is_active") {
        Some(Cell::Boolean(value)) => *value,
        Some(Cell::Integer(value)) => *value != 0,
        _ => return Err(decode_error()),
    };
    Ok(Medication {
        id: uuid(row, "id")?,
        owner_id: uuid(row, "owner_id")?,
        name: required(row, "name")?.to_owned(),
        generic_name: optional_owned(row, "generic_name")?,
        dosage: required(row, "dosage")?.to_owned(),
        unit: optional_owned(row, "unit")?,
        frequency: from_enum(row, "frequency")?,
        times_of_day: times,
        start_date: parse_date("start_date")?,
        end_date: parse_date("end_date")?,
        notes: optional_owned(row, "notes")?,
        is_active,
        created_at: record_time(row, "created_at")?,
        updated_at: record_time(row, "updated_at")?,
    })
}

fn log(row: &Row) -> Result<DoseLog, DatabaseError> {
    Ok(DoseLog {
        id: uuid(row, "id")?,
        medication_id: uuid(row, "medication_id")?,
        owner_id: uuid(row, "owner_id")?,
        taken_at: record_time(row, "taken_at")?,
        status: from_enum(row, "status")?,
        notes: optional_owned(row, "notes")?,
        created_at: record_time(row, "created_at")?,
    })
}

fn text<'a>(row: &'a Row, column: &str) -> Result<Option<&'a str>, DatabaseError> {
    match row.get(column) {
        Some(Cell::Text(value)) => Ok(Some(value.as_str())),
        Some(Cell::Null) => Ok(None),
        _ => Err(decode_error()),
    }
}

fn required<'a>(row: &'a Row, name: &str) -> Result<&'a str, DatabaseError> {
    text(row, name)?.ok_or_else(decode_error)
}

fn optional_owned(row: &Row, name: &str) -> Result<Option<String>, DatabaseError> {
    Ok(text(row, name)?.map(str::to_owned))
}

fn record_time(row: &Row, name: &str) -> Result<String, DatabaseError> {
    let value = required(row, name)?;
    Ok(value
        .parse::<DateTime<Utc>>()
        .map(timestamp)
        .unwrap_or_else(|_| value.to_owned()))
}

fn uuid(row: &Row, name: &str) -> Result<Uuid, DatabaseError> {
    Uuid::parse_str(required(row, name)?).map_err(|_| decode_error())
}

fn from_enum<T: DeserializeOwned>(row: &Row, name: &str) -> Result<T, DatabaseError> {
    serde_json::from_value(Value::String(required(row, name)?.to_owned()))
        .map_err(|_| decode_error())
}

fn count(row: &Row, name: &str) -> Result<u64, DatabaseError> {
    match row.get(name) {
        Some(Cell::Integer(value)) => u64::try_from(*value).map_err(|_| decode_error()),
        _ => Err(decode_error()),
    }
}

fn decode_error() -> DatabaseError {
    DatabaseError::new(ErrorKind::Decode, None, None)
}

impl Frequency {
    fn as_str(self) -> &'static str {
        match self {
            Self::Once => "once",
            Self::Daily => "daily",
            Self::TwiceDaily => "twice_daily",
            Self::ThreeTimesDaily => "three_times_daily",
            Self::FourTimesDaily => "four_times_daily",
            Self::AsNeeded => "as_needed",
            Self::Weekly => "weekly",
            Self::Custom => "custom",
        }
    }
}

impl DoseStatus {
    fn as_str(self) -> &'static str {
        match self {
            Self::Taken => "taken",
            Self::Skipped => "skipped",
            Self::Late => "late",
            Self::Missed => "missed",
        }
    }
}
