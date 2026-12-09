use std::sync::Arc;

use chrono::Utc;
use molecule_api::data_store::{Comparison, DataStore, Filter, Identifier, Order};
use molecule_api::database::{
    Cell, Database, DatabaseError, ErrorKind, Parameter, ParameterType, Row,
};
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

/// Address fields accepted by the application service when creating a record.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AddressCreate {
    pub label: Option<String>,
    pub recipient_name: String,
    pub line1: String,
    pub line2: Option<String>,
    pub city: String,
    pub region: Option<String>,
    pub postal_code: String,
    pub country_iso: String,
    pub phone: Option<String>,
    #[serde(default)]
    pub is_default_shipping: bool,
    #[serde(default)]
    pub is_default_billing: bool,
}

/// An address update. `Some(None)` clears a nullable field and `None` leaves it unchanged.
#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AddressUpdate {
    #[serde(default, deserialize_with = "present")]
    pub label: Option<Option<String>>,
    #[serde(default, deserialize_with = "present")]
    pub recipient_name: Option<String>,
    #[serde(default, deserialize_with = "present")]
    pub line1: Option<String>,
    #[serde(default, deserialize_with = "present")]
    pub line2: Option<Option<String>>,
    #[serde(default, deserialize_with = "present")]
    pub city: Option<String>,
    #[serde(default, deserialize_with = "present")]
    pub region: Option<Option<String>>,
    #[serde(default, deserialize_with = "present")]
    pub postal_code: Option<String>,
    #[serde(default, deserialize_with = "present")]
    pub country_iso: Option<String>,
    #[serde(default, deserialize_with = "present")]
    pub phone: Option<Option<String>>,
    #[serde(default, deserialize_with = "present")]
    pub is_default_shipping: Option<bool>,
    #[serde(default, deserialize_with = "present")]
    pub is_default_billing: Option<bool>,
}

fn present<'de, D, T>(deserializer: D) -> Result<Option<T>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de>,
{
    Ok(Some(T::deserialize(deserializer)?))
}

/// A saved shipping or billing address.
#[derive(Deserialize, Serialize)]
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

/// Database-backed operations scoped to an explicit address owner.
pub struct AddressStore {
    database: Arc<dyn Database>,
    table: Identifier,
}

impl AddressStore {
    /// Install the address schema and open its portable data store.
    pub async fn open(database: Arc<dyn Database>) -> Result<Self, DatabaseError> {
        let mut transaction = database.begin().await?;
        for statement in [SCHEMA, OWNER_INDEX] {
            transaction.query(statement, &[]).await?;
        }
        for (kind, index) in [
            (DefaultAddressKind::Shipping, SHIPPING_INDEX),
            (DefaultAddressKind::Billing, BILLING_INDEX),
        ] {
            let mut attempt = transaction.begin_nested().await?;
            match attempt.query(index, &[]).await {
                Ok(_) => attempt.commit().await?,
                Err(error) if error.kind() == ErrorKind::UniqueViolation => {
                    attempt.rollback().await?;
                    // Legacy TypeScript schemas used a non-unique index. Keep the
                    // newest selection and preserve every address on upgrade.
                    let flag = kind.flag();
                    let repair = format!(
                        r#"UPDATE addresses SET "{flag}" = FALSE WHERE id IN (
                        SELECT id FROM (
                            SELECT id, ROW_NUMBER() OVER (PARTITION BY "userId"
                                ORDER BY "createdAt" DESC, id) AS default_rank
                            FROM addresses WHERE "{flag}" = TRUE
                        ) AS ranked_addresses WHERE default_rank > 1
                    )"#
                    );
                    transaction.query(&repair, &[]).await?;
                    transaction.query(index, &[]).await?;
                }
                Err(error) => return Err(error),
            }
        }
        transaction.commit().await?;
        Ok(Self {
            database,
            table: name("addresses"),
        })
    }

    /// Create an address and atomically change any requested default selections.
    pub async fn create(&self, user: Uuid, input: AddressCreate) -> Result<Address, DatabaseError> {
        let mut patch = AddressUpdate {
            label: Some(input.label),
            recipient_name: Some(input.recipient_name),
            line1: Some(input.line1),
            line2: Some(input.line2),
            city: Some(input.city),
            region: Some(input.region),
            postal_code: Some(input.postal_code),
            country_iso: Some(input.country_iso),
            phone: Some(input.phone),
            is_default_shipping: Some(input.is_default_shipping),
            is_default_billing: Some(input.is_default_billing),
        };
        patch.normalize_country();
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

    pub async fn list(&self, user: Uuid) -> Result<Vec<Address>, DatabaseError> {
        let order = ["isDefaultShipping", "isDefaultBilling", "createdAt"].map(|column| Order {
            column: name(column),
            descending: true,
        });
        let records = DataStore::new(self.database.clone())
            .find_all(&self.table, &[owner(user)], &order)
            .await?;
        records.into_iter().map(Address::try_from).collect()
    }

    pub async fn count(&self, user: Uuid) -> Result<u64, DatabaseError> {
        DataStore::new(self.database.clone())
            .count(&self.table, &[owner(user)])
            .await
    }

    pub async fn get_default(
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

    pub async fn set_default(
        &self,
        user: Uuid,
        id: Uuid,
        kind: DefaultAddressKind,
    ) -> Result<bool, DatabaseError> {
        let patch = AddressUpdate {
            is_default_shipping: (kind == DefaultAddressKind::Shipping).then_some(true),
            is_default_billing: (kind == DefaultAddressKind::Billing).then_some(true),
            ..AddressUpdate::default()
        };
        Ok(self.update(user, id, patch).await?.is_some())
    }

    pub async fn read(&self, user: Uuid, id: Uuid) -> Result<Option<Address>, DatabaseError> {
        DataStore::new(self.database.clone())
            .find_one(&self.table, &owned(user, id))
            .await?
            .map(Address::try_from)
            .transpose()
    }

    pub async fn update(
        &self,
        user: Uuid,
        id: Uuid,
        mut patch: AddressUpdate,
    ) -> Result<Option<Address>, DatabaseError> {
        patch.normalize_country();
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

    pub async fn delete(&self, user: Uuid, id: Uuid) -> Result<bool, DatabaseError> {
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
        patch: &AddressUpdate,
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

impl AddressUpdate {
    fn normalize_country(&mut self) {
        if let Some(country) = self.country_iso.as_mut() {
            *country = country.to_uppercase();
        }
    }

    fn fields(&self) -> Vec<(Identifier, Parameter<'_>)> {
        let text = [
            ("label", self.label.as_ref().map(|value| value.as_deref())),
            ("recipientName", self.recipient_name.as_deref().map(Some)),
            ("line1", self.line1.as_deref().map(Some)),
            ("line2", self.line2.as_ref().map(|value| value.as_deref())),
            ("city", self.city.as_deref().map(Some)),
            ("region", self.region.as_ref().map(|value| value.as_deref())),
            ("postalCode", self.postal_code.as_deref().map(Some)),
            ("countryIso", self.country_iso.as_deref().map(Some)),
            ("phone", self.phone.as_ref().map(|value| value.as_deref())),
        ];
        let flags = [
            ("isDefaultShipping", self.is_default_shipping),
            ("isDefaultBilling", self.is_default_billing),
        ];
        text.into_iter()
            .filter_map(|(column, value)| {
                Some((
                    name(column),
                    value?.map_or(Parameter::Null(ParameterType::Text), Parameter::Text),
                ))
            })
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
