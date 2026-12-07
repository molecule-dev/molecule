use std::{
    num::NonZeroU32,
    sync::{Arc, LazyLock},
};

use chrono::{NaiveDate, Utc};
use molecule_api::{
    data_store::{Comparison, DataStore, Filter, Identifier, Order, Page},
    database::{Cell, Database, DatabaseError, ErrorKind, Parameter, ParameterType, Row},
};
use regex_lite::Regex;
use uuid::Uuid;

use crate::{
    CreateTask, DateFilter, Details, ListTasks, Position, Priority, Recurrence, Task, TaskPatch,
};

const SCHEMA: &str = include_str!("schema.sql");
static RECURRING: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^every\s+[0-9]+\s+(day|week|month|year)s?$").unwrap());

#[derive(Clone)]
pub struct TaskStore {
    db: Arc<dyn Database>,
    tasks: Identifier,
}

impl TaskStore {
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
            tasks: identifier("tasks"),
        })
    }

    pub async fn list(&self, user: Uuid, options: &ListTasks) -> Result<Vec<Task>, DatabaseError> {
        let store = DataStore::new(self.db.clone());
        let mut filters = vec![condition(
            "owner_id",
            Comparison::Equal(Parameter::Uuid(user)),
        )];
        if let Some(parent) = options.parent_id {
            filters.push(condition(
                "parent_id",
                parent.map_or(Comparison::IsNull, |id| {
                    Comparison::Equal(Parameter::Uuid(id))
                }),
            ));
        }
        if let Some(completed) = options.completed {
            filters.push(condition(
                "is_completed",
                Comparison::Equal(Parameter::Boolean(completed)),
            ));
        }
        if let Some(due_date) = options.due_date {
            filters.push(condition(
                "due_date",
                Comparison::Equal(Parameter::Date(due_date)),
            ));
        }
        if let Some(filter) = options.filter {
            let comparison = match filter {
                DateFilter::Today => Comparison::Equal(Parameter::Date(Utc::now().date_naive())),
                DateFilter::Upcoming => Comparison::IsNotNull,
            };
            filters.push(condition("due_date", comparison));
            filters.push(condition(
                "is_completed",
                Comparison::Equal(Parameter::Boolean(false)),
            ));
        }
        let order = [
            Order {
                column: identifier("priority"),
                descending: true,
            },
            Order {
                column: identifier("position"),
                descending: false,
            },
        ];
        let rows = if options.limit.is_none() && options.offset == 0 {
            store.find_all(&self.tasks, &filters, &order).await?
        } else {
            store
                .find_many(
                    &self.tasks,
                    &filters,
                    &order,
                    Page {
                        limit: options.limit.unwrap_or(NonZeroU32::MAX),
                        offset: options.offset,
                    },
                )
                .await?
        };
        rows.iter().map(to_task).collect()
    }

    pub async fn get(&self, user: Uuid, id: Uuid) -> Result<Option<Task>, DatabaseError> {
        let store = DataStore::new(self.db.clone());
        let row = store.find_one(&self.tasks, &owner(user, id)).await?;
        row.as_ref().map(to_task).transpose()
    }

    pub async fn create(&self, user: Uuid, input: &CreateTask) -> Result<Task, DatabaseError> {
        let store = DataStore::new(self.db.clone());
        let now = Utc::now();
        let mut fields = vec![
            field("id", Parameter::Uuid(Uuid::new_v4())),
            field("owner_id", Parameter::Uuid(user)),
            field("title", Parameter::Text(&input.title)),
            field("description", text_parameter(input.description.as_deref())),
            field("created_at", Parameter::Timestamp(now)),
            field("updated_at", Parameter::Timestamp(now)),
        ];
        append_details(&mut fields, &input.details);
        let row = store
            .create(&self.tasks, &fields, &[])
            .await?
            .ok_or_else(decode_error)?;
        to_task(&row)
    }

    pub async fn update(
        &self,
        user: Uuid,
        id: Uuid,
        patch: &TaskPatch,
    ) -> Result<Option<Task>, DatabaseError> {
        let mut fields = Vec::new();
        if let Some(title) = &patch.title {
            fields.push(field("title", Parameter::Text(title)));
        }
        if let Some(description) = &patch.description {
            fields.push(field("description", text_parameter(description.as_deref())));
        }
        append_details(&mut fields, &patch.details);
        if fields.is_empty() && patch.is_completed.is_none() {
            return self.get(user, id).await;
        }
        let now = Utc::now();
        let mut parameters = vec![
            Parameter::Uuid(id),
            Parameter::Uuid(user),
            Parameter::Timestamp(now),
        ];
        let mut assignments = vec!["updated_at = $3".to_owned()];
        if let Some(completed) = patch.is_completed {
            parameters.push(Parameter::Boolean(completed));
            assignments.push("is_completed = $4".to_owned());
            assignments.push(
                "completed_at = CASE WHEN NOT $4 THEN NULL WHEN NOT is_completed THEN $3 ELSE completed_at END".to_owned()
            );
        }
        for (column, value) in fields {
            parameters.push(value);
            assignments.push(format!("{column} = ${}", parameters.len()));
        }
        let sql = format!(
            "UPDATE tasks SET {} WHERE id = $1 AND owner_id = $2 RETURNING *",
            assignments.join(", ")
        );
        let result = self.db.query(&sql, &parameters).await?;
        result.rows.first().map(to_task).transpose()
    }

    pub async fn delete(&self, user: Uuid, id: Uuid) -> Result<bool, DatabaseError> {
        let store = DataStore::new(self.db.clone());
        Ok(store.delete_count(&self.tasks, &owner(user, id)).await? != 0)
    }

    pub async fn reorder(&self, user: Uuid, positions: &[Position]) -> Result<u64, DatabaseError> {
        let mut tx = self.db.begin().await?;
        let mut updated = 0;
        for position in positions {
            let outcome = tx
                .query(
                    "UPDATE tasks SET position=$3, updated_at=$4 WHERE id=$1 AND owner_id=$2",
                    &[
                        Parameter::Uuid(position.id),
                        Parameter::Uuid(user),
                        Parameter::Float(position.position),
                        Parameter::Timestamp(Utc::now()),
                    ],
                )
                .await?;
            updated += outcome.row_count.ok_or_else(decode_error)?;
        }
        tx.commit().await?;
        Ok(updated)
    }
}

fn owner(user: Uuid, id: Uuid) -> [Filter<'static>; 2] {
    [
        condition("id", Comparison::Equal(Parameter::Uuid(id))),
        condition("owner_id", Comparison::Equal(Parameter::Uuid(user))),
    ]
}

fn identifier(value: &'static str) -> Identifier {
    Identifier::new(value).expect("static task column")
}

fn field<'a>(name: &'static str, parameter: Parameter<'a>) -> (Identifier, Parameter<'a>) {
    (identifier(name), parameter)
}

fn condition<'a>(name: &'static str, comparison: Comparison<'a>) -> Filter<'a> {
    Filter {
        column: identifier(name),
        comparison,
    }
}

fn text_parameter(value: Option<&str>) -> Parameter<'_> {
    value.map_or(Parameter::Null(ParameterType::Text), Parameter::Text)
}

fn append_details<'a>(fields: &mut Vec<(Identifier, Parameter<'a>)>, details: &'a Details) {
    if let Some(parent) = details.parent_id {
        fields.push(field(
            "parent_id",
            parent.map_or(Parameter::Null(ParameterType::Uuid), Parameter::Uuid),
        ));
    }
    if let Some(priority) = details.priority {
        fields.push(field(
            "priority",
            Parameter::Integer(i64::from(u8::from(priority))),
        ));
    }
    if let Some(date) = details.due_date {
        fields.push(field(
            "due_date",
            date.map_or(Parameter::Null(ParameterType::Date), Parameter::Date),
        ));
    }
    for (name, value) in [
        ("due_time", &details.due_time),
        ("recurrence_rule", &details.recurrence_rule),
    ] {
        if let Some(value) = value {
            fields.push(field(name, text_parameter(value.as_deref())));
        }
    }
    if let Some(position) = details.position {
        fields.push(field("position", Parameter::Float(position)));
    }
}

fn to_task(row: &Row) -> Result<Task, DatabaseError> {
    let optional = |name| text(row, name).map(|value| value.map(str::to_owned));
    let recurrence_rule = optional("recurrence_rule")?;
    let recurring = recurrence_rule.as_deref().and_then(|rule| {
        let unit = RECURRING.captures(rule)?[1].to_ascii_lowercase();
        match unit.as_str() {
            "day" => Some(Recurrence::Daily),
            "week" => Some(Recurrence::Weekly),
            "month" => Some(Recurrence::Monthly),
            "year" => Some(Recurrence::Yearly),
            _ => None,
        }
    });
    let parent_id = text(row, "parent_id")?
        .map(Uuid::parse_str)
        .transpose()
        .map_err(|_| decode_error())?;
    let due_date = text(row, "due_date")?
        .map(|value| NaiveDate::parse_from_str(value, "%Y-%m-%d"))
        .transpose()
        .map_err(|_| decode_error())?;
    let priority = match row.get("priority") {
        Some(Cell::Integer(value)) => u8::try_from(*value)
            .ok()
            .and_then(|value| Priority::try_from(value).ok())
            .unwrap_or(Priority::Four),
        _ => Priority::Four,
    };
    let position = match row.get("position") {
        Some(Cell::Float(value)) => *value,
        Some(Cell::Integer(value)) => *value as f64,
        Some(Cell::Text(value)) => value.parse().map_err(|_| decode_error())?,
        _ => return Err(decode_error()),
    };
    Ok(Task {
        id: text(row, "id")?
            .and_then(|value| Uuid::parse_str(value).ok())
            .ok_or_else(decode_error)?,
        title: optional("title")?.ok_or_else(decode_error)?,
        description: optional("description")?,
        priority,
        due_date,
        due_time: optional("due_time")?,
        parent_id,
        recurrence_rule,
        recurring,
        completed: matches!(
            row.get("is_completed"),
            Some(Cell::Boolean(true) | Cell::Integer(1))
        ),
        completed_at: optional("completed_at")?,
        position,
        created_at: optional("created_at")?.unwrap_or_default(),
        updated_at: optional("updated_at")?.unwrap_or_default(),
    })
}

fn text<'a>(row: &'a Row, column: &str) -> Result<Option<&'a str>, DatabaseError> {
    match row.get(column) {
        Some(Cell::Text(value)) => Ok(Some(value.as_str())),
        Some(Cell::Null) => Ok(None),
        _ => Err(decode_error()),
    }
}

fn decode_error() -> DatabaseError {
    DatabaseError::new(ErrorKind::Decode, None, None)
}
