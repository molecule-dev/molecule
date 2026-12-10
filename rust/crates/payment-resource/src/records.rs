use std::fmt;
use std::num::NonZeroU32;
use std::sync::Arc;

use async_trait::async_trait;
use chrono::Utc;
use molecule_api::data_store::{Comparison, DataStore, Filter, Identifier, Order, Page};
use molecule_api::database::{
    Cell, Database, DatabaseError, ErrorKind, Parameter, ParameterType, Row, Transaction,
};
use molecule_api::payments::{CustomerPayment, PaymentAccountLookup, PaymentError};
use serde_json::{Map, Value};
use uuid::Uuid;

const SCHEMA: &str = r#"CREATE TABLE IF NOT EXISTS payments (
    id UUID PRIMARY KEY NOT NULL,
    "createdAt" TIMESTAMPTZ NOT NULL,
    "updatedAt" TIMESTAMPTZ NOT NULL,
    "userId" UUID NOT NULL,
    "transactionId" TEXT,
    "productId" TEXT NOT NULL,
    "platformKey" TEXT NOT NULL DEFAULT '',
    data JSONB,
    receipt TEXT
)"#;

const INDEXES: [&str; 3] = [
    r#"CREATE UNIQUE INDEX IF NOT EXISTS "payments_platformKey_transactionId_unique" ON payments ("platformKey", "transactionId")"#,
    r#"CREATE INDEX IF NOT EXISTS "payments_userId_index" ON payments ("userId", "platformKey", "updatedAt" DESC)"#,
    r#"CREATE INDEX IF NOT EXISTS "payments_productId_index" ON payments ("productId")"#,
];

/// A provider-verified transaction to bind to one account.
pub struct NewRecord<'a> {
    pub user: Uuid,
    pub platform: &'a str,
    pub transaction: &'a str,
    pub product: &'a str,
    pub data: Option<&'a Value>,
    pub receipt: Option<&'a str>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Claim {
    Created,
    AlreadyOwned,
}

#[async_trait]
impl PaymentAccountLookup for PaymentRecords {
    async fn lookup(
        &self,
        user: Uuid,
        provider: &str,
    ) -> Result<Option<CustomerPayment>, PaymentError> {
        self.find_by_user(user, provider)
            .await
            .map_err(|_| PaymentError::RecordsUnavailable)
    }
}

#[derive(Debug)]
pub enum RecordError {
    InvalidRecord,
    AlreadyClaimed,
    Database(DatabaseError),
}

impl From<DatabaseError> for RecordError {
    fn from(error: DatabaseError) -> Self {
        Self::Database(error)
    }
}

impl fmt::Display for RecordError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidRecord => formatter.write_str("payment record is invalid"),
            Self::AlreadyClaimed => {
                formatter.write_str("payment transaction belongs to another account")
            }
            Self::Database(error) => fmt::Display::fmt(error, formatter),
        }
    }
}

impl std::error::Error for RecordError {}

/// SQLite and PostgreSQL storage for server-side payment ownership checks.
pub struct PaymentRecords {
    pub(crate) database: Arc<dyn Database>,
    table: Identifier,
}

impl PaymentRecords {
    pub async fn open(database: Arc<dyn Database>) -> Result<Self, RecordError> {
        let mut transaction = database.begin_schema("payments").await?;
        transaction.query(SCHEMA, &[]).await?;
        for index in INDEXES {
            transaction.query(index, &[]).await?;
        }
        transaction.commit().await?;
        Ok(Self {
            database,
            table: name("payments"),
        })
    }

    /// Claim a provider's transaction. Another account cannot claim it a second time.
    pub async fn claim(&self, record: NewRecord<'_>) -> Result<Claim, RecordError> {
        let mut transaction = self.database.begin().await?;
        let outcome = self.claim_in(transaction.as_mut(), record).await?;
        transaction.commit().await?;
        Ok(outcome)
    }

    /// Use the caller's transaction so entitlement writes commit with payment ownership.
    pub async fn claim_in(
        &self,
        transaction: &mut dyn Transaction,
        record: NewRecord<'_>,
    ) -> Result<Claim, RecordError> {
        if [record.platform, record.transaction, record.product]
            .into_iter()
            .any(str::is_empty)
        {
            return Err(RecordError::InvalidRecord);
        }
        let store = DataStore::in_transaction(transaction);
        let now = Utc::now();
        let default = Value::Object(Map::new());
        let writes = [
            (name("id"), Parameter::Uuid(Uuid::new_v4())),
            (name("userId"), Parameter::Uuid(record.user)),
            (name("platformKey"), Parameter::Text(record.platform)),
            (name("transactionId"), Parameter::Text(record.transaction)),
            (name("productId"), Parameter::Text(record.product)),
            (
                name("data"),
                Parameter::Json(record.data.unwrap_or(&default)),
            ),
            (
                name("receipt"),
                record
                    .receipt
                    .map_or(Parameter::Null(ParameterType::Text), Parameter::Text),
            ),
            (name("createdAt"), Parameter::Timestamp(now)),
            (name("updatedAt"), Parameter::Timestamp(now)),
        ];
        let conflict = [name("platformKey"), name("transactionId")];
        if store
            .create(&self.table, &writes, &conflict)
            .await?
            .is_some()
        {
            return Ok(Claim::Created);
        }
        let owner = self
            .transaction_owner(&store, record.platform, record.transaction)
            .await?;
        match owner {
            Some(owner) if owner == record.user => Ok(Claim::AlreadyOwned),
            Some(_) => Err(RecordError::AlreadyClaimed),
            None => Err(invalid_row().into()),
        }
    }

    pub async fn find_by_transaction(
        &self,
        platform: &str,
        transaction: &str,
    ) -> Result<Option<Uuid>, RecordError> {
        self.transaction_owner(
            &DataStore::new(self.database.clone()),
            platform,
            transaction,
        )
        .await
    }

    async fn transaction_owner(
        &self,
        store: &DataStore<'_>,
        platform: &str,
        transaction: &str,
    ) -> Result<Option<Uuid>, RecordError> {
        let rows = store
            .project(
                &self.table,
                &[name("userId")],
                &[
                    equals("platformKey", Parameter::Text(platform)),
                    equals("transactionId", Parameter::Text(transaction)),
                ],
            )
            .await?;
        rows.first().map(user_id).transpose()
    }

    pub async fn find_by_customer_data(
        &self,
        platform: &str,
        key: &str,
        value: &str,
    ) -> Result<Option<Uuid>, RecordError> {
        let result = self.database.query(r#"SELECT DISTINCT "userId" FROM payments WHERE "platformKey" = $1 AND data ->> $2 = $3 LIMIT 2"#,
            &[Parameter::Text(platform), Parameter::Text(key), Parameter::Text(value)]).await?;
        let owners = result
            .rows
            .iter()
            .map(user_id)
            .collect::<Result<Vec<_>, _>>()?;
        if let [first, second] = owners.as_slice() {
            if first != second {
                return Err(RecordError::AlreadyClaimed);
            }
        }
        Ok(owners.first().copied())
    }

    pub async fn find_by_user(
        &self,
        user: Uuid,
        platform: &str,
    ) -> Result<Option<CustomerPayment>, RecordError> {
        let store = DataStore::new(self.database.clone());
        let records = store
            .find_many(
                &self.table,
                &[
                    equals("userId", Parameter::Uuid(user)),
                    equals("platformKey", Parameter::Text(platform)),
                ],
                &[
                    Order {
                        column: name("updatedAt"),
                        descending: true,
                    },
                    Order {
                        column: name("id"),
                        descending: true,
                    },
                ],
                Page {
                    limit: NonZeroU32::MIN,
                    offset: 0,
                },
            )
            .await?;
        records.into_iter().next().map(customer_payment).transpose()
    }

    pub async fn delete_by_user(&self, user: Uuid) -> Result<u64, RecordError> {
        Ok(DataStore::new(self.database.clone())
            .delete_count(&self.table, &[equals("userId", Parameter::Uuid(user))])
            .await?)
    }
}

fn name(value: &str) -> Identifier {
    Identifier::new(value).expect("fixed SQL identifier")
}

fn equals<'a>(column: &str, value: Parameter<'a>) -> Filter<'a> {
    Filter {
        column: name(column),
        comparison: Comparison::Equal(value),
    }
}

fn invalid_row() -> DatabaseError {
    DatabaseError::new(ErrorKind::Decode, None, None)
}

pub(crate) fn user_id(row: &Row) -> Result<Uuid, RecordError> {
    match row.get("userId") {
        Some(Cell::Text(user)) => Uuid::parse_str(user).map_err(|_| invalid_row().into()),
        _ => Err(invalid_row().into()),
    }
}

fn customer_payment(mut row: Row) -> Result<CustomerPayment, RecordError> {
    let data = match row.remove("data") {
        Some(Cell::Json(data)) => data,
        Some(Cell::Text(data)) => serde_json::from_str(&data).map_err(|_| invalid_row())?,
        None | Some(Cell::Null) => Value::Null,
        _ => return Err(invalid_row().into()),
    };
    let transaction = match row.remove("transactionId") {
        Some(Cell::Text(id)) => Some(id),
        None | Some(Cell::Null) => None,
        _ => return Err(invalid_row().into()),
    };
    Ok(CustomerPayment { data, transaction })
}
