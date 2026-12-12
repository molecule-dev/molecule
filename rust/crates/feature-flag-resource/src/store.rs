use std::sync::Arc;

use chrono::{NaiveDateTime, SecondsFormat, Utc};
use molecule_api::data_store::{Comparison, DataStore, Filter, Identifier, Order, Page};
use molecule_api::database::{
    Cell, Database, DatabaseError, ErrorKind, Parameter, ParameterType, Row, SqlDialect,
};
use serde::de::DeserializeOwned;
use serde_json::{Map, Value};
use uuid::Uuid;

use crate::{CreateFlag, CreateRule, Flag, FlagPage, FlagQuery, PatchFlag, Rule};

const FLAGS: &str = "feature_flags";
const RULES: &str = "feature_flag_targeting_rules";
const FLAGS_SCHEMA: &str = r#"CREATE TABLE IF NOT EXISTS feature_flags (
        id UUID PRIMARY KEY DEFAULT {uuid} NOT NULL, user_id UUID NOT NULL, project_id UUID,
        key VARCHAR(120) NOT NULL, name VARCHAR(255) NOT NULL, description TEXT,
        flag_type VARCHAR(32) NOT NULL DEFAULT 'boolean'
            CHECK (flag_type IN ('boolean','multivariate','string','number')),
        default_value JSONB, rollout_percentage SMALLINT NOT NULL DEFAULT 0
            CHECK (rollout_percentage BETWEEN 0 AND 100),
        is_enabled BOOLEAN NOT NULL DEFAULT false, state VARCHAR(20) NOT NULL DEFAULT 'off'
            CHECK (state IN ('on','off','killed','scheduled')),
        environment VARCHAR(64) NOT NULL DEFAULT 'production', stale_days SMALLINT NOT NULL DEFAULT 30
            CHECK (stale_days >= 0),
        created_at TIMESTAMPTZ NOT NULL DEFAULT {timestamp},
        updated_at TIMESTAMPTZ NOT NULL DEFAULT {timestamp},
        UNIQUE (user_id, project_id, key, environment)
    )"#;
const RULES_SCHEMA: &str = r#"CREATE TABLE IF NOT EXISTS feature_flag_targeting_rules (
        id UUID PRIMARY KEY DEFAULT {uuid} NOT NULL,
        flag_id UUID NOT NULL REFERENCES feature_flags(id) ON DELETE CASCADE,
        attribute VARCHAR(120) NOT NULL, operator VARCHAR(40) NOT NULL, value JSONB, serve_value JSONB,
        priority INTEGER NOT NULL DEFAULT 100 CHECK (priority BETWEEN 0 AND 10000), description TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT {timestamp}
    )"#;
const INDEXES: [&str; 5] = [
    "CREATE UNIQUE INDEX IF NOT EXISTS feature_flags_unscoped_key_index
        ON feature_flags (user_id, environment, key) WHERE project_id IS NULL",
    "CREATE INDEX IF NOT EXISTS feature_flags_project_id_index ON feature_flags (project_id)",
    "CREATE INDEX IF NOT EXISTS feature_flags_state_index ON feature_flags (state)",
    "CREATE INDEX IF NOT EXISTS feature_flags_environment_index ON feature_flags (environment)",
    "CREATE INDEX IF NOT EXISTS feature_flag_targeting_rules_flag_priority_index
        ON feature_flag_targeting_rules (flag_id, priority)",
];

fn schema_defaults(dialect: SqlDialect) -> (&'static str, &'static str) {
    match dialect {
        SqlDialect::Sqlite => (
            "(lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-' ||\
                '4' || substr(hex(randomblob(2)), 2) || '-' || substr('89ab', 1 + (random() & 3), 1) ||\
                substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6))))",
            "(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))",
        ),
        SqlDialect::Postgres | SqlDialect::DuckDb => ("gen_random_uuid()", "current_timestamp"),
        SqlDialect::Mysql => ("(uuid())", "current_timestamp"),
    }
}

/// Administrative persistence for feature flags and their targeting rules.
pub struct FeatureFlags {
    data: DataStore<'static>,
    flags: Identifier,
    rules: Identifier,
}

impl FeatureFlags {
    /// Create the owner-scoped administrative tables and targeting-rule index.
    /// The feature flag provider bond can use a separate definitions table.
    pub async fn open(database: Arc<dyn Database>) -> Result<Self, DatabaseError> {
        let dialect = database.sql_dialect();
        let (uuid, timestamp) = schema_defaults(dialect);
        let mut transaction = database.begin().await?;
        if dialect == SqlDialect::Postgres {
            transaction
                .query(
                    "SELECT 1 FROM pg_advisory_xact_lock(hashtextextended('molecule.feature_flags.schema', 0))",
                    &[],
                )
                .await?;
        }
        for template in [FLAGS_SCHEMA, RULES_SCHEMA] {
            let statement = template
                .replace("{uuid}", uuid)
                .replace("{timestamp}", timestamp);
            transaction.query(&statement, &[]).await?;
        }
        for statement in INDEXES {
            transaction.query(statement, &[]).await?;
        }
        transaction.commit().await?;
        Ok(Self {
            data: DataStore::new(database),
            flags: name(FLAGS),
            rules: name(RULES),
        })
    }

    /// List matching flags belonging to the caller.
    pub async fn list(&self, user: Uuid, query: FlagQuery) -> Result<FlagPage, DatabaseError> {
        let mut filters = vec![owner(user)];
        if let Some(project_id) = query.project_id {
            filters.push(equal("project_id", Parameter::Uuid(project_id)));
        }
        if let Some(environment) = query.environment.as_deref() {
            filters.push(equal("environment", Parameter::Text(environment)));
        }
        if let Some(state) = query.state {
            filters.push(equal("state", Parameter::Text(state.as_str())));
        }
        let limit = query
            .limit
            .min(std::num::NonZeroU32::new(200).expect("fixed limit is positive"));
        let page = Page {
            limit,
            offset: (query.page.get() - 1).saturating_mul(limit.get()),
        };
        let order = [
            Order {
                column: name("updated_at"),
                descending: true,
            },
            Order {
                column: name("created_at"),
                descending: true,
            },
            Order {
                column: name("id"),
                descending: true,
            },
        ];
        let (rows, total) = self
            .data
            .find_many_with_count(&self.flags, &filters, &order, page)
            .await?;
        Ok(FlagPage {
            data: rows.into_iter().map(flag).collect::<Result<_, _>>()?,
            total,
            page: query.page.get(),
            limit: limit.get(),
        })
    }

    /// Fetch one flag if it belongs to the caller.
    pub async fn get(&self, user: Uuid, id: Uuid) -> Result<Option<Flag>, DatabaseError> {
        self.data
            .find_one(&self.flags, &owned(user, id))
            .await?
            .map(flag)
            .transpose()
    }

    /// Create a flag for the caller, including the default environment and lifecycle state.
    pub async fn create(&self, user: Uuid, input: CreateFlag) -> Result<Flag, DatabaseError> {
        let now = Utc::now();
        let value = input
            .default_value
            .filter(|value| !value.is_null())
            .unwrap_or(Value::Bool(false));
        let fields = [
            (name("id"), Parameter::Uuid(Uuid::new_v4())),
            (name("user_id"), Parameter::Uuid(user)),
            (
                name("project_id"),
                input
                    .project_id
                    .map_or(Parameter::Null(ParameterType::Uuid), Parameter::Uuid),
            ),
            (name("key"), Parameter::Text(&input.key)),
            (name("name"), Parameter::Text(&input.name)),
            (
                name("description"),
                optional_text(input.description.as_deref()),
            ),
            (
                name("flag_type"),
                Parameter::Text(input.flag_type.unwrap_or_default().as_str()),
            ),
            (name("default_value"), Parameter::Json(&value)),
            (
                name("rollout_percentage"),
                Parameter::Integer(i64::from(input.rollout_percentage.unwrap_or(0))),
            ),
            (
                name("is_enabled"),
                Parameter::Boolean(input.is_enabled.unwrap_or(false)),
            ),
            (name("state"), Parameter::Text("off")),
            (
                name("environment"),
                Parameter::Text(input.environment.as_deref().unwrap_or("production")),
            ),
            (
                name("stale_days"),
                Parameter::Integer(i64::from(input.stale_days.unwrap_or(30))),
            ),
            (name("created_at"), Parameter::Timestamp(now)),
            (name("updated_at"), Parameter::Timestamp(now)),
        ];
        flag(
            self.data
                .create(&self.flags, &fields, &[])
                .await?
                .ok_or_else(decode_error)?,
        )
    }

    /// Update mutable fields only when the flag belongs to the caller.
    pub async fn update(
        &self,
        user: Uuid,
        id: Uuid,
        patch: PatchFlag,
    ) -> Result<Option<Flag>, DatabaseError> {
        let mut fields = Vec::new();
        for (field, value) in [
            ("name", patch.name.as_deref()),
            ("description", patch.description.as_deref()),
            ("state", patch.state.map(|state| state.as_str())),
            ("environment", patch.environment.as_deref()),
        ] {
            if let Some(value) = value {
                fields.push((name(field), Parameter::Text(value)));
            }
        }
        if let Some(value) = patch.default_value.as_ref() {
            fields.push((name("default_value"), Parameter::Json(value)));
        }
        if let Some(value) = patch.rollout_percentage {
            fields.push((
                name("rollout_percentage"),
                Parameter::Integer(i64::from(value)),
            ));
        }
        if let Some(value) = patch.stale_days {
            fields.push((name("stale_days"), Parameter::Integer(i64::from(value))));
        }
        if let Some(value) = patch.is_enabled {
            fields.push((name("is_enabled"), Parameter::Boolean(value)));
        }
        if fields.is_empty() {
            return self.get(user, id).await;
        }
        self.data
            .update_where(&self.flags, &owned(user, id), &fields)
            .await?
            .into_iter()
            .next()
            .map(flag)
            .transpose()
    }

    /// Delete one flag owned by the caller and its dependent targeting rules.
    pub async fn delete(&self, user: Uuid, id: Uuid) -> Result<bool, DatabaseError> {
        Ok(!self
            .data
            .delete_where(&self.flags, &owned(user, id))
            .await?
            .is_empty())
    }

    /// Read rules in priority order if the caller owns the flag.
    pub async fn list_rules(
        &self,
        user: Uuid,
        id: Uuid,
    ) -> Result<Option<Vec<Rule>>, DatabaseError> {
        if !self.exists(user, id).await? {
            return Ok(None);
        }
        let order = [
            Order {
                column: name("priority"),
                descending: false,
            },
            Order {
                column: name("created_at"),
                descending: false,
            },
        ];
        let rules = self
            .data
            .find_all(&self.rules, &[parent(id)], &order)
            .await?;
        Ok(Some(rules.into_iter().map(rule).collect::<Result<_, _>>()?))
    }

    /// Create a rule for a flag owned by the caller.
    pub async fn add_rule(
        &self,
        user: Uuid,
        id: Uuid,
        input: CreateRule,
    ) -> Result<Option<Rule>, DatabaseError> {
        if !self.exists(user, id).await? {
            return Ok(None);
        }
        let fields = [
            (name("id"), Parameter::Uuid(Uuid::new_v4())),
            (name("flag_id"), Parameter::Uuid(id)),
            (name("attribute"), Parameter::Text(&input.attribute)),
            (name("operator"), Parameter::Text(&input.operator)),
            (name("value"), optional_json(input.value.as_ref())),
            (
                name("serve_value"),
                optional_json(input.serve_value.as_ref()),
            ),
            (
                name("priority"),
                Parameter::Integer(i64::from(input.priority.unwrap_or(100))),
            ),
            (
                name("description"),
                optional_text(input.description.as_deref()),
            ),
            (name("created_at"), Parameter::Timestamp(Utc::now())),
        ];
        match self.data.create(&self.rules, &fields, &[]).await {
            Ok(row) => row.map(rule).transpose(),
            Err(error) if error.kind() == ErrorKind::ForeignKeyViolation => Ok(None),
            Err(error) => Err(error),
        }
    }

    /// Delete a rule of the requested flag when the caller owns that flag.
    pub async fn delete_rule(
        &self,
        user: Uuid,
        id: Uuid,
        rule: Uuid,
    ) -> Result<bool, DatabaseError> {
        if !self.exists(user, id).await? {
            return Ok(false);
        }
        Ok(!self
            .data
            .delete_where(
                &self.rules,
                &[parent(id), equal("id", Parameter::Uuid(rule))],
            )
            .await?
            .is_empty())
    }

    async fn exists(&self, user: Uuid, id: Uuid) -> Result<bool, DatabaseError> {
        Ok(self
            .data
            .find_one(&self.flags, &owned(user, id))
            .await?
            .is_some())
    }
}

fn name(value: &'static str) -> Identifier {
    Identifier::new(value).expect("fixed SQL identifier")
}

fn equal<'a>(column: &'static str, parameter: Parameter<'a>) -> Filter<'a> {
    Filter {
        column: name(column),
        comparison: Comparison::Equal(parameter),
    }
}

fn owner(user: Uuid) -> Filter<'static> {
    equal("user_id", Parameter::Uuid(user))
}

fn owned(user: Uuid, id: Uuid) -> [Filter<'static>; 2] {
    [owner(user), equal("id", Parameter::Uuid(id))]
}

fn parent(id: Uuid) -> Filter<'static> {
    equal("flag_id", Parameter::Uuid(id))
}

fn optional_text(value: Option<&str>) -> Parameter<'_> {
    value.map_or(Parameter::Null(ParameterType::Text), Parameter::Text)
}

fn optional_json(value: Option<&Value>) -> Parameter<'_> {
    value.map_or(Parameter::Null(ParameterType::Json), Parameter::Json)
}

fn decode_error() -> DatabaseError {
    DatabaseError::new(ErrorKind::Decode, None, None)
}

fn flag(row: Row) -> Result<Flag, DatabaseError> {
    decode(row, &["default_value"])
}

fn rule(row: Row) -> Result<Rule, DatabaseError> {
    decode(row, &["value", "serve_value"])
}

fn decode<T: DeserializeOwned>(row: Row, json_columns: &[&str]) -> Result<T, DatabaseError> {
    let mut fields = Map::new();
    for (field, value) in row {
        let value = match value {
            Cell::Null => Value::Null,
            Cell::Boolean(value) => value.into(),
            Cell::Integer(value) if field == "is_enabled" => (value != 0).into(),
            Cell::Integer(value) => value.into(),
            Cell::Float(value) if json_columns.contains(&field.as_str()) => value.into(),
            Cell::Text(value) if json_columns.contains(&field.as_str()) => {
                // The SQLite TypeScript bond stores plain string binds as text.
                match serde_json::from_str(&value) {
                    Ok(value) => value,
                    Err(_) => Value::String(value),
                }
            }
            Cell::Text(value) if matches!(field.as_str(), "created_at" | "updated_at") => {
                let time = chrono::DateTime::parse_from_rfc3339(&value)
                    .map(|time| time.with_timezone(&Utc))
                    .or_else(|_| {
                        NaiveDateTime::parse_from_str(&value, "%Y-%m-%d %H:%M:%S%.f")
                            .map(|time| time.and_utc())
                    })
                    .map_err(|_| decode_error())?;
                time.to_rfc3339_opts(SecondsFormat::Millis, true).into()
            }
            Cell::Text(value) => value.into(),
            Cell::Json(value) => value,
            _ => return Err(decode_error()),
        };
        fields.insert(field, value);
    }
    serde_json::from_value(Value::Object(fields)).map_err(|_| decode_error())
}
