use std::sync::Arc;

use chrono::Utc;
use molecule_api::{
    data_store::{Comparison, DataStore, Filter, Identifier, Order},
    database::{
        Cell, Database, DatabaseError, ErrorKind, Parameter, ParameterType, Row, Transaction,
        with_transaction,
    },
};
use molecule_api_utilities::slug::{Options, UniqueOptions, insert_with_slug};
use serde_json::{Map, Value, json};
use uuid::Uuid;

use crate::model::{NewProject, Patch, Project};

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Dialect {
    Sqlite,
    Postgres,
}

#[derive(Clone)]
pub struct ProjectStore {
    database: Arc<dyn Database>,
    dialect: Dialect,
}

impl ProjectStore {
    pub async fn open(
        database: Arc<dyn Database>,
        dialect: Dialect,
    ) -> Result<Self, DatabaseError> {
        let schema = match dialect {
            Dialect::Sqlite => include_str!("../schema/sqlite.sql"),
            Dialect::Postgres => include_str!("../schema/postgresql.sql"),
        };
        with_transaction(database.as_ref(), |transaction| {
            Box::pin(async move {
                for statement in schema
                    .split(';')
                    .map(str::trim)
                    .filter(|statement| !statement.is_empty())
                {
                    transaction.query(statement, &[]).await?;
                }
                match dialect {
                    Dialect::Postgres => {
                        transaction
                            .query("ALTER TABLE projects ADD COLUMN IF NOT EXISTS \"productionRegion\" TEXT", &[])
                            .await?;
                    }
                    Dialect::Sqlite => {
                        let column = transaction
                            .query("SELECT name FROM pragma_table_info('projects') WHERE name = 'productionRegion'", &[])
                            .await?;
                        if column.rows.is_empty() {
                            transaction
                                .query("ALTER TABLE projects ADD COLUMN \"productionRegion\" TEXT", &[])
                                .await?;
                        }
                    }
                }
                Ok::<_, DatabaseError>(())
            })
        })
        .await?;
        Ok(Self { database, dialect })
    }

    pub(crate) async fn create(
        &self,
        user: Uuid,
        input: NewProject,
    ) -> Result<Project, DatabaseError> {
        let user = user.to_string();
        let packages = json!(input.packages);
        let empty = json!({});
        let now = Utc::now();
        let fields = [
            bind("id", Parameter::Uuid(Uuid::new_v4())),
            bind("userId", Parameter::Text(&user)),
            bind("name", Parameter::Text(&input.name)),
            bind("projectType", Parameter::Text(input.project_type.wire())),
            bind("framework", text(input.framework.as_deref())),
            bind("packages", Parameter::Json(&packages)),
            bind("productionRegion", text(input.production_region.as_deref())),
            bind("envVars", Parameter::Json(&empty)),
            bind("settings", Parameter::Json(&empty)),
            bind("sandboxStatus", Parameter::Text("stopped")),
            bind("createdAt", Parameter::Timestamp(now)),
            bind("updatedAt", Parameter::Timestamp(now)),
        ];
        let config = UniqueOptions {
            formatting: Options {
                max_length: 255,
                ..Options::default()
            },
            fallback: "project",
            ..UniqueOptions::default()
        };
        let store = DataStore::new(self.database.clone());
        let row = insert_with_slug(
            &store,
            &identifier("projects"),
            &identifier("slug"),
            &input.name,
            &config,
            &fields,
        )
        .await
        .map_err(|_| DatabaseError::new(ErrorKind::Query, None, None))?;
        decode(row)
    }

    pub(crate) async fn list(&self, user: Uuid) -> Result<Vec<Project>, DatabaseError> {
        let user = user.to_string();
        let store = DataStore::new(self.database.clone());
        let filters = [equal("userId", Parameter::Text(&user))];
        let order = ["updatedAt", "id"].map(|column| Order {
            column: identifier(column),
            descending: true,
        });
        store
            .find_all(&identifier("projects"), &filters, &order)
            .await?
            .into_iter()
            .map(decode)
            .collect()
    }

    pub(crate) async fn get(&self, user: Uuid, id: Uuid) -> Result<Option<Project>, DatabaseError> {
        let store = DataStore::new(self.database.clone());
        let user = user.to_string();
        store
            .find_one(
                &identifier("projects"),
                &[
                    equal("id", Parameter::Uuid(id)),
                    equal("userId", Parameter::Text(&user)),
                ],
            )
            .await?
            .map(decode)
            .transpose()
    }

    pub(crate) async fn update(
        &self,
        user: Uuid,
        id: Uuid,
        patch: Patch,
    ) -> Result<Option<Project>, DatabaseError> {
        let dialect = self.dialect;
        with_transaction(self.database.as_ref(), move |transaction| {
            Box::pin(async move {
                let Some(current) = locked_project(transaction, dialect, user, id).await? else {
                    return Ok(None);
                };
                let mut values = vec![bind("updatedAt", Parameter::Timestamp(Utc::now()))];
                for (column, supplied) in [
                    ("name", patch.name.as_deref().map(Some)),
                    ("framework", patch.framework.as_ref().map(Option::as_deref)),
                    ("sandboxId", patch.sandbox_id.as_ref().map(Option::as_deref)),
                    (
                        "templateSlug",
                        patch.template_slug.as_ref().map(Option::as_deref),
                    ),
                    (
                        "projectType",
                        patch.project_type.map(|value| Some(value.wire())),
                    ),
                    (
                        "sandboxStatus",
                        patch.sandbox_status.map(|value| Some(value.wire())),
                    ),
                ] {
                    if let Some(value) = supplied {
                        values.push(bind(column, text(value)));
                    }
                }
                let settings = patch.settings.map(|values| {
                    let mut previous = current.settings;
                    previous.extend(values);
                    Value::Object(previous)
                });
                let env = patch.env_vars.map(|values| {
                    let mut previous = current.env_vars;
                    previous.extend(values);
                    json!(previous)
                });
                let packages = patch.packages.map(|value| json!(value));
                let branding = patch
                    .branding_spec
                    .as_ref()
                    .and_then(|value| value.as_ref())
                    .map(|value| json!(value));
                for (column, value) in [
                    ("settings", settings.as_ref()),
                    ("envVars", env.as_ref()),
                    ("packages", packages.as_ref()),
                ] {
                    if let Some(value) = value {
                        values.push(bind(column, Parameter::Json(value)));
                    }
                }
                if patch.branding_spec.is_some() {
                    values.push(bind(
                        "brandingSpec",
                        branding
                            .as_ref()
                            .map_or(Parameter::Null(ParameterType::Json), Parameter::Json),
                    ));
                }
                let store = DataStore::in_transaction(transaction);
                store
                    .update_by_id(&identifier("projects"), Parameter::Uuid(id), &values)
                    .await?
                    .map(decode)
                    .transpose()
            })
        })
        .await
    }

    pub(crate) async fn remove(&self, user: Uuid, id: Uuid) -> Result<bool, DatabaseError> {
        let result = self
            .database
            .query(
                "DELETE FROM projects WHERE id = $1 AND \"userId\" = $2 RETURNING id",
                &[Parameter::Uuid(id), Parameter::Text(&user.to_string())],
            )
            .await?;
        Ok(!result.rows.is_empty())
    }
}

async fn locked_project(
    transaction: &mut dyn Transaction,
    dialect: Dialect,
    user: Uuid,
    id: Uuid,
) -> Result<Option<Project>, DatabaseError> {
    let user = user.to_string();
    let args = [Parameter::Uuid(id), Parameter::Text(&user)];
    let sql = match dialect {
        Dialect::Postgres => "SELECT * FROM projects WHERE id = $1 AND \"userId\" = $2 FOR UPDATE",
        Dialect::Sqlite => {
            transaction
                .query(
                    "UPDATE projects SET \"updatedAt\" = \"updatedAt\" WHERE 0",
                    &[],
                )
                .await?;
            "SELECT * FROM projects WHERE id = $1 AND \"userId\" = $2"
        }
    };
    transaction
        .query(sql, &args)
        .await?
        .rows
        .into_iter()
        .next()
        .map(decode)
        .transpose()
}

fn identifier(value: &str) -> Identifier {
    Identifier::new(value).expect("known project column")
}

fn bind<'a>(field: &str, parameter: Parameter<'a>) -> (Identifier, Parameter<'a>) {
    (identifier(field), parameter)
}

fn text(value: Option<&str>) -> Parameter<'_> {
    value.map_or(Parameter::Null(ParameterType::Text), Parameter::Text)
}

fn equal<'a>(field: &str, parameter: Parameter<'a>) -> Filter<'a> {
    Filter {
        column: identifier(field),
        comparison: Comparison::Equal(parameter),
    }
}

fn decode(row: Row) -> Result<Project, DatabaseError> {
    let mut output = Map::new();
    let invalid = || DatabaseError::new(ErrorKind::Decode, None, None);
    for (name, cell) in row {
        let value = if matches!(name.as_str(), "envVars" | "settings") {
            let value = match cell {
                Cell::Json(value) => value,
                Cell::Text(value) => serde_json::from_str(&value).unwrap_or(Value::Null),
                _ => Value::Null,
            };
            Value::Object(value.as_object().cloned().unwrap_or_default())
        } else {
            match cell {
                Cell::Null => Value::Null,
                Cell::Json(value) => value,
                Cell::Text(value) if matches!(name.as_str(), "packages" | "brandingSpec") => {
                    serde_json::from_str(&value).map_err(|_| invalid())?
                }
                Cell::Text(value) => Value::String(value),
                _ => return Err(invalid()),
            }
        };
        output.insert(name, value);
    }
    serde_json::from_value(Value::Object(output)).map_err(|_| invalid())
}
