//! Feature flags backed by the application's typed DataStore.

use std::collections::BTreeMap;
use std::sync::Arc;

use async_trait::async_trait;
use chrono::Utc;
use molecule_api::bond::Registry;
use molecule_api::data_store::{Comparison, DataStore, Filter, Identifier, Order};
use molecule_api::database::{
    Cell, DATABASE, Database, DatabaseError, ErrorKind, Parameter, ParameterType, Row,
};
use molecule_api::feature_flags::{
    Context, Definition, FeatureFlagError, FeatureFlagProvider, Flag, Percentage, evaluate,
};
use uuid::Uuid;

type Result<T> = std::result::Result<T, FeatureFlagError>;

/// A persistent flag provider using an application-managed table.
pub struct DatabaseFeatureFlags {
    table: Identifier,
    data: DataStore<'static>,
}

impl DatabaseFeatureFlags {
    /// Bind the database selected by the application and its configured or default flag table.
    pub fn from_registry(registry: &Registry, table: Option<Identifier>) -> Result<Self> {
        let database = registry.require(DATABASE).map_err(|source| {
            DatabaseError::new(ErrorKind::Connection, None, Some(Box::new(source)))
        })?;
        Ok(Self::new(
            database,
            table.unwrap_or_else(|| column("feature_flags")),
        ))
    }

    /// Use a migrated table with the database feature flag schema.
    /// The table needs a UUID primary key `id`, unique text `name`, boolean
    /// `enabled`, nullable `description`, `rules` (JSON text), and `percentage`,
    /// plus `created_at` and `updated_at` timestamps.
    pub fn new(database: Arc<dyn Database>, table: Identifier) -> Self {
        Self {
            table,
            data: DataStore::new(database),
        }
    }

    async fn list(&self, names: &[String]) -> Result<Vec<Flag>> {
        let parameters = names
            .iter()
            .map(|name| Parameter::Text(name))
            .collect::<Vec<_>>();
        let filters = if parameters.is_empty() {
            Vec::new()
        } else {
            vec![Filter {
                column: column("name"),
                comparison: Comparison::In(&parameters),
            }]
        };
        let ordered = [Order {
            column: column("name"),
            descending: false,
        }];
        self.data
            .find_all(&self.table, &filters, &ordered)
            .await?
            .into_iter()
            .map(parse_flag)
            .collect()
    }
}

#[async_trait]
impl FeatureFlagProvider for DatabaseFeatureFlags {
    async fn get_flag(&self, name: &str) -> Result<Option<Flag>> {
        self.data
            .find_one(&self.table, &[named(name)])
            .await?
            .map(parse_flag)
            .transpose()
    }

    async fn set_flag(&self, flag: Definition) -> Result<Flag> {
        let now = Utc::now();
        let rules = flag
            .rules
            .as_ref()
            .map(serde_json::to_string)
            .transpose()
            .map_err(|_| decode_error())?;
        let updates = [
            (column("enabled"), Parameter::Boolean(flag.enabled)),
            (
                column("description"),
                optional_text(flag.description.as_deref()),
            ),
            (column("rules"), optional_text(rules.as_deref())),
            (
                column("percentage"),
                flag.percentage
                    .map_or(Parameter::Null(ParameterType::Integer), |value| {
                        if value.get().fract() == 0.0 {
                            Parameter::Integer(value.get() as i64)
                        } else {
                            Parameter::Float(value.get())
                        }
                    }),
            ),
            (column("updated_at"), Parameter::Timestamp(now)),
        ];
        let mut fields = vec![
            (column("id"), Parameter::Uuid(Uuid::new_v4())),
            (column("name"), Parameter::Text(&flag.name)),
            (column("created_at"), Parameter::Timestamp(now)),
        ];
        fields.extend(updates.iter().cloned());
        for _ in 0..3 {
            if let Some(created) = self
                .data
                .create(&self.table, &fields, &[column("name")])
                .await?
            {
                return parse_flag(created);
            }
            let rows = self
                .data
                .update_where(&self.table, &[named(&flag.name)], &updates)
                .await?;
            if let Some(updated) = rows.into_iter().next() {
                return parse_flag(updated);
            }
        }
        Err(DatabaseError::new(ErrorKind::Query, None, None).into())
    }

    async fn get_all_flags(&self) -> Result<Vec<Flag>> {
        self.list(&[]).await
    }

    async fn delete_flag(&self, name: &str) -> Result<()> {
        if self
            .data
            .delete_where(&self.table, &[named(name)])
            .await?
            .is_empty()
        {
            return Err(FeatureFlagError::Missing);
        }
        Ok(())
    }

    async fn evaluate_for_user(
        &self,
        user: &str,
        names: &[String],
    ) -> Result<BTreeMap<String, bool>> {
        let context = Context {
            user_id: Some(user.to_owned()),
            ..Context::default()
        };
        Ok(self
            .list(names)
            .await?
            .into_iter()
            .map(|flag| {
                let enabled = evaluate(&flag.definition, Some(&context));
                (flag.definition.name, enabled)
            })
            .collect())
    }
}

fn column(value: &str) -> Identifier {
    Identifier::new(value).expect("fixed SQL identifier")
}

fn named(name: &str) -> Filter<'_> {
    Filter {
        column: column("name"),
        comparison: Comparison::Equal(Parameter::Text(name)),
    }
}

fn optional_text(value: Option<&str>) -> Parameter<'_> {
    value.map_or(Parameter::Null(ParameterType::Text), Parameter::Text)
}

fn decode_error() -> FeatureFlagError {
    DatabaseError::new(ErrorKind::Decode, None, None).into()
}

fn text(row: &mut Row, field: &str) -> Result<Option<String>> {
    match row.remove(field) {
        Some(Cell::Text(value)) => Ok(Some(value)),
        Some(Cell::Null) => Ok(None),
        _ => Err(decode_error()),
    }
}

fn parse_flag(mut row: Row) -> Result<Flag> {
    let enabled = match row.remove("enabled") {
        Some(Cell::Boolean(value)) => value,
        Some(Cell::Integer(value)) => value != 0,
        _ => return Err(decode_error()),
    };
    let percentage = match row.remove("percentage") {
        Some(Cell::Integer(value)) => Some(Percentage::try_from(value as f64)?),
        Some(Cell::Float(value)) => Some(Percentage::try_from(value)?),
        Some(Cell::Null) => None,
        _ => return Err(decode_error()),
    };
    let rules = text(&mut row, "rules")?
        .map(|value| serde_json::from_str(&value))
        .transpose()
        .map_err(|_| decode_error())?;
    Ok(Flag {
        definition: Definition {
            name: text(&mut row, "name")?.ok_or_else(decode_error)?,
            enabled,
            description: text(&mut row, "description")?,
            rules,
            percentage,
        },
        created_at: text(&mut row, "created_at")?.ok_or_else(decode_error)?,
        updated_at: text(&mut row, "updated_at")?.ok_or_else(decode_error)?,
    })
}
