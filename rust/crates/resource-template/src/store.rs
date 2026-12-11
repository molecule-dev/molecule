use std::{fmt::Write, sync::Arc};

use chrono::{DateTime, SecondsFormat, Utc};
use molecule_api::{
    data_store::{Comparison, DataStore, Filter, Identifier, Page},
    database::{
        Cell, Database, DatabaseError, ErrorKind, Parameter, ParameterType, Row, SqlDialect,
        migration::{CREATED_AT, UPDATED_AT, UUID_ID, ensure_postgres_defaults},
        with_transaction,
    },
};
use serde::Serialize;
use serde_json::{Map, Value};
use uuid::Uuid;

use crate::{Create, Template, Update};

const TABLE: &str = "resource-templates";

#[derive(Clone, Copy)]
pub enum Dialect {
    Sqlite,
    Postgres,
}

#[derive(Clone)]
pub struct TemplateStore {
    database: Arc<dyn Database>,
    dialect: Dialect,
}

#[derive(Default)]
pub struct TemplateQuery {
    pub viewer: Option<Uuid>,
    pub resource_type: Option<String>,
    pub public_only: bool,
    pub created_by: Option<Uuid>,
    pub tags: Vec<String>,
}

#[derive(Debug, Serialize)]
pub struct Paginated<T> {
    pub data: Vec<T>,
    pub total: u64,
    pub limit: u32,
    pub offset: u32,
}

impl TemplateStore {
    pub async fn open(
        database: Arc<dyn Database>,
        dialect: Dialect,
    ) -> Result<Self, DatabaseError> {
        let mut transaction = database.begin_schema(TABLE).await?;
        for statement in include_str!("schema.sql")
            .split(';')
            .map(str::trim)
            .filter(|sql| !sql.is_empty())
        {
            transaction.query(statement, &[]).await?;
        }
        ensure_postgres_defaults(
            transaction.as_mut(),
            &[(TABLE, &[UUID_ID, CREATED_AT, UPDATED_AT])],
        )
        .await?;
        transaction.commit().await?;
        Ok(Self { database, dialect })
    }

    /// Open using the database handle's reported [`SqlDialect`].
    pub async fn open_auto(database: Arc<dyn Database>) -> Result<Self, DatabaseError> {
        let dialect = match database.sql_dialect() {
            SqlDialect::Postgres => Dialect::Postgres,
            _ => Dialect::Sqlite,
        };
        Self::open(database, dialect).await
    }

    pub async fn create(
        &self,
        creator: Option<Uuid>,
        input: Create,
    ) -> Result<Template, DatabaseError> {
        let variables = json(input.variables)?;
        let tags = json(input.tags)?;
        let now = Utc::now();
        let result = self
            .data()
            .create(
                &column(TABLE),
                &[
                    ("id", Parameter::Uuid(Uuid::new_v4())),
                    ("resourceType", Parameter::Text(&input.resource_type)),
                    ("slug", Parameter::Text(&input.slug)),
                    ("name", Parameter::Text(&input.name)),
                    ("description", text(input.description.as_deref())),
                    ("snapshot", Parameter::Json(&input.snapshot)),
                    ("variables", Parameter::Json(&variables)),
                    ("tags", Parameter::Json(&tags)),
                    ("version", Parameter::Integer(1)),
                    ("isPublic", Parameter::Boolean(input.is_public)),
                    (
                        "createdBy",
                        creator.map_or(Parameter::Null(ParameterType::Uuid), Parameter::Uuid),
                    ),
                    ("createdAt", Parameter::Timestamp(now)),
                    ("updatedAt", Parameter::Timestamp(now)),
                ]
                .map(field),
                &[],
            )
            .await?;
        decode(result.ok_or_else(invalid_row)?)
    }

    pub async fn read(&self, id: Uuid) -> Result<Option<Template>, DatabaseError> {
        self.data()
            .find_by_id(&column(TABLE), Parameter::Uuid(id))
            .await?
            .map(decode)
            .transpose()
    }

    pub async fn read_by_slug(
        &self,
        resource_type: &str,
        slug: &str,
    ) -> Result<Option<Template>, DatabaseError> {
        self.data()
            .find_one(
                &column(TABLE),
                &[
                    equals("resourceType", Parameter::Text(resource_type)),
                    equals("slug", Parameter::Text(slug)),
                ],
            )
            .await?
            .map(decode)
            .transpose()
    }

    pub async fn update_owned(
        &self,
        id: Uuid,
        owner: Uuid,
        patch: Update,
    ) -> Result<Option<Template>, DatabaseError> {
        if patch.is_empty() {
            return Ok(self
                .read(id)
                .await?
                .filter(|template| template.can_edit(Some(owner))));
        }
        with_transaction(self.database.as_ref(), |transaction| {
            Box::pin(async move {
                let result = transaction.query(
                    r#"UPDATE "resource-templates" SET version = version + 1 WHERE id = $1 AND "createdBy" = $2 RETURNING id"#,
                    &[Parameter::Uuid(id), Parameter::Uuid(owner)],
                ).await?;
                if result.rows.is_empty() {
                    return Ok(None);
                }
                let variables = patch.variables.map(json).transpose()?;
                let tags = patch.tags.map(json).transpose()?;
                let mut fields = Vec::new();
                fields.extend(patch.name.as_deref().map(|name| field(("name", Parameter::Text(name)))));
                fields.extend(patch.description.as_ref().map(|description| field(("description", text(description.as_deref())))));
                fields.extend(patch.snapshot.as_ref().map(|value| field(("snapshot", Parameter::Json(value)))));
                fields.extend(variables.as_ref().map(|value| field(("variables", Parameter::Json(value)))));
                fields.extend(tags.as_ref().map(|value| field(("tags", Parameter::Json(value)))));
                fields.extend(patch.is_public.map(|value| field(("isPublic", Parameter::Boolean(value)))));
                fields.push(field(("updatedAt", Parameter::Timestamp(Utc::now()))));
                DataStore::in_transaction(transaction)
                    .update_by_id(&column(TABLE), Parameter::Uuid(id), &fields).await?
                    .map(decode).transpose()
            })
        }).await
    }

    pub async fn delete_owned(&self, id: Uuid, owner: Uuid) -> Result<bool, DatabaseError> {
        let count = self
            .data()
            .delete_count(
                &column(TABLE),
                &[
                    equals("id", Parameter::Uuid(id)),
                    equals("createdBy", Parameter::Uuid(owner)),
                ],
            )
            .await?;
        Ok(count > 0)
    }

    pub async fn list(
        &self,
        query: &TemplateQuery,
        page: Page,
    ) -> Result<Paginated<Template>, DatabaseError> {
        let limit = page.limit.get().min(500);
        let tags = (!query.tags.is_empty())
            .then(|| json(&query.tags))
            .transpose()?;
        let mut values = Vec::new();
        let mut sql = String::from(
            r#"WITH visible AS (SELECT * FROM "resource-templates" WHERE ("isPublic" = TRUE"#,
        );
        if let Some(viewer) = query.viewer.filter(|_| !query.public_only) {
            append_bind(
                &mut sql,
                &mut values,
                r#" OR "createdBy" = "#,
                Parameter::Uuid(viewer),
            );
        }
        sql.push(')');
        if let Some(resource_type) = query
            .resource_type
            .as_deref()
            .filter(|value| !value.is_empty())
        {
            append_bind(
                &mut sql,
                &mut values,
                r#" AND "resourceType" = "#,
                Parameter::Text(resource_type),
            );
        }
        if let Some(creator) = query.created_by {
            append_bind(
                &mut sql,
                &mut values,
                r#" AND "createdBy" = "#,
                Parameter::Uuid(creator),
            );
        }
        if let Some(tags) = tags.as_ref() {
            let (predicate, close) = match self.dialect {
                Dialect::Sqlite => (
                    " AND EXISTS (SELECT 1 FROM json_each(tags) AS own JOIN json_each(",
                    ") AS wanted ON wanted.value = own.value)",
                ),
                Dialect::Postgres => (
                    " AND EXISTS (SELECT 1 FROM jsonb_array_elements_text(tags) AS own(value) JOIN jsonb_array_elements_text(",
                    ") AS wanted(value) ON wanted.value = own.value)",
                ),
            };
            append_bind(&mut sql, &mut values, predicate, Parameter::Json(tags));
            sql.push_str(close);
        }
        sql.push_str(
            r#") SELECT results.*, totals.row_total FROM
            (SELECT COUNT(*) AS row_total FROM visible) AS totals
            LEFT JOIN (SELECT * FROM visible ORDER BY "createdAt" DESC, id DESC"#,
        );
        append_bind(
            &mut sql,
            &mut values,
            " LIMIT ",
            Parameter::Integer(i64::from(limit)),
        );
        append_bind(
            &mut sql,
            &mut values,
            " OFFSET ",
            Parameter::Integer(i64::from(page.offset)),
        );
        sql.push_str(r#") AS results ON TRUE ORDER BY results."createdAt" DESC, results.id DESC"#);
        let rows = self.database.query(&sql, &values).await?.rows;
        let total = match rows.first().and_then(|row| row.get("row_total")) {
            Some(Cell::Integer(total)) => u64::try_from(*total).map_err(|_| invalid_row())?,
            _ => return Err(invalid_row()),
        };
        let data = rows
            .into_iter()
            .filter(|row| row.get("id").is_some_and(|value| value != &Cell::Null))
            .map(decode)
            .collect::<Result<_, _>>()?;
        Ok(Paginated {
            data,
            total,
            limit,
            offset: page.offset,
        })
    }

    fn data(&self) -> DataStore<'static> {
        DataStore::new(self.database.clone())
    }
}

fn append_bind<'a>(
    sql: &mut String,
    values: &mut Vec<Parameter<'a>>,
    clause: &str,
    value: Parameter<'a>,
) {
    values.push(value);
    write!(sql, "{clause}${}", values.len()).expect("writing fixed template filter to string");
}

fn field<'a>((name, value): (&str, Parameter<'a>)) -> (Identifier, Parameter<'a>) {
    (column(name), value)
}

fn equals<'a>(name: &str, value: Parameter<'a>) -> Filter<'a> {
    Filter {
        column: column(name),
        comparison: Comparison::Equal(value),
    }
}

fn column(name: &str) -> Identifier {
    Identifier::new(name).expect("fixed template table or column")
}

fn text(value: Option<&str>) -> Parameter<'_> {
    value.map_or(Parameter::Null(ParameterType::Text), Parameter::Text)
}

fn json(value: impl Serialize) -> Result<Value, DatabaseError> {
    serde_json::to_value(value).map_err(|_| invalid_row())
}

fn decode(row: Row) -> Result<Template, DatabaseError> {
    let record = row
        .into_iter()
        .map(|(key, value)| {
            let value = match value {
                Cell::Null => Value::Null,
                Cell::Boolean(value) => Value::Bool(value),
                Cell::Integer(value) if key == "isPublic" => Value::Bool(value != 0),
                Cell::Integer(value) => Value::from(value),
                Cell::Text(value) if matches!(key.as_str(), "snapshot" | "variables" | "tags") => {
                    serde_json::from_str(&value).map_err(|_| invalid_row())?
                }
                Cell::Text(value) if matches!(key.as_str(), "createdAt" | "updatedAt") => {
                    DateTime::parse_from_rfc3339(&value).map_or(Value::String(value), |time| {
                        Value::String(
                            time.with_timezone(&Utc)
                                .to_rfc3339_opts(SecondsFormat::Millis, true),
                        )
                    })
                }
                Cell::Text(value) => Value::String(value),
                Cell::Json(value) => value,
                _ => return Err(invalid_row()),
            };
            Ok((key, value))
        })
        .collect::<Result<Map<_, _>, _>>()?;
    serde_json::from_value(Value::Object(record)).map_err(|_| invalid_row())
}

fn invalid_row() -> DatabaseError {
    DatabaseError::new(ErrorKind::Decode, None, None)
}
