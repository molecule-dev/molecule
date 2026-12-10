use std::{fmt, sync::Arc};

use chrono::{DateTime, NaiveDate, NaiveDateTime, Utc};
use molecule_api::{
    data_store::{Comparison, DataStore, Filter, Identifier, Order, Page},
    database::{
        Cell, Database, DatabaseError, ErrorKind, Parameter, ParameterType, Row, Transaction,
    },
};
use serde::de::DeserializeOwned;
use serde_json::{Map, Value};
use uuid::Uuid;

use crate::validation::valid_email;
use crate::{
    ActionDetails, ActionItem, ActionPatch, Attendee, CreateAction, CreateMeeting, Meeting,
    MeetingDetails, MeetingPage, MeetingPatch, Status,
};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Dialect {
    Sqlite,
    Postgres,
}

#[derive(Debug)]
pub enum StoreError {
    Invalid {
        field: String,
        code: &'static str,
        message: &'static str,
    },
    Database(DatabaseError),
}

impl fmt::Display for StoreError {
    fn fmt(&self, out: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Invalid { field, .. } => write!(out, "Meeting field {field} is invalid"),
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
type Fields<'a> = Vec<(Identifier, Parameter<'a>)>;

#[derive(Clone)]
pub struct MeetingStore {
    database: Arc<dyn Database>,
    dialect: Dialect,
}

impl MeetingStore {
    pub async fn open(database: Arc<dyn Database>, dialect: Dialect) -> Result<Self> {
        let schema = match dialect {
            Dialect::Sqlite => include_str!("../schema/sqlite.sql"),
            Dialect::Postgres => include_str!("../schema/postgresql.sql"),
        };
        let mut transaction = database.begin().await?;
        for statement in schema
            .split(';')
            .map(str::trim)
            .filter(|sql| !sql.is_empty())
        {
            transaction.query(statement, &[]).await?;
        }
        transaction.commit().await?;
        Ok(Self { database, dialect })
    }

    pub async fn list(&self, owner: Uuid, status: Option<&str>, page: Page) -> Result<MeetingPage> {
        // Both databases use PostgreSQL's descending null order for unscheduled meetings.
        let status = status.filter(|value| !value.is_empty());
        let rows = self
            .database
            .query(
                "SELECT * FROM meetings WHERE owner_id = $1 AND status = COALESCE($2, status) \
                 ORDER BY scheduled_at DESC NULLS FIRST, id ASC LIMIT $3 OFFSET $4",
                &[
                    Parameter::Uuid(owner),
                    status.map_or(Parameter::Null(ParameterType::Text), Parameter::Text),
                    Parameter::Integer(i64::from(page.limit.get())),
                    Parameter::Integer(i64::from(page.offset)),
                ],
            )
            .await?;
        let data = rows
            .rows
            .into_iter()
            .map(decode)
            .collect::<std::result::Result<Vec<_>, _>>()?;
        let total = self.count(owner, status).await?;
        Ok(MeetingPage { data, total })
    }

    /// Count matching meetings when the requested page contains zero rows.
    pub async fn count(&self, owner: Uuid, status: Option<&str>) -> Result<u64> {
        Ok(self
            .data()
            .count(&column("meetings"), &meeting_filters(owner, status))
            .await?)
    }

    pub async fn get(&self, id: Uuid, owner: Uuid) -> Result<Option<Meeting>> {
        Ok(self
            .data()
            .find_one(&column("meetings"), &owned(id, owner))
            .await?
            .map(decode)
            .transpose()?)
    }

    pub async fn create(&self, owner: Uuid, input: &CreateMeeting) -> Result<Meeting> {
        validate_meeting(Some(&input.title), &input.details)?;
        let scheduled = parse_timestamp("scheduled_at", input.details.scheduled_at.as_ref())?;
        let status = if scheduled.flatten().is_some() {
            Status::Scheduled
        } else {
            Status::Completed
        };
        let attendees = encode_attendees(input.details.attendees.as_ref())?;
        let mut fields = standard_fields("owner_id", owner);
        fields.extend([
            (column("title"), Parameter::Text(&input.title)),
            (column("status"), Parameter::Text(status.as_str())),
        ]);
        add_meeting_details(&mut fields, &input.details, scheduled, attendees.as_ref());
        let stored = self
            .data()
            .create(&column("meetings"), &fields, &[])
            .await?
            .ok_or_else(decode_error)?;
        Ok(decode(stored)?)
    }

    pub async fn update(
        &self,
        id: Uuid,
        owner: Uuid,
        patch: &MeetingPatch,
    ) -> Result<Option<Meeting>> {
        validate_meeting(patch.title.as_deref(), &patch.details)?;
        if patch
            .recording_url
            .as_ref()
            .and_then(Option::as_deref)
            .is_some_and(|value| url::Url::parse(value).is_err())
        {
            return Err(invalid("recording_url", "invalid_format", "Invalid URL"));
        }
        let scheduled = parse_timestamp("scheduled_at", patch.details.scheduled_at.as_ref())?;
        let started = parse_timestamp("started_at", patch.started_at.as_ref())?;
        let ended = parse_timestamp("ended_at", patch.ended_at.as_ref())?;
        let attendees = encode_attendees(patch.details.attendees.as_ref())?;
        let mut fields = Vec::new();
        add_meeting_details(&mut fields, &patch.details, scheduled, attendees.as_ref());
        set_timestamp(&mut fields, "started_at", started);
        set_timestamp(&mut fields, "ended_at", ended);
        if let Some(title) = patch.title.as_deref() {
            fields.push((column("title"), Parameter::Text(title)));
        }
        if let Some(status) = patch.status {
            fields.push((column("status"), Parameter::Text(status.as_str())));
        }
        for (field, value) in [
            ("recording_url", &patch.recording_url),
            ("transcript", &patch.transcript),
            ("summary", &patch.summary),
        ] {
            set_text(&mut fields, field, value);
        }
        if fields.is_empty() {
            return self.get(id, owner).await;
        }
        let mut tx = self.database.begin().await?;
        if !self.lock_owned(tx.as_mut(), id, owner).await? {
            return Ok(None);
        }
        let data = DataStore::in_transaction(tx.as_mut());
        let filters = owned(id, owner);
        let table = column("meetings");
        let stored: Meeting = data
            .find_one(&table, &filters)
            .await?
            .ok_or_else(decode_error)
            .and_then(decode)?;
        if let (Some(start), Some(end)) = (
            started.flatten().or(stored.started_at),
            ended.flatten().or(stored.ended_at),
        ) {
            if end > start {
                let duration = (end.signed_duration_since(start).num_milliseconds() + 500) / 1000;
                if duration > i64::from(i32::MAX) {
                    return Err(invalid(
                        "ended_at",
                        "too_big",
                        "Meeting duration exceeds the supported range",
                    ));
                }
                fields.push((column("duration_seconds"), Parameter::Integer(duration)));
            }
        }
        let mut rows = data
            .update_where(&table, &filters, &fields)
            .await?
            .into_iter();
        let result = rows.next().map(decode).transpose()?;
        tx.commit().await?;
        Ok(result)
    }

    pub async fn remove(&self, id: Uuid, owner: Uuid) -> Result<bool> {
        Ok(self
            .data()
            .delete_count(&column("meetings"), &owned(id, owner))
            .await?
            == 1)
    }

    pub async fn action_items(
        &self,
        meeting_id: Uuid,
        owner: Uuid,
    ) -> Result<Option<Vec<ActionItem>>> {
        let mut tx = self.database.begin().await?;
        let data = DataStore::in_transaction(tx.as_mut());
        if data
            .find_one(&column("meetings"), &owned(meeting_id, owner))
            .await?
            .is_none()
        {
            return Ok(None);
        }
        let rows = data
            .find_all(
                &column("meeting_action_items"),
                &[equal("meeting_id", Parameter::Uuid(meeting_id))],
                &[order("created_at", false), order("id", false)],
            )
            .await?;
        let items = rows
            .into_iter()
            .map(decode)
            .collect::<std::result::Result<Vec<_>, _>>()?;
        tx.commit().await?;
        Ok(Some(items))
    }

    pub async fn create_action(
        &self,
        meeting_id: Uuid,
        owner: Uuid,
        input: &CreateAction,
    ) -> Result<Option<ActionItem>> {
        validate_length("description", &input.description, 1, 2000)?;
        validate_action(&input.details)?;
        let mut fields = standard_fields("meeting_id", meeting_id);
        fields.push((column("description"), Parameter::Text(&input.description)));
        add_action_details(&mut fields, &input.details);
        let mut tx = self.database.begin().await?;
        if !self.lock_owned(tx.as_mut(), meeting_id, owner).await? {
            return Ok(None);
        }
        let row = DataStore::in_transaction(tx.as_mut())
            .create(&column("meeting_action_items"), &fields, &[])
            .await?;
        let action = row.map(decode).transpose()?;
        tx.commit().await?;
        Ok(action)
    }

    pub async fn update_action(
        &self,
        meeting_id: Uuid,
        id: Uuid,
        owner: Uuid,
        patch: &ActionPatch,
    ) -> Result<Option<ActionItem>> {
        validate_action(&patch.details)?;
        let mut fields = Vec::new();
        if let Some(description) = patch.description.as_deref() {
            validate_length("description", description, 1, 2000)?;
            fields.push((column("description"), Parameter::Text(description)));
        }
        if let Some(completed) = patch.is_completed {
            fields.push((column("is_completed"), Parameter::Boolean(completed)));
        }
        add_action_details(&mut fields, &patch.details);
        let mut tx = self.database.begin().await?;
        if !self.lock_owned(tx.as_mut(), meeting_id, owner).await? {
            return Ok(None);
        }
        let table = column("meeting_action_items");
        let filters = action(meeting_id, id);
        let data = DataStore::in_transaction(tx.as_mut());
        let row = if fields.is_empty() {
            data.find_one(&table, &filters).await?
        } else {
            data.update_where(&table, &filters, &fields)
                .await?
                .into_iter()
                .next()
        };
        let action = row.map(decode).transpose()?;
        tx.commit().await?;
        Ok(action)
    }

    pub async fn remove_action(&self, meeting_id: Uuid, id: Uuid, owner: Uuid) -> Result<bool> {
        let mut tx = self.database.begin().await?;
        if !self.lock_owned(tx.as_mut(), meeting_id, owner).await? {
            return Ok(false);
        }
        let count = DataStore::in_transaction(tx.as_mut())
            .delete_count(&column("meeting_action_items"), &action(meeting_id, id))
            .await?;
        tx.commit().await?;
        Ok(count == 1)
    }

    fn data(&self) -> DataStore<'static> {
        DataStore::new(self.database.clone())
    }

    async fn lock_owned(&self, tx: &mut dyn Transaction, id: Uuid, owner: Uuid) -> Result<bool> {
        let values = [Parameter::Uuid(id), Parameter::Uuid(owner)];
        match self.dialect {
            Dialect::Postgres => Ok(!tx
                .query(
                    "SELECT id FROM meetings WHERE id = $1 AND owner_id = $2 FOR UPDATE",
                    &values,
                )
                .await?
                .rows
                .is_empty()),
            Dialect::Sqlite => Ok(tx
                .query(
                    "UPDATE meetings SET updated_at = updated_at WHERE id = $1 AND owner_id = $2",
                    &values,
                )
                .await?
                .row_count
                == Some(1)),
        }
    }
}

fn meeting_filters(owner: Uuid, status: Option<&str>) -> Vec<Filter<'_>> {
    let mut filters = vec![equal("owner_id", Parameter::Uuid(owner))];
    if let Some(status) = status.filter(|status| !status.is_empty()) {
        filters.push(equal("status", Parameter::Text(status)));
    }
    filters
}

fn validate_meeting(title: Option<&str>, details: &MeetingDetails) -> Result<()> {
    if let Some(title) = title {
        validate_length("title", title, 1, 255)?;
    }
    if let Some(description) = details.description.as_ref().and_then(Option::as_deref) {
        validate_length("description", description, 0, 2000)?;
    }
    for (index, attendee) in details.attendees.iter().flatten().enumerate() {
        validate_length(
            &format!("attendees.{index}.name"),
            &attendee.name,
            1,
            usize::MAX,
        )?;
        if attendee
            .email
            .as_ref()
            .is_some_and(|email| !valid_email(email))
        {
            return Err(invalid(
                format!("attendees.{index}.email"),
                "invalid_format",
                "Invalid email address",
            ));
        }
    }
    Ok(())
}

fn validate_action(details: &ActionDetails) -> Result<()> {
    if let Some(assignee) = details.assignee.as_ref().and_then(Option::as_deref) {
        validate_length("assignee", assignee, 0, 255)?;
    }
    Ok(())
}

fn validate_length(field: &str, text: &str, min: usize, max: usize) -> Result<()> {
    let length = text.chars().count();
    if length < min {
        return Err(invalid(
            field,
            "too_small",
            "Text is shorter than the supported minimum",
        ));
    }
    if length > max {
        return Err(invalid(
            field,
            "too_big",
            "Text exceeds the supported maximum",
        ));
    }
    Ok(())
}

pub(crate) fn invalid(
    field: impl Into<String>,
    code: &'static str,
    message: &'static str,
) -> StoreError {
    StoreError::Invalid {
        field: field.into(),
        code,
        message,
    }
}

fn parse_timestamp(
    field: &str,
    raw: Option<&Option<String>>,
) -> Result<Option<Option<DateTime<Utc>>>> {
    raw.map(|value| {
        value
            .as_deref()
            .map(|text| {
                to_timestamp(text)
                    .ok_or_else(|| invalid(field, "invalid_format", "Invalid date and time"))
            })
            .transpose()
    })
    .transpose()
}

fn to_timestamp(text: &str) -> Option<DateTime<Utc>> {
    DateTime::parse_from_rfc3339(text)
        .ok()
        .map(|value| value.with_timezone(&Utc))
        .or_else(|| {
            NaiveDateTime::parse_from_str(text, "%Y-%m-%dT%H:%M:%S%.f")
                .ok()
                .map(|time| time.and_utc())
        })
        .or_else(|| {
            NaiveDateTime::parse_from_str(text, "%Y-%m-%d %H:%M:%S%.f")
                .ok()
                .map(|time| time.and_utc())
        })
        .or_else(|| {
            Some(
                NaiveDate::parse_from_str(text, "%Y-%m-%d")
                    .ok()?
                    .and_hms_opt(0, 0, 0)?
                    .and_utc(),
            )
        })
}

fn set_timestamp(fields: &mut Fields<'_>, key: &str, value: Option<Option<DateTime<Utc>>>) {
    if let Some(value) = value {
        fields.push((
            column(key),
            value.map_or(
                Parameter::Null(ParameterType::Timestamp),
                Parameter::Timestamp,
            ),
        ));
    }
}

fn set_text<'a>(fields: &mut Fields<'a>, key: &str, value: &'a Option<Option<String>>) {
    if let Some(value) = value {
        fields.push((
            column(key),
            value
                .as_deref()
                .map_or(Parameter::Null(ParameterType::Text), Parameter::Text),
        ));
    }
}

fn encode_attendees(attendees: Option<&Vec<Attendee>>) -> Result<Option<Value>> {
    Ok(attendees
        .map(serde_json::to_value)
        .transpose()
        .map_err(|_| decode_error())?)
}

fn add_meeting_details<'a>(
    fields: &mut Fields<'a>,
    details: &'a MeetingDetails,
    scheduled: Option<Option<DateTime<Utc>>>,
    attendees: Option<&'a Value>,
) {
    set_text(fields, "description", &details.description);
    set_timestamp(fields, "scheduled_at", scheduled);
    if let Some(attendees) = attendees {
        fields.push((column("attendees"), Parameter::Json(attendees)));
    }
}

fn add_action_details<'a>(fields: &mut Fields<'a>, details: &'a ActionDetails) {
    set_text(fields, "assignee", &details.assignee);
    set_text(fields, "source_excerpt", &details.source_excerpt);
    if let Some(due) = details.due_date {
        fields.push((
            column("due_date"),
            due.map_or(Parameter::Null(ParameterType::Date), Parameter::Date),
        ));
    }
}

fn standard_fields(name: &str, owner: Uuid) -> Fields<'static> {
    let now = Utc::now();
    vec![
        (column("id"), Parameter::Uuid(Uuid::new_v4())),
        (column(name), Parameter::Uuid(owner)),
        (column("created_at"), Parameter::Timestamp(now)),
        (column("updated_at"), Parameter::Timestamp(now)),
    ]
}

fn equal<'a>(name: &str, value: Parameter<'a>) -> Filter<'a> {
    Filter {
        column: column(name),
        comparison: Comparison::Equal(value),
    }
}

fn order(name: &str, descending: bool) -> Order {
    Order {
        column: column(name),
        descending,
    }
}

fn owned(id: Uuid, owner: Uuid) -> [Filter<'static>; 2] {
    [
        equal("id", Parameter::Uuid(id)),
        equal("owner_id", Parameter::Uuid(owner)),
    ]
}

fn action(parent: Uuid, id: Uuid) -> [Filter<'static>; 2] {
    [
        equal("id", Parameter::Uuid(id)),
        equal("meeting_id", Parameter::Uuid(parent)),
    ]
}

fn column(name: &str) -> Identifier {
    Identifier::new(name).expect("meeting column names are fixed")
}

fn decode<T: DeserializeOwned>(row: Row) -> std::result::Result<T, DatabaseError> {
    let fields = row
        .into_iter()
        .map(|(key, cell)| {
            let value = match cell {
                Cell::Null => Value::Null,
                Cell::Text(value) if key == "attendees" => {
                    serde_json::from_str(&value).map_err(|_| decode_error())?
                }
                Cell::Text(value) if key.ends_with("_at") => {
                    Value::String(to_timestamp(&value).ok_or_else(decode_error)?.to_rfc3339())
                }
                Cell::Text(value) => Value::String(value),
                Cell::Integer(value) if key == "is_completed" => Value::Bool(value != 0),
                Cell::Integer(value) => Value::from(value),
                Cell::Boolean(value) => Value::Bool(value),
                Cell::Json(value) => value,
                _ => return Err(decode_error()),
            };
            Ok((key, value))
        })
        .collect::<std::result::Result<Map<String, Value>, DatabaseError>>()?;
    serde_json::from_value(Value::Object(fields)).map_err(|_| decode_error())
}

fn decode_error() -> DatabaseError {
    DatabaseError::new(ErrorKind::Decode, None, None)
}
