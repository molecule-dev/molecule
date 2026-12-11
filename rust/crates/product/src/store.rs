use std::sync::Arc;

use chrono::{DateTime, SecondsFormat, Utc};
use molecule_api::{
    data_store::{Comparison, DataStore, Filter, Identifier, Order, Page},
    database::{Cell, Database, DatabaseError, ErrorKind, Parameter, ParameterType, Row},
};
use molecule_api_utilities::slug::{Options, UniqueError, UniqueOptions, insert_with_slug};
use serde_json::{Map, Value};
use uuid::Uuid;

pub(crate) type Record = Map<String, Value>;
pub(crate) type Fields<'a> = Vec<(Identifier, Parameter<'a>)>;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Dialect {
    Sqlite,
    Postgres,
}

#[derive(Clone)]
pub struct ProductStore {
    database: Arc<dyn Database>,
    dialect: Dialect,
}

impl ProductStore {
    pub async fn open(
        database: Arc<dyn Database>,
        dialect: Dialect,
    ) -> Result<Self, DatabaseError> {
        let schema = match dialect {
            Dialect::Sqlite => include_str!("../schema/sqlite.sql"),
            Dialect::Postgres => include_str!("../schema/postgresql.sql"),
        };
        let mut transaction = database.begin_schema("products").await?;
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

    pub(crate) async fn create(
        &self,
        name: &str,
        mut fields: Fields<'_>,
    ) -> Result<Record, DatabaseError> {
        let now = Utc::now();
        fields.extend([
            (column("id"), Parameter::Uuid(Uuid::new_v4())),
            (column("createdAt"), Parameter::Timestamp(now)),
            (column("updatedAt"), Parameter::Timestamp(now)),
        ]);
        insert_with_slug(
            &self.data(),
            &column("products"),
            &column("slug"),
            name,
            &UniqueOptions {
                formatting: slug_options(),
                ..UniqueOptions::default()
            },
            &fields,
        )
        .await
        .map(record)
        .map_err(|error| match error {
            UniqueError::Lookup(error) => error,
            UniqueError::Exhausted => DatabaseError::new(ErrorKind::UniqueViolation, None, None),
        })
    }

    pub(crate) async fn patch(
        &self,
        id: Uuid,
        mut fields: Fields<'_>,
    ) -> Result<Option<Record>, DatabaseError> {
        fields.push((column("updatedAt"), Parameter::Timestamp(Utc::now())));
        self.data()
            .update_where(&column("products"), &active(id), &fields)
            .await
            .map(|rows| rows.into_iter().next().map(record))
    }

    pub(crate) async fn delete(&self, id: Uuid) -> Result<bool, DatabaseError> {
        let now = Utc::now();
        self.data()
            .update_count(
                &column("products"),
                &active(id),
                &[
                    (column("deletedAt"), Parameter::Timestamp(now)),
                    (column("updatedAt"), Parameter::Timestamp(now)),
                ],
            )
            .await
            .map(|count| count > 0)
    }

    pub(crate) async fn read(&self, id: Uuid) -> Result<Option<Record>, DatabaseError> {
        self.data()
            .find_one(&column("products"), &active(id))
            .await
            .map(|row| row.map(record))
    }

    pub(crate) async fn list(
        &self,
        status: Option<&str>,
        page: Page,
    ) -> Result<Vec<Record>, DatabaseError> {
        let mut filters = vec![available()];
        if let Some(status) = status.filter(|status| !status.is_empty()) {
            filters.push(equal("status", Parameter::Text(status)));
        }
        self.data()
            .find_many(
                &column("products"),
                &filters,
                &[Order {
                    column: column("createdAt"),
                    descending: true,
                }],
                page,
            )
            .await
            .map(records)
    }

    pub(crate) async fn variants(&self, id: Uuid) -> Result<Vec<Record>, DatabaseError> {
        self.data()
            .find_all(
                &column("product_variants"),
                &[equal("productId", Parameter::Uuid(id))],
                &[Order {
                    column: column("createdAt"),
                    descending: false,
                }],
            )
            .await
            .map(records)
    }

    pub(crate) async fn add_variant(
        &self,
        product: Uuid,
        mut fields: Fields<'_>,
    ) -> Result<Option<Record>, DatabaseError> {
        let mut transaction = self.database.begin().await?;
        let params = &[Parameter::Uuid(product)];
        let has_product = match self.dialect {
            Dialect::Postgres => !transaction.query(
                "SELECT id FROM products WHERE id = $1 AND \"deletedAt\" IS NULL FOR UPDATE",
                params,
            ).await?.rows.is_empty(),
            Dialect::Sqlite => transaction.query(
                "UPDATE products SET \"updatedAt\" = \"updatedAt\" WHERE id = $1 AND \"deletedAt\" IS NULL",
                params,
            ).await?.row_count == Some(1),
        };
        if !has_product {
            return Ok(None);
        }
        let now = Utc::now();
        fields.extend([
            (column("id"), Parameter::Uuid(Uuid::new_v4())),
            (column("productId"), Parameter::Uuid(product)),
            (column("createdAt"), Parameter::Timestamp(now)),
            (column("updatedAt"), Parameter::Timestamp(now)),
        ]);
        let created = DataStore::in_transaction(transaction.as_mut())
            .create(&column("product_variants"), &fields, &[])
            .await?
            .map(record);
        transaction.commit().await?;
        Ok(created)
    }

    fn data(&self) -> DataStore<'static> {
        DataStore::new(Arc::clone(&self.database))
    }
}

pub(crate) fn slug_options() -> Options<'static> {
    // Reserve enough room for the separator and a retry suffix in VARCHAR(255).
    Options {
        max_length: 242,
        ..Options::default()
    }
}

pub(crate) fn column(name: &str) -> Identifier {
    Identifier::new(name).expect("product columns are static identifiers")
}

pub(crate) fn optional_text(value: Option<&str>) -> Parameter<'_> {
    value.map_or(Parameter::Null(ParameterType::Text), Parameter::Text)
}

pub(crate) fn optional_int(value: Option<i64>) -> Parameter<'static> {
    value.map_or(Parameter::Null(ParameterType::Integer), Parameter::Integer)
}

fn equal<'a>(name: &str, value: Parameter<'a>) -> Filter<'a> {
    Filter {
        column: column(name),
        comparison: Comparison::Equal(value),
    }
}

fn available() -> Filter<'static> {
    Filter {
        column: column("deletedAt"),
        comparison: Comparison::IsNull,
    }
}

fn active(id: Uuid) -> [Filter<'static>; 2] {
    [equal("id", Parameter::Uuid(id)), available()]
}

fn records(rows: Vec<Row>) -> Vec<Record> {
    rows.into_iter().map(record).collect()
}

fn record(row: Row) -> Record {
    row.into_iter()
        .map(|(key, cell)| {
            let value = match cell {
                Cell::Text(value) if key.ends_with("At") => {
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
