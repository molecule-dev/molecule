use std::sync::{Arc, Mutex};

use chrono::{DateTime, SecondsFormat, Utc};
use molecule_api::{
    data_store::{Comparison, DataStore, Filter, Identifier, Order},
    database::{Cell, Database, DatabaseError, ErrorKind, Parameter, ParameterType, Row},
};
use molecule_api_utilities::slug::{Options, UniqueError, UniqueOptions, unique_slug};
use serde_json::{Map, Value};
use uuid::Uuid;

pub(crate) type Record = Map<String, Value>;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Dialect {
    Sqlite,
    Postgres,
}

#[derive(Clone)]
pub struct TagStore {
    database: Arc<dyn Database>,
}

impl TagStore {
    pub async fn open(
        database: Arc<dyn Database>,
        dialect: Dialect,
    ) -> Result<Self, DatabaseError> {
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
        Ok(Self { database })
    }

    pub(crate) async fn create(
        &self,
        name: &str,
        color: Option<&str>,
        description: Option<&str>,
    ) -> Result<Record, DatabaseError> {
        let store = self.data();
        let id = Uuid::new_v4();
        let now = Utc::now();
        let table = identifier("tags");
        let conflict = [identifier("slug")];
        let created = Mutex::new(None);
        unique_slug(
            name,
            &UniqueOptions {
                formatting: slug_options(),
                ..UniqueOptions::default()
            },
            |slug| {
                let (store, table, conflict, created) = (&store, &table, &conflict, &created);
                async move {
                    let row = store
                        .create(
                            table,
                            &[
                                (identifier("id"), Parameter::Uuid(id)),
                                (identifier("name"), Parameter::Text(name)),
                                (identifier("slug"), Parameter::Text(&slug)),
                                (identifier("color"), text(color)),
                                (identifier("description"), text(description)),
                                (identifier("createdAt"), Parameter::Timestamp(now)),
                                (identifier("updatedAt"), Parameter::Timestamp(now)),
                            ],
                            conflict,
                        )
                        .await?;
                    let already_used = row.is_none();
                    *created.lock().expect("tag creation result lock") = row;
                    Ok(already_used)
                }
            },
        )
        .await
        .map_err(|error| match error {
            UniqueError::Lookup(error) => error,
            UniqueError::Exhausted => failed(ErrorKind::UniqueViolation),
        })?;
        created
            .into_inner()
            .expect("tag creation result lock")
            .ok_or_else(|| failed(ErrorKind::Query))
            .map(record)
    }

    pub(crate) async fn update(
        &self,
        id: Uuid,
        name: Option<&str>,
        color: Option<Option<&str>>,
        description: Option<Option<&str>>,
    ) -> Result<Option<Record>, DatabaseError> {
        let mut values = vec![(identifier("updatedAt"), Parameter::Timestamp(Utc::now()))];
        if let Some(value) = name {
            values.push((identifier("name"), Parameter::Text(value)));
        }
        if let Some(value) = color {
            values.push((identifier("color"), text(value)));
        }
        if let Some(value) = description {
            values.push((identifier("description"), text(value)));
        }
        self.data()
            .update_by_id(&identifier("tags"), Parameter::Uuid(id), &values)
            .await
            .map(|row| row.map(record))
    }

    pub(crate) async fn delete(&self, id: Uuid) -> Result<bool, DatabaseError> {
        self.data()
            .delete_count(&identifier("tags"), &[equal("id", Parameter::Uuid(id))])
            .await
            .map(|removed| removed > 0)
    }

    pub(crate) async fn read(&self, id: Uuid) -> Result<Option<Record>, DatabaseError> {
        self.data()
            .find_by_id(&identifier("tags"), Parameter::Uuid(id))
            .await
            .map(|row| row.map(record))
    }

    pub(crate) async fn list(&self) -> Result<Vec<Record>, DatabaseError> {
        self.data()
            .find_all(&identifier("tags"), &[], &[order("name", false)])
            .await
            .map(records)
    }

    pub(crate) async fn popular(&self, limit: i64) -> Result<Vec<Record>, DatabaseError> {
        self.database
            .query(
                "SELECT t.id, t.name, t.slug, t.color, COUNT(rt.id) AS count
             FROM tags t LEFT JOIN resource_tags rt ON rt.\"tagId\" = t.id
             GROUP BY t.id, t.name, t.slug, t.color
             ORDER BY COUNT(rt.id) DESC, t.name ASC LIMIT $1",
                &[Parameter::Integer(limit)],
            )
            .await
            .map(|result| records(result.rows))
    }

    pub(crate) async fn for_slug(
        &self,
        slug: &str,
        parent_type: Option<&str>,
    ) -> Result<Option<(Record, Vec<Record>)>, DatabaseError> {
        let data = self.data();
        let Some(tag) = data
            .find_one(&identifier("tags"), &[equal("slug", Parameter::Text(slug))])
            .await?
        else {
            return Ok(None);
        };
        let id = match tag.get("id") {
            Some(Cell::Text(id)) => Uuid::parse_str(id).map_err(|_| failed(ErrorKind::Decode))?,
            _ => return Err(failed(ErrorKind::Decode)),
        };
        let mut filters = vec![equal("tagId", Parameter::Uuid(id))];
        if let Some(parent_type) = parent_type.filter(|parent_type| !parent_type.is_empty()) {
            filters.push(equal("resourceType", Parameter::Text(parent_type)));
        }
        let rows = data
            .find_all(
                &identifier("resource_tags"),
                &filters,
                &[order("createdAt", true)],
            )
            .await?;
        let associations = rows
            .into_iter()
            .map(|row| {
                let mut association = record(row);
                association.remove("tagId");
                association.remove("id");
                if let Some(timestamp) = association.remove("createdAt") {
                    association.insert("taggedAt".to_owned(), timestamp);
                }
                association
            })
            .collect();
        Ok(Some((record(tag), associations)))
    }

    pub(crate) async fn add(
        &self,
        tag: Uuid,
        resource_type: &str,
        resource: Uuid,
    ) -> Result<Option<(Record, bool)>, DatabaseError> {
        let data = self.data();
        let table = identifier("resource_tags");
        let conflict = [
            identifier("tagId"),
            identifier("resourceType"),
            identifier("resourceId"),
        ];
        let inserted = data
            .create(
                &table,
                &[
                    (identifier("id"), Parameter::Uuid(Uuid::new_v4())),
                    (identifier("tagId"), Parameter::Uuid(tag)),
                    (identifier("resourceType"), Parameter::Text(resource_type)),
                    (identifier("resourceId"), Parameter::Uuid(resource)),
                    (identifier("createdAt"), Parameter::Timestamp(Utc::now())),
                ],
                &conflict,
            )
            .await;
        match inserted {
            Ok(Some(row)) => Ok(Some((record(row), true))),
            Ok(None) => data
                .find_one(&table, &link(tag, resource_type, resource))
                .await
                .map(|row| row.map(|row| (record(row), false))),
            Err(error) if error.kind() == ErrorKind::ForeignKeyViolation => Ok(None),
            Err(error) => Err(error),
        }
    }

    pub(crate) async fn remove(
        &self,
        tag: Uuid,
        resource_type: &str,
        resource: Uuid,
    ) -> Result<bool, DatabaseError> {
        self.data()
            .delete_count(
                &identifier("resource_tags"),
                &link(tag, resource_type, resource),
            )
            .await
            .map(|removed| removed > 0)
    }

    fn data(&self) -> DataStore<'static> {
        DataStore::new(Arc::clone(&self.database))
    }
}

fn link(tag: Uuid, resource_type: &str, resource: Uuid) -> [Filter<'_>; 3] {
    [
        equal("tagId", Parameter::Uuid(tag)),
        equal("resourceType", Parameter::Text(resource_type)),
        equal("resourceId", Parameter::Uuid(resource)),
    ]
}

pub(crate) fn slug_options() -> Options<'static> {
    Options {
        max_length: 100,
        ..Options::default()
    }
}

fn identifier(name: &str) -> Identifier {
    Identifier::new(name).expect("Tag columns are static identifiers")
}

fn text(value: Option<&str>) -> Parameter<'_> {
    value.map_or(Parameter::Null(ParameterType::Text), Parameter::Text)
}

fn equal<'a>(name: &str, value: Parameter<'a>) -> Filter<'a> {
    Filter {
        column: identifier(name),
        comparison: Comparison::Equal(value),
    }
}

fn order(name: &str, descending: bool) -> Order {
    Order {
        column: identifier(name),
        descending,
    }
}

fn records(rows: Vec<Row>) -> Vec<Record> {
    rows.into_iter().map(record).collect()
}

fn record(row: Row) -> Record {
    row.into_iter()
        .map(|(key, cell)| {
            let value = match cell {
                Cell::Text(value) if matches!(key.as_str(), "createdAt" | "updatedAt") => {
                    let timestamp = DateTime::parse_from_rfc3339(&value)
                        .map(|timestamp| timestamp.to_rfc3339_opts(SecondsFormat::Millis, true))
                        .unwrap_or(value);
                    Value::String(timestamp)
                }
                Cell::Text(value) => Value::String(value),
                Cell::Integer(value) => Value::from(value),
                _ => Value::Null,
            };
            (key, value)
        })
        .collect()
}

fn failed(kind: ErrorKind) -> DatabaseError {
    DatabaseError::new(kind, None, None)
}
