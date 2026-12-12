use std::sync::Arc;

use chrono::{DateTime, SecondsFormat, Utc};
use molecule_api::{
    data_store::{Comparison, DataStore, Filter, Order, Page},
    database::{Cell, Database, DatabaseError, Parameter, Row, Transaction, with_transaction},
};
use molecule_api_utilities::slug::{
    Options, UniqueError, UniqueOptions, insert_with_slug, slugify,
};
use serde_json::{Map, Value};
use uuid::Uuid;

use crate::inputs::{ChildFields, ChildKind, FieldError, PropertyFields, identifier};

pub(crate) type Record = Map<String, Value>;
pub(crate) type Result<T> = std::result::Result<T, Failure>;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Dialect {
    Sqlite,
    Postgres,
}

pub(crate) enum Failure {
    Missing,
    Forbidden,
    DuplicateAmenity,
    Invalid(FieldError),
    Database,
}

impl From<DatabaseError> for Failure {
    fn from(_: DatabaseError) -> Self {
        Self::Database
    }
}

pub(crate) enum Mutation {
    Update(std::result::Result<Box<PropertyFields>, FieldError>),
    Delete,
}

pub(crate) struct FilterProperties<'a> {
    pub viewer: Option<Uuid>,
    pub status: Option<&'a str>,
    pub kind: Option<&'a str>,
    pub city: Option<&'a str>,
    pub page: Page,
}

#[derive(Clone)]
pub struct PropertyStore {
    database: Arc<dyn Database>,
    dialect: Dialect,
}

impl PropertyStore {
    pub async fn open(
        database: Arc<dyn Database>,
        dialect: Dialect,
    ) -> std::result::Result<Self, DatabaseError> {
        let schema = match dialect {
            Dialect::Sqlite => include_str!("../schema/sqlite.sql"),
            Dialect::Postgres => include_str!("../schema/postgresql.sql"),
        };
        let mut transaction = database.begin().await?;
        let mut statements = schema
            .split(';')
            .map(str::trim)
            .filter(|statement| !statement.is_empty());
        transaction
            .query(statements.next().expect("property table schema"), &[])
            .await?;
        if dialect == Dialect::Sqlite {
            let columns = transaction
                .query("PRAGMA table_info(properties)", &[])
                .await?;
            let has_owner = columns.rows.iter().any(
                |column| matches!(column.get("name"), Some(Cell::Text(name)) if name == "ownerId"),
            );
            if !has_owner {
                transaction
                    .query("ALTER TABLE properties ADD COLUMN \"ownerId\" TEXT", &[])
                    .await?;
            }
        }
        for statement in statements {
            transaction.query(statement, &[]).await?;
        }
        transaction.commit().await?;
        Ok(Self { database, dialect })
    }

    pub(crate) async fn create(&self, owner: Uuid, input: PropertyFields) -> Result<Record> {
        let name = input
            .name
            .as_deref()
            .ok_or(Failure::Invalid(FieldError::Name))?;
        let formatting = Options {
            max_length: 255,
            ..Options::default()
        };
        if slugify(name, &formatting).is_empty() {
            return Err(Failure::Invalid(FieldError::InvalidName));
        }
        let now = Utc::now();
        let owner = owner.to_string();
        let mut columns = input.parameters();
        columns.extend([
            (identifier("id"), Parameter::Uuid(Uuid::new_v4())),
            (identifier("ownerId"), Parameter::Text(&owner)),
            (identifier("createdAt"), Parameter::Timestamp(now)),
            (identifier("updatedAt"), Parameter::Timestamp(now)),
        ]);
        insert_with_slug(
            &self.data(),
            &identifier("properties"),
            &identifier("slug"),
            name,
            &UniqueOptions {
                formatting,
                ..UniqueOptions::default()
            },
            &columns,
        )
        .await
        .map(record)
        .map_err(|error| match error {
            UniqueError::Lookup(error) => error.into(),
            UniqueError::Exhausted => Failure::Database,
        })
    }

    pub(crate) async fn read(&self, id: Uuid, viewer: Option<Uuid>) -> Result<Record> {
        let store = self.data();
        let row = store
            .find_by_id(&identifier("properties"), Parameter::Uuid(id))
            .await?;
        let row = row.ok_or(Failure::Missing)?;
        if !visible(&row, viewer) {
            return Err(Failure::Missing);
        }
        Ok(record(row))
    }

    pub(crate) async fn list(&self, filter_by: FilterProperties<'_>) -> Result<Vec<Record>> {
        let user = filter_by.viewer.map(|id| id.to_string());
        let mut filters = vec![Filter {
            column: identifier("deletedAt"),
            comparison: Comparison::IsNull,
        }];
        match (
            user.as_deref(),
            filter_by
                .status
                .filter(|status| !status.is_empty() && *status != "active"),
        ) {
            (Some(user), Some(status)) => {
                filters.push(equal("status", Parameter::Text(status)));
                filters.push(equal("ownerId", Parameter::Text(user)));
            }
            _ => filters.push(equal("status", Parameter::Text("active"))),
        }
        for (column, value) in [("type", filter_by.kind), ("city", filter_by.city)] {
            if let Some(value) = value.filter(|value| !value.is_empty()) {
                filters.push(equal(column, Parameter::Text(value)));
            }
        }
        let order = [order("createdAt", true), order("id", false)];
        let rows = self
            .data()
            .find_many(&identifier("properties"), &filters, &order, filter_by.page)
            .await?;
        Ok(rows.into_iter().map(record).collect())
    }

    pub(crate) async fn change(&self, id: Uuid, owner: Uuid, update: Mutation) -> Result<Record> {
        let dialect = self.dialect;
        with_transaction(self.database.as_ref(), move |transaction| {
            Box::pin(async move {
                let parent = lock_parent(transaction, dialect, id, true).await?;
                owned(parent.as_ref(), owner)?;
                let now = Utc::now();
                let fields = match update {
                    Mutation::Update(result) => Some(result.map_err(Failure::Invalid)?),
                    Mutation::Delete => None,
                };
                let mut columns = fields
                    .as_ref()
                    .map_or_else(Vec::new, |input| input.parameters());
                columns.push((identifier("updatedAt"), Parameter::Timestamp(now)));
                if fields.is_none() {
                    columns.push((identifier("deletedAt"), Parameter::Timestamp(now)));
                }
                let store = DataStore::in_transaction(transaction);
                store
                    .update_by_id(&identifier("properties"), Parameter::Uuid(id), &columns)
                    .await?
                    .map(record)
                    .ok_or(Failure::Missing)
            })
        })
        .await
    }

    pub(crate) async fn create_child(
        &self,
        id: Uuid,
        owner: Uuid,
        kind: ChildKind,
        input: std::result::Result<ChildFields, FieldError>,
    ) -> Result<Record> {
        let dialect = self.dialect;
        with_transaction(self.database.as_ref(), move |transaction| {
            Box::pin(async move {
                let parent = lock_parent(transaction, dialect, id, true).await?;
                owned(parent.as_ref(), owner)?;
                let input = input.map_err(Failure::Invalid)?;
                let now = Utc::now();
                let mut columns = input.parameters();
                columns.extend([
                    (identifier("id"), Parameter::Uuid(Uuid::new_v4())),
                    (identifier("propertyId"), Parameter::Uuid(id)),
                    (identifier("createdAt"), Parameter::Timestamp(now)),
                ]);
                let conflict = match kind {
                    ChildKind::Unit => {
                        columns.push((identifier("updatedAt"), Parameter::Timestamp(now)));
                        Vec::new()
                    }
                    ChildKind::Photo => Vec::new(),
                    ChildKind::Amenity => vec![identifier("propertyId"), identifier("code")],
                };
                let table = kind.table();
                let store = DataStore::in_transaction(transaction);
                let row = store
                    .create(&table, &columns, &conflict)
                    .await?
                    .ok_or(match kind {
                        ChildKind::Amenity => Failure::DuplicateAmenity,
                        _ => Failure::Database,
                    })?;
                if matches!(kind, ChildKind::Unit) {
                    let count = store
                        .count(&table, &[equal("propertyId", Parameter::Uuid(id))])
                        .await?;
                    let count = i64::try_from(count).map_err(|_| Failure::Database)?;
                    store
                        .update_by_id(
                            &identifier("properties"),
                            Parameter::Uuid(id),
                            &[
                                (identifier("unitCount"), Parameter::Integer(count)),
                                (identifier("updatedAt"), Parameter::Timestamp(now)),
                            ],
                        )
                        .await?
                        .ok_or(Failure::Missing)?;
                }
                Ok(record(row))
            })
        })
        .await
    }

    pub(crate) async fn list_children(
        &self,
        id: Uuid,
        viewer: Option<Uuid>,
        kind: ChildKind,
    ) -> Result<Vec<Record>> {
        let dialect = self.dialect;
        with_transaction(self.database.as_ref(), move |transaction| {
            Box::pin(async move {
                let parent = lock_parent(transaction, dialect, id, false)
                    .await?
                    .ok_or(Failure::Missing)?;
                if !visible(&parent, viewer) {
                    return Err(Failure::Missing);
                }
                let order = match kind {
                    ChildKind::Unit => vec![order("createdAt", false), order("id", false)],
                    ChildKind::Photo => vec![
                        order("position", false),
                        order("createdAt", false),
                        order("id", false),
                    ],
                    ChildKind::Amenity => vec![order("code", false)],
                };
                let store = DataStore::in_transaction(transaction);
                let rows = store
                    .find_all(
                        &kind.table(),
                        &[equal("propertyId", Parameter::Uuid(id))],
                        &order,
                    )
                    .await?;
                Ok(rows.into_iter().map(record).collect())
            })
        })
        .await
    }

    fn data(&self) -> DataStore<'static> {
        DataStore::new(Arc::clone(&self.database))
    }
}

async fn lock_parent(
    transaction: &mut dyn Transaction,
    dialect: Dialect,
    id: Uuid,
    writing: bool,
) -> std::result::Result<Option<Row>, DatabaseError> {
    let sql = match (dialect, writing) {
        (Dialect::Postgres, true) => "SELECT * FROM properties WHERE id = $1 FOR UPDATE",
        (Dialect::Postgres, false) => "SELECT * FROM properties WHERE id = $1 FOR SHARE",
        (Dialect::Sqlite, _) => "SELECT * FROM properties WHERE id = $1",
    };
    if dialect == Dialect::Sqlite && writing {
        transaction
            .query(
                "UPDATE properties SET \"updatedAt\" = \"updatedAt\" WHERE 0",
                &[],
            )
            .await?;
    }
    Ok(transaction
        .query(sql, &[Parameter::Uuid(id)])
        .await?
        .rows
        .into_iter()
        .next())
}

fn owned(row: Option<&Row>, user: Uuid) -> Result<()> {
    let row = row.filter(|row| !deleted(row)).ok_or(Failure::Missing)?;
    if owner_is(row, user) {
        Ok(())
    } else {
        Err(Failure::Forbidden)
    }
}

fn visible(row: &Row, viewer: Option<Uuid>) -> bool {
    !deleted(row)
        && (matches!(row.get("status"), Some(Cell::Text(status)) if status == "active")
            || viewer.is_some_and(|user| owner_is(row, user)))
}

fn owner_is(row: &Row, user: Uuid) -> bool {
    matches!(row.get("ownerId"), Some(Cell::Text(owner)) if Uuid::parse_str(owner).ok() == Some(user))
}

fn deleted(row: &Row) -> bool {
    !matches!(row.get("deletedAt"), Some(Cell::Null))
}

fn equal<'a>(column: &str, value: Parameter<'a>) -> Filter<'a> {
    Filter {
        column: identifier(column),
        comparison: Comparison::Equal(value),
    }
}

fn order(column: &str, descending: bool) -> Order {
    Order {
        column: identifier(column),
        descending,
    }
}

fn record(row: Row) -> Record {
    row.into_iter()
        .map(|(key, cell)| {
            let value = match cell {
                Cell::Text(raw)
                    if matches!(key.as_str(), "createdAt" | "updatedAt" | "deletedAt") =>
                {
                    Value::String(DateTime::parse_from_rfc3339(&raw).map_or(raw, |date| {
                        date.to_rfc3339_opts(SecondsFormat::Millis, true)
                    }))
                }
                Cell::Integer(raw) if key == "isAvailable" => Value::Bool(raw != 0),
                Cell::Boolean(raw) => Value::Bool(raw),
                Cell::Integer(raw) => Value::from(raw),
                Cell::Float(raw) => Value::from(raw),
                Cell::Text(raw) => Value::String(raw),
                Cell::Null | Cell::Bytes(_) | Cell::Json(_) => Value::Null,
            };
            (key, value)
        })
        .collect()
}
