use std::sync::Arc;

use chrono::Utc;
use molecule_api::data_store::{Comparison, DataStore, Filter, Identifier, Order};
use molecule_api::database::{Cell, Database, DatabaseError, ErrorKind, Parameter, Row};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

const SCHEMA: &str = r#"CREATE TABLE IF NOT EXISTS addresses (
    id UUID PRIMARY KEY NOT NULL,
    "userId" UUID NOT NULL,
    label VARCHAR(100),
    "recipientName" VARCHAR(255) NOT NULL,
    line1 VARCHAR(255) NOT NULL,
    line2 VARCHAR(255),
    city VARCHAR(255) NOT NULL,
    region VARCHAR(255),
    "postalCode" VARCHAR(32) NOT NULL,
    "countryIso" CHAR(2) NOT NULL,
    phone VARCHAR(64),
    "isDefaultShipping" BOOLEAN NOT NULL DEFAULT FALSE,
    "isDefaultBilling" BOOLEAN NOT NULL DEFAULT FALSE,
    "createdAt" TIMESTAMPTZ NOT NULL,
    "updatedAt" TIMESTAMPTZ NOT NULL
)"#;
const OWNER_INDEX: &str =
    r#"CREATE INDEX IF NOT EXISTS idx_addresses_user ON addresses ("userId")"#;
const SHIPPING_INDEX: &str = r#"CREATE UNIQUE INDEX IF NOT EXISTS idx_addresses_rust_default_shipping ON addresses ("userId") WHERE "isDefaultShipping" = TRUE"#;
const BILLING_INDEX: &str = r#"CREATE UNIQUE INDEX IF NOT EXISTS idx_addresses_rust_default_billing ON addresses ("userId") WHERE "isDefaultBilling" = TRUE"#;

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Patch {
    #[serde(default, deserialize_with = "present")]
    pub(crate) label: Option<String>,
    #[serde(default, deserialize_with = "present")]
    pub(crate) recipient_name: Option<String>,
    #[serde(default, deserialize_with = "present")]
    pub(crate) line1: Option<String>,
    #[serde(default, deserialize_with = "present")]
    pub(crate) line2: Option<String>,
    #[serde(default, deserialize_with = "present")]
    pub(crate) city: Option<String>,
    #[serde(default, deserialize_with = "present")]
    pub(crate) region: Option<String>,
    #[serde(default, deserialize_with = "present")]
    pub(crate) postal_code: Option<String>,
    #[serde(default, deserialize_with = "present")]
    pub(crate) country_iso: Option<String>,
    #[serde(default, deserialize_with = "present")]
    pub(crate) phone: Option<String>,
    #[serde(default, deserialize_with = "present")]
    pub(crate) is_default_shipping: Option<bool>,
    #[serde(default, deserialize_with = "present")]
    pub(crate) is_default_billing: Option<bool>,
}

fn present<'de, D, T>(deserializer: D) -> Result<Option<T>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de>,
{
    Ok(Some(T::deserialize(deserializer)?))
}

/// A saved shipping or billing address.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Address {
    pub id: String,
    pub user_id: String,
    pub label: Option<String>,
    pub recipient_name: String,
    pub line1: String,
    pub line2: Option<String>,
    pub city: String,
    pub region: Option<String>,
    pub postal_code: String,
    pub country_iso: String,
    pub phone: Option<String>,
    pub is_default_shipping: bool,
    pub is_default_billing: bool,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum DefaultAddressKind {
    Shipping,
    Billing,
}

impl DefaultAddressKind {
    fn flag(self) -> &'static str {
        match self {
            Self::Shipping => "isDefaultShipping",
            Self::Billing => "isDefaultBilling",
        }
    }
}

pub(crate) struct Store {
    database: Arc<dyn Database>,
    table: Identifier,
}

impl Store {
    pub(crate) async fn open(database: Arc<dyn Database>) -> Result<Self, DatabaseError> {
        let mut transaction = database.begin().await?;
        for statement in [SCHEMA, OWNER_INDEX, SHIPPING_INDEX, BILLING_INDEX] {
            transaction.query(statement, &[]).await?;
        }
        transaction.commit().await?;
        Ok(Self {
            database,
            table: name("addresses"),
        })
    }

    pub(crate) async fn create(&self, user: Uuid, patch: Patch) -> Result<Address, DatabaseError> {
        let mut transaction = self.database.begin().await?;
        let store = DataStore::in_transaction(transaction.as_mut());
        self.clear_defaults(&store, user, None, &patch).await?;
        let now = Utc::now();
        let mut fields = patch.fields();
        fields.extend([
            (name("id"), Parameter::Uuid(Uuid::new_v4())),
            (name("userId"), Parameter::Uuid(user)),
            (name("createdAt"), Parameter::Timestamp(now)),
            (name("updatedAt"), Parameter::Timestamp(now)),
        ]);
        let address = store
            .create(&self.table, &fields, &[])
            .await?
            .ok_or_else(decode_error)?
            .try_into()?;
        transaction.commit().await?;
        Ok(address)
    }

    pub(crate) async fn list(&self, user: Uuid) -> Result<Vec<Address>, DatabaseError> {
        let order = ["isDefaultShipping", "isDefaultBilling", "createdAt"].map(|column| Order {
            column: name(column),
            descending: true,
        });
        let records = DataStore::new(self.database.clone())
            .find_all(&self.table, &[owner(user)], &order)
            .await?;
        records.into_iter().map(Address::try_from).collect()
    }

    pub(crate) async fn count(&self, user: Uuid) -> Result<u64, DatabaseError> {
        DataStore::new(self.database.clone())
            .count(&self.table, &[owner(user)])
            .await
    }

    pub(crate) async fn get_default(
        &self,
        user: Uuid,
        kind: DefaultAddressKind,
    ) -> Result<Option<Address>, DatabaseError> {
        let filter = Filter {
            column: name(kind.flag()),
            comparison: Comparison::Equal(Parameter::Boolean(true)),
        };
        DataStore::new(self.database.clone())
            .find_one(&self.table, &[owner(user), filter])
            .await?
            .map(Address::try_from)
            .transpose()
    }

    pub(crate) async fn set_default(
        &self,
        user: Uuid,
        id: Uuid,
        kind: DefaultAddressKind,
    ) -> Result<bool, DatabaseError> {
        let patch = Patch {
            is_default_shipping: (kind == DefaultAddressKind::Shipping).then_some(true),
            is_default_billing: (kind == DefaultAddressKind::Billing).then_some(true),
            ..Patch::default()
        };
        Ok(self.update(user, id, patch).await?.is_some())
    }

    pub(crate) async fn read(
        &self,
        user: Uuid,
        id: Uuid,
    ) -> Result<Option<Address>, DatabaseError> {
        DataStore::new(self.database.clone())
            .find_one(&self.table, &owned(user, id))
            .await?
            .map(Address::try_from)
            .transpose()
    }

    pub(crate) async fn update(
        &self,
        user: Uuid,
        id: Uuid,
        patch: Patch,
    ) -> Result<Option<Address>, DatabaseError> {
        let fields = patch.fields();
        if fields.is_empty() {
            return self.read(user, id).await;
        }
        let mut transaction = self.database.begin().await?;
        let store = DataStore::in_transaction(transaction.as_mut());
        let filters = owned(user, id);
        if store.find_one(&self.table, &filters).await?.is_none() {
            transaction.rollback().await?;
            return Ok(None);
        }
        self.clear_defaults(&store, user, Some(id), &patch).await?;
        let record = store
            .update_where(&self.table, &filters, &fields)
            .await?
            .into_iter()
            .next()
            .map(Address::try_from)
            .transpose()?;
        if record.is_some() {
            transaction.commit().await?;
        } else {
            transaction.rollback().await?;
        }
        Ok(record)
    }

    pub(crate) async fn delete(&self, user: Uuid, id: Uuid) -> Result<bool, DatabaseError> {
        let store = DataStore::new(self.database.clone());
        Ok(!store
            .delete_where(&self.table, &owned(user, id))
            .await?
            .is_empty())
    }

    async fn clear_defaults(
        &self,
        store: &DataStore<'_>,
        user: Uuid,
        keep: Option<Uuid>,
        patch: &Patch,
    ) -> Result<(), DatabaseError> {
        for (requested, kind) in [
            (patch.is_default_shipping, DefaultAddressKind::Shipping),
            (patch.is_default_billing, DefaultAddressKind::Billing),
        ] {
            if requested != Some(true) {
                continue;
            }
            let column = kind.flag();
            let mut filters = vec![
                owner(user),
                Filter {
                    column: name(column),
                    comparison: Comparison::Equal(Parameter::Boolean(true)),
                },
            ];
            if let Some(id) = keep {
                filters.push(Filter {
                    column: name("id"),
                    comparison: Comparison::NotEqual(Parameter::Uuid(id)),
                });
            }
            store
                .update_where(
                    &self.table,
                    &filters,
                    &[(name(column), Parameter::Boolean(false))],
                )
                .await?;
        }
        Ok(())
    }
}

impl Patch {
    fn fields(&self) -> Vec<(Identifier, Parameter<'_>)> {
        let text = [
            ("label", self.label.as_deref()),
            ("recipientName", self.recipient_name.as_deref()),
            ("line1", self.line1.as_deref()),
            ("line2", self.line2.as_deref()),
            ("city", self.city.as_deref()),
            ("region", self.region.as_deref()),
            ("postalCode", self.postal_code.as_deref()),
            ("countryIso", self.country_iso.as_deref()),
            ("phone", self.phone.as_deref()),
        ];
        let flags = [
            ("isDefaultShipping", self.is_default_shipping),
            ("isDefaultBilling", self.is_default_billing),
        ];
        text.into_iter()
            .filter_map(|(column, value)| Some((name(column), Parameter::Text(value?))))
            .chain(
                flags
                    .into_iter()
                    .filter_map(|(column, value)| Some((name(column), Parameter::Boolean(value?)))),
            )
            .collect()
    }
}

fn name(value: &'static str) -> Identifier {
    Identifier::new(value).expect("resource schema identifiers are valid")
}

fn owner(user: Uuid) -> Filter<'static> {
    Filter {
        column: name("userId"),
        comparison: Comparison::Equal(Parameter::Uuid(user)),
    }
}

fn owned(user: Uuid, id: Uuid) -> [Filter<'static>; 2] {
    [
        owner(user),
        Filter {
            column: name("id"),
            comparison: Comparison::Equal(Parameter::Uuid(id)),
        },
    ]
}

fn decode_error() -> DatabaseError {
    DatabaseError::new(ErrorKind::Decode, None, None)
}

fn text(row: &Row, column: &str) -> Option<String> {
    match row.get(column) {
        Some(Cell::Text(value)) => Some(value.clone()),
        _ => None,
    }
}

fn required(row: &Row, column: &str) -> Result<String, DatabaseError> {
    text(row, column).ok_or_else(decode_error)
}

fn flag(row: &Row, column: &str) -> bool {
    matches!(
        row.get(column),
        Some(Cell::Boolean(true) | Cell::Integer(1))
    )
}

impl TryFrom<Row> for Address {
    type Error = DatabaseError;

    fn try_from(row: Row) -> Result<Self, Self::Error> {
        Ok(Self {
            id: required(&row, "id")?,
            user_id: required(&row, "userId")?,
            label: text(&row, "label"),
            recipient_name: required(&row, "recipientName")?,
            line1: required(&row, "line1")?,
            line2: text(&row, "line2"),
            city: required(&row, "city")?,
            region: text(&row, "region"),
            postal_code: required(&row, "postalCode")?,
            country_iso: required(&row, "countryIso")?,
            phone: text(&row, "phone"),
            is_default_shipping: flag(&row, "isDefaultShipping"),
            is_default_billing: flag(&row, "isDefaultBilling"),
            created_at: required(&row, "createdAt")?,
            updated_at: required(&row, "updatedAt")?,
        })
    }
}
