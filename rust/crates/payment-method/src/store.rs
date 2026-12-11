use std::{fmt, sync::Arc};

use chrono::{DateTime, SecondsFormat, Utc};
use molecule_api::{
    database::{
        Cell, Database, DatabaseError, ErrorKind, Parameter, Row, Transaction, with_transaction,
    },
    payments::{
        PaymentAccountLookup, PaymentError, PaymentMethod, PaymentProvider, SetupIntent,
        SetupIntentParams,
    },
    secrets::ConfigNotConfigured,
};
use serde::Serialize;
use uuid::Uuid;

use crate::{PROVIDER_NAME, setup_intent_idempotency_key};

pub const TABLE_NAME: &str = "payment_methods";
pub const CUSTOMERS_TABLE_NAME: &str = "payment_method_customers";

type Result<T> = std::result::Result<T, DatabaseError>;

#[derive(Debug)]
pub(crate) enum SetupIntentError {
    NotConfigured(ConfigNotConfigured),
    Unsupported,
    InvalidProviderResponse,
    CustomerConflict,
    Failed,
}

impl From<DatabaseError> for SetupIntentError {
    fn from(error: DatabaseError) -> Self {
        match error.kind() {
            ErrorKind::UniqueViolation => Self::CustomerConflict,
            _ => Self::Failed,
        }
    }
}

/// Failure returned while verifying provider ownership and attaching a saved payment method.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum AttachPaymentMethodError {
    NotConfigured(ConfigNotConfigured),
    Unsupported,
    NotFound,
    Failed,
}

impl fmt::Display for AttachPaymentMethodError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::NotConfigured(cfg) => fmt::Display::fmt(cfg, formatter),
            Self::Unsupported => {
                formatter.write_str("A payment method provider is not configured.")
            }
            Self::NotFound => formatter.write_str("Payment method not found."),
            Self::Failed => formatter.write_str("Failed to attach payment method."),
        }
    }
}

impl std::error::Error for AttachPaymentMethodError {}

impl From<DatabaseError> for AttachPaymentMethodError {
    fn from(_error: DatabaseError) -> Self {
        Self::Failed
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Dialect {
    Sqlite,
    Postgres,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedMethod {
    pub id: Uuid,
    pub user_id: Uuid,
    pub provider: String,
    pub provider_customer_id: String,
    pub provider_payment_method_id: String,
    pub last4: String,
    pub brand: String,
    pub exp_month: u8,
    pub exp_year: u16,
    pub is_default: bool,
    pub created_at: String,
}

/// Information a trusted payment confirmation has already matched to the account.
pub struct VerifiedAttachment {
    pub user_id: Uuid,
    pub customer_id: String,
    pub method: PaymentMethod,
    pub set_default: bool,
}

#[derive(Clone)]
pub struct PaymentMethodStore {
    database: Arc<dyn Database>,
    dialect: Dialect,
}

impl PaymentMethodStore {
    pub async fn open(database: Arc<dyn Database>, dialect: Dialect) -> Result<Self> {
        let schema = match dialect {
            Dialect::Sqlite => include_str!("../schema/sqlite.sql"),
            Dialect::Postgres => include_str!("../schema/postgresql.sql"),
        };
        with_transaction(database.as_ref(), |transaction| {
            Box::pin(async move {
                for statement in schema
                    .split(';')
                    .map(str::trim)
                    .filter(|part| !part.is_empty())
                {
                    transaction.query(statement, &[]).await?;
                }
                Ok::<_, DatabaseError>(())
            })
        })
        .await?;
        Ok(Self { database, dialect })
    }

    pub async fn list(&self, user: Uuid) -> Result<Vec<SavedMethod>> {
        self.database.query(
            "SELECT * FROM payment_methods WHERE \"userId\" = $1 ORDER BY \"createdAt\" DESC, id DESC",
            &[Parameter::Uuid(user)],
        ).await?.rows.into_iter().map(saved).collect()
    }

    pub async fn get(&self, user: Uuid, id: Uuid) -> Result<Option<SavedMethod>> {
        self.database
            .query(
                "SELECT * FROM payment_methods WHERE \"userId\" = $1 AND id = $2",
                &[Parameter::Uuid(user), Parameter::Uuid(id)],
            )
            .await?
            .rows
            .into_iter()
            .next()
            .map(saved)
            .transpose()
    }

    pub async fn customer(&self, user: Uuid) -> Result<Option<String>> {
        let stored = self.database.query(
            "SELECT \"customerId\" FROM payment_method_customers WHERE \"userId\" = $1 AND provider = $2 AND \"customerId\" <> '' LIMIT 1",
            &[Parameter::Uuid(user), Parameter::Text(PROVIDER_NAME)],
        ).await?;
        if let Some(mut row) = stored.rows.into_iter().next() {
            return Ok(Some(text(&mut row, "customerId")?));
        }
        let result = self.database.query(
            "SELECT \"providerCustomerId\" FROM payment_methods WHERE \"userId\" = $1 AND provider = $2 AND \"providerCustomerId\" <> '' ORDER BY \"createdAt\" ASC, id ASC LIMIT 1",
            &[Parameter::Uuid(user), Parameter::Text(PROVIDER_NAME)],
        ).await?;
        result
            .rows
            .into_iter()
            .next()
            .map(|mut row| text(&mut row, "providerCustomerId"))
            .transpose()
    }

    pub(crate) async fn create_setup_intent(
        &self,
        user: Uuid,
        provider: Arc<dyn PaymentProvider>,
        records: Option<Arc<dyn PaymentAccountLookup>>,
    ) -> std::result::Result<SetupIntent, SetupIntentError> {
        let dialect = self.dialect;
        with_transaction::<_, SetupIntentError>(self.database.as_ref(), move |transaction| {
            Box::pin(async move {
                lock_account(transaction, dialect, user).await?;
                let stored = stored_customer_tx(transaction, user).await?;
                let mut customer_id = stored.clone();
                if customer_id.is_none() {
                    customer_id = method_customer_tx(transaction, user).await?;
                }
                if customer_id.is_none() {
                    if let Some(records) = records {
                        if let Ok(Some(payment)) = records.lookup(user, PROVIDER_NAME).await {
                            customer_id = payment
                                .data
                                .get("customerId")
                                .and_then(|value| value.as_str())
                                .filter(|value| !value.is_empty())
                                .map(str::to_owned);
                        }
                    }
                }
                let idempotency_key =
                    setup_intent_idempotency_key(user, Utc::now().timestamp_millis());
                let intent = provider
                    .setup_intent(SetupIntentParams {
                        customer_id: customer_id.clone(),
                        metadata: [("userId".to_owned(), user.to_string())].into(),
                        idempotency_key: Some(idempotency_key),
                    })
                    .await
                    .map_err(|error| match error {
                        PaymentError::NotConfigured(cfg) => SetupIntentError::NotConfigured(cfg),
                        PaymentError::Unsupported => SetupIntentError::Unsupported,
                        _ => SetupIntentError::Failed,
                    })?;
                if intent.customer_id.is_empty()
                    || intent.client_secret.is_empty()
                    || intent.id.is_empty()
                    || customer_id
                        .as_deref()
                        .is_some_and(|expected| expected != intent.customer_id)
                {
                    return Err(SetupIntentError::InvalidProviderResponse);
                }
                if stored.is_none() {
                    let row = transaction
                        .query(
                            "INSERT INTO payment_method_customers (\"userId\", provider, \"customerId\") VALUES ($1, $2, $3) RETURNING \"customerId\"",
                            &[
                                Parameter::Uuid(user),
                                Parameter::Text(PROVIDER_NAME),
                                Parameter::Text(&intent.customer_id),
                            ],
                        )
                        .await?
                        .rows
                        .into_iter()
                        .next();
                    let persisted = row
                        .map(|mut row| text(&mut row, "customerId"))
                        .transpose()?;
                    if persisted.as_deref() != Some(intent.customer_id.as_str()) {
                        return Err(SetupIntentError::CustomerConflict);
                    }
                }
                Ok(intent)
            })
        })
        .await
    }

    pub async fn attach_payment_method(
        &self,
        user_id: Uuid,
        provider_payment_method_id: &str,
        provider: Arc<dyn PaymentProvider>,
        records: Option<Arc<dyn PaymentAccountLookup>>,
    ) -> std::result::Result<SavedMethod, AttachPaymentMethodError> {
        let dialect = self.dialect;
        let method_id = provider_payment_method_id.to_owned();
        with_transaction::<_, AttachPaymentMethodError>(self.database.as_ref(), move |transaction| {
            Box::pin(async move {
                lock_account(transaction, dialect, user_id).await?;
                let stored = stored_customer_tx(transaction, user_id).await?;
                let mut customer_id = stored.clone();
                if customer_id.is_none() {
                    customer_id = method_customer_tx(transaction, user_id).await?;
                }
                if customer_id.is_none() {
                    if let Some(records) = records {
                        if let Ok(Some(payment)) = records.lookup(user_id, PROVIDER_NAME).await {
                            customer_id = payment
                                .data
                                .get("customerId")
                                .and_then(|value| value.as_str())
                                .filter(|value| !value.is_empty())
                                .map(str::to_owned);
                        }
                    }
                }
                let pm = match provider.payment_method(&method_id).await {
                    Ok(Some(method)) => method,
                    Ok(None) | Err(PaymentError::NotFound | PaymentError::InvalidInput) => {
                        return Err(AttachPaymentMethodError::NotFound);
                    }
                    Err(PaymentError::NotConfigured(cfg)) => {
                        return Err(AttachPaymentMethodError::NotConfigured(cfg));
                    }
                    Err(PaymentError::Unsupported) => {
                        return Err(AttachPaymentMethodError::Unsupported);
                    }
                    Err(_) => return Err(AttachPaymentMethodError::Failed),
                };
                let Some(customer_id) = customer_id.filter(|id| !id.is_empty()) else {
                    return Err(AttachPaymentMethodError::NotFound);
                };
                if method_id.trim().is_empty()
                    || pm.id != method_id
                    || pm.customer_id.as_deref() != Some(customer_id.as_str())
                {
                    return Err(AttachPaymentMethodError::NotFound);
                }
                if stored.is_none() {
                    if let Err(error) = transaction
                        .query(
                            "INSERT INTO payment_method_customers (\"userId\", provider, \"customerId\") VALUES ($1, $2, $3)",
                            &[
                                Parameter::Uuid(user_id),
                                Parameter::Text(PROVIDER_NAME),
                                Parameter::Text(&customer_id),
                            ],
                        )
                        .await
                    {
                        return Err(match error.kind() {
                            ErrorKind::UniqueViolation => AttachPaymentMethodError::NotFound,
                            _ => AttachPaymentMethodError::Failed,
                        });
                    }
                }
                let existing = transaction
                    .query(
                        "SELECT * FROM payment_methods WHERE \"providerPaymentMethodId\" = $1",
                        &[Parameter::Text(&pm.id)],
                    )
                    .await?
                    .rows
                    .into_iter()
                    .next()
                    .map(saved)
                    .transpose()?;
                if let Some(existing) = existing {
                    if existing.user_id != user_id || existing.provider_customer_id != customer_id {
                        return Err(AttachPaymentMethodError::NotFound);
                    }
                    return Ok(existing);
                }
                let any = transaction
                    .query(
                        "SELECT 1 FROM payment_methods WHERE \"userId\" = $1 LIMIT 1",
                        &[Parameter::Uuid(user_id)],
                    )
                    .await?;
                let is_default = any.rows.is_empty();
                let params = [
                    Parameter::Uuid(Uuid::new_v4()),
                    Parameter::Uuid(user_id),
                    Parameter::Text(PROVIDER_NAME),
                    Parameter::Text(&customer_id),
                    Parameter::Text(&pm.id),
                    Parameter::Text(&pm.last4),
                    Parameter::Text(&pm.brand),
                    Parameter::Integer(i64::from(pm.exp_month)),
                    Parameter::Integer(i64::from(pm.exp_year)),
                    Parameter::Boolean(is_default),
                    Parameter::Timestamp(Utc::now()),
                ];
                let row = transaction
                    .query(
                        "INSERT INTO payment_methods (id, \"userId\", provider, \"providerCustomerId\", \"providerPaymentMethodId\", last4, brand, \"expMonth\", \"expYear\", \"isDefault\", \"createdAt\") VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *",
                        &params,
                    )
                    .await?
                    .rows
                    .into_iter()
                    .next()
                    .ok_or_else(decode_error)?;
                Ok(saved(row)?)
            })
        })
        .await
    }

    pub async fn attach(&self, attachment: VerifiedAttachment) -> Result<SavedMethod> {
        if attachment.customer_id.is_empty() || attachment.method.id.is_empty() {
            return Err(DatabaseError::new(ErrorKind::InvalidParameters, None, None));
        }
        let dialect = self.dialect;
        with_transaction(self.database.as_ref(), move |transaction| Box::pin(async move {
            let user = attachment.user_id;
            lock_account(transaction, dialect, user).await?;
            match stored_customer_tx(transaction, user).await? {
                Some(stored) if stored != attachment.customer_id => {
                    return Err(DatabaseError::new(ErrorKind::UniqueViolation, None, None));
                }
                None => {
                    transaction
                        .query(
                            "INSERT INTO payment_method_customers (\"userId\", provider, \"customerId\") VALUES ($1, $2, $3)",
                            &[
                                Parameter::Uuid(user),
                                Parameter::Text(PROVIDER_NAME),
                                Parameter::Text(&attachment.customer_id),
                            ],
                        )
                        .await?;
                }
                Some(_) => {}
            }
            let existing = transaction.query(
                "SELECT * FROM payment_methods WHERE \"providerPaymentMethodId\" = $1",
                &[Parameter::Text(&attachment.method.id)],
            ).await?.rows.into_iter().next().map(saved).transpose()?;
            if let Some(existing) = existing {
                if existing.user_id != user || existing.provider_customer_id != attachment.customer_id {
                    return Err(DatabaseError::new(ErrorKind::UniqueViolation, None, None));
                }
                if attachment.set_default && !existing.is_default {
                    return set_default(transaction, user, existing.id).await?.ok_or_else(decode_error);
                }
                return Ok(existing);
            }
            let any = transaction.query(
                "SELECT 1 FROM payment_methods WHERE \"userId\" = $1 LIMIT 1",
                &[Parameter::Uuid(user)],
            ).await?;
            let is_default = attachment.set_default || any.rows.is_empty();
            if attachment.set_default {
                clear_default(transaction, user).await?;
            }
            let method = attachment.method;
            let params = [
                Parameter::Uuid(Uuid::new_v4()), Parameter::Uuid(user), Parameter::Text(PROVIDER_NAME),
                Parameter::Text(&attachment.customer_id), Parameter::Text(&method.id),
                Parameter::Text(&method.last4), Parameter::Text(&method.brand),
                Parameter::Integer(i64::from(method.exp_month)), Parameter::Integer(i64::from(method.exp_year)),
                Parameter::Boolean(is_default), Parameter::Timestamp(Utc::now()),
            ];
            let row = transaction.query(
                "INSERT INTO payment_methods (id, \"userId\", provider, \"providerCustomerId\", \"providerPaymentMethodId\", last4, brand, \"expMonth\", \"expYear\", \"isDefault\", \"createdAt\") VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *",
                &params,
            ).await?.rows.into_iter().next().ok_or_else(decode_error)?;
            saved(row)
        })).await
    }

    pub async fn set_default(&self, user: Uuid, id: Uuid) -> Result<Option<SavedMethod>> {
        let dialect = self.dialect;
        with_transaction(self.database.as_ref(), move |transaction| {
            Box::pin(async move {
                lock_account(transaction, dialect, user).await?;
                let target = transaction
                    .query(
                        "SELECT 1 FROM payment_methods WHERE \"userId\" = $1 AND id = $2",
                        &[Parameter::Uuid(user), Parameter::Uuid(id)],
                    )
                    .await?;
                if target.rows.is_empty() {
                    return Ok(None);
                }
                set_default(transaction, user, id).await
            })
        })
        .await
    }

    pub async fn remove(&self, user: Uuid, id: Uuid) -> Result<Option<SavedMethod>> {
        let dialect = self.dialect;
        with_transaction(self.database.as_ref(), move |transaction| {
            Box::pin(async move {
                lock_account(transaction, dialect, user).await?;
                transaction
                    .query(
                        "DELETE FROM payment_methods WHERE \"userId\" = $1 AND id = $2 RETURNING *",
                        &[Parameter::Uuid(user), Parameter::Uuid(id)],
                    )
                    .await?
                    .rows
                    .into_iter()
                    .next()
                    .map(saved)
                    .transpose()
            })
        })
        .await
    }
}

async fn stored_customer_tx(
    transaction: &mut dyn Transaction,
    user: Uuid,
) -> Result<Option<String>> {
    let result = transaction
        .query(
            "SELECT \"customerId\" FROM payment_method_customers WHERE \"userId\" = $1 AND provider = $2 AND \"customerId\" <> '' LIMIT 1",
            &[Parameter::Uuid(user), Parameter::Text(PROVIDER_NAME)],
        )
        .await?;
    result
        .rows
        .into_iter()
        .next()
        .map(|mut row| text(&mut row, "customerId"))
        .transpose()
}

async fn method_customer_tx(
    transaction: &mut dyn Transaction,
    user: Uuid,
) -> Result<Option<String>> {
    let result = transaction
        .query(
            "SELECT \"providerCustomerId\" FROM payment_methods WHERE \"userId\" = $1 AND provider = $2 AND \"providerCustomerId\" <> '' ORDER BY \"createdAt\" ASC, id ASC LIMIT 1",
            &[Parameter::Uuid(user), Parameter::Text(PROVIDER_NAME)],
        )
        .await?;
    result
        .rows
        .into_iter()
        .next()
        .map(|mut row| text(&mut row, "providerCustomerId"))
        .transpose()
}

async fn lock_account(
    transaction: &mut dyn Transaction,
    dialect: Dialect,
    user: Uuid,
) -> Result<()> {
    match dialect {
        Dialect::Postgres => {
            let scope = format!("payment-methods:{user}");
            transaction
                .query(
                    "SELECT 1 FROM pg_advisory_xact_lock(hashtextextended($1, 0))",
                    &[Parameter::Text(&scope)],
                )
                .await?;
        }
        Dialect::Sqlite => {
            transaction
                .query(
                    "UPDATE payment_method_customers SET \"customerId\" = \"customerId\" WHERE 0",
                    &[],
                )
                .await?;
        }
    }
    Ok(())
}

async fn clear_default(transaction: &mut dyn Transaction, user: Uuid) -> Result<()> {
    transaction.query(
        "UPDATE payment_methods SET \"isDefault\" = false WHERE \"userId\" = $1 AND \"isDefault\" = true",
        &[Parameter::Uuid(user)],
    ).await?;
    Ok(())
}

async fn set_default(
    transaction: &mut dyn Transaction,
    user: Uuid,
    id: Uuid,
) -> Result<Option<SavedMethod>> {
    clear_default(transaction, user).await?;
    transaction.query(
        "UPDATE payment_methods SET \"isDefault\" = true WHERE \"userId\" = $1 AND id = $2 RETURNING *",
        &[Parameter::Uuid(user), Parameter::Uuid(id)],
    ).await?.rows.into_iter().next().map(saved).transpose()
}

fn saved(mut row: Row) -> Result<SavedMethod> {
    let created = text(&mut row, "createdAt")?;
    let is_default = match row.remove("isDefault") {
        Some(Cell::Boolean(value)) => value,
        Some(Cell::Integer(value @ (0 | 1))) => value == 1,
        _ => return Err(decode_error()),
    };
    Ok(SavedMethod {
        id: text(&mut row, "id")?.parse().map_err(|_| decode_error())?,
        user_id: text(&mut row, "userId")?
            .parse()
            .map_err(|_| decode_error())?,
        provider: text(&mut row, "provider")?,
        provider_customer_id: text(&mut row, "providerCustomerId")?,
        provider_payment_method_id: text(&mut row, "providerPaymentMethodId")?,
        last4: text(&mut row, "last4")?,
        brand: text(&mut row, "brand")?,
        exp_month: integer(&mut row, "expMonth")?,
        exp_year: integer(&mut row, "expYear")?,
        is_default,
        created_at: DateTime::parse_from_rfc3339(&created).map_or(created, |value| {
            value.to_rfc3339_opts(SecondsFormat::Millis, true)
        }),
    })
}

fn text(row: &mut Row, name: &str) -> Result<String> {
    match row.remove(name) {
        Some(Cell::Text(value)) => Ok(value),
        _ => Err(decode_error()),
    }
}

fn integer<T: TryFrom<i64>>(row: &mut Row, name: &str) -> Result<T> {
    match row.remove(name) {
        Some(Cell::Integer(value)) => T::try_from(value).map_err(|_| decode_error()),
        _ => Err(decode_error()),
    }
}

fn decode_error() -> DatabaseError {
    DatabaseError::new(ErrorKind::Decode, None, None)
}
