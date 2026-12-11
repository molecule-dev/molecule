use std::{collections::BTreeSet, fmt, num::NonZeroU32, sync::Arc};

use chrono::{DateTime, Datelike, Utc};
use molecule_api::{
    data_store::{Comparison, DataStore, Filter, Identifier, Order, Page},
    database::{
        Cell, Database, DatabaseError, ErrorKind, Parameter, ParameterType, Row, Transaction,
        with_transaction,
    },
};
use serde::Serialize;
use serde_json::{Map, Value};
use uuid::Uuid;

use crate::{
    InvalidInvoice, Invoice, InvoiceStatus, Totals, compute_totals,
    model::{InvoicePatch, NewInvoice, add_money, due_date, round_money},
};

type Result<T> = std::result::Result<T, Failure>;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Dialect {
    Sqlite,
    Postgres,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub enum InvoiceStoreError {
    Database,
    Invalid(InvalidInvoice),
    InvalidAmount,
    InvalidDueDate,
}

impl fmt::Display for InvoiceStoreError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Database => f.write_str("invoice database operation failed"),
            Self::Invalid(error) => error.fmt(f),
            Self::InvalidAmount => f.write_str("Invoice amount exceeds the supported range"),
            Self::InvalidDueDate => f.write_str("Invoice due date is invalid"),
        }
    }
}

impl std::error::Error for InvoiceStoreError {}

pub(crate) type Failure = InvoiceStoreError;

impl From<DatabaseError> for InvoiceStoreError {
    fn from(_: DatabaseError) -> Self {
        Self::Database
    }
}

impl From<InvalidInvoice> for InvoiceStoreError {
    fn from(error: InvalidInvoice) -> Self {
        if error.exceeds_amount_limit() {
            Self::InvalidAmount
        } else {
            Self::Invalid(error)
        }
    }
}

#[derive(Clone)]
pub struct InvoiceStore {
    database: Arc<dyn Database>,
    dialect: Dialect,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct InvoiceList {
    pub data: Vec<Invoice>,
    pub total: u64,
    pub page: u32,
    pub limit: u32,
}

pub(crate) type Listing = InvoiceList;

pub(crate) enum Change {
    Update(InvoicePatch),
    Payment(f64),
    Delete,
}

impl InvoiceStore {
    pub async fn open(
        database: Arc<dyn Database>,
        dialect: Dialect,
    ) -> std::result::Result<Self, DatabaseError> {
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
                Ok::<_, DatabaseError>(())
            })
        })
        .await?;
        Ok(Self { database, dialect })
    }

    pub async fn list(
        &self,
        user: Uuid,
        client: Option<&str>,
        status: Option<&str>,
        page: u32,
        limit: NonZeroU32,
    ) -> Result<InvoiceList> {
        let page = page.max(1);
        let mut filters = vec![equal("user_id", Parameter::Uuid(user))];
        for (column, value) in [("client_id", client), ("status", status)] {
            if let Some(value) = value.filter(|value| !value.is_empty()) {
                filters.push(equal(column, Parameter::Text(value)));
            }
        }
        let store = DataStore::new(self.database.clone());
        let table = identifier("invoices");
        let total = store.count(&table, &filters).await?;
        let offset = u64::from(page - 1) * u64::from(limit.get());
        if offset >= total {
            return Ok(InvoiceList {
                data: Vec::new(),
                total,
                page,
                limit: limit.get(),
            });
        }
        let order = [("issue_date", true), ("created_at", true), ("id", false)].map(
            |(name, descending)| Order {
                column: identifier(name),
                descending,
            },
        );
        let window = Page {
            limit,
            offset: offset.try_into().map_err(|_| Failure::Database)?,
        };
        let rows = store.find_many(&table, &filters, &order, window).await?;
        let data = rows
            .into_iter()
            .map(invoice)
            .collect::<std::result::Result<_, _>>()?;
        Ok(InvoiceList {
            data,
            total,
            page,
            limit: limit.get(),
        })
    }

    pub async fn get(&self, user: Uuid, id: Uuid) -> Result<Option<Invoice>> {
        DataStore::new(self.database.clone())
            .find_one(
                &identifier("invoices"),
                &[
                    equal("user_id", Parameter::Uuid(user)),
                    equal("id", Parameter::Uuid(id)),
                ],
            )
            .await?
            .map(invoice)
            .transpose()
            .map_err(Into::into)
    }

    pub async fn create(&self, user: Uuid, input: NewInvoice) -> Result<Invoice> {
        let totals = input.validate()?;
        let due = input
            .due_date
            .as_deref()
            .map(|value| due_date(value).ok_or(Failure::InvalidDueDate))
            .transpose()?;
        let dialect = self.dialect;
        with_transaction(self.database.as_ref(), move |transaction| {
            Box::pin(async move {
                lock_numbering(transaction, dialect, user).await?;
                let now = Utc::now();
                let number = next_number(transaction, user, now.year()).await?;
                let items = serde_json::to_value(input.items).map_err(|_| Failure::Database)?;
                let tax_rate = round_money(input.tax_rate.unwrap_or_default())?;
                let mut values = vec![
                    bind("id", Parameter::Uuid(Uuid::new_v4())),
                    bind("user_id", Parameter::Uuid(user)),
                    bind("client_id", Parameter::Text(&input.client_id)),
                    bind("number", Parameter::Text(&number)),
                    bind("status", Parameter::Text(InvoiceStatus::Draft.as_str())),
                    bind("items", Parameter::Json(&items)),
                    bind("tax_rate", Parameter::Float(tax_rate)),
                    bind("amount_paid", Parameter::Float(0.0)),
                    bind(
                        "currency",
                        Parameter::Text(input.currency.as_deref().unwrap_or("USD")),
                    ),
                    bind("issue_date", Parameter::Date(now.date_naive())),
                    bind(
                        "due_date",
                        due.map_or(Parameter::Null(ParameterType::Date), Parameter::Date),
                    ),
                    bind(
                        "notes",
                        input
                            .notes
                            .as_deref()
                            .map_or(Parameter::Null(ParameterType::Text), Parameter::Text),
                    ),
                    bind("created_at", Parameter::Timestamp(now)),
                    bind("updated_at", Parameter::Timestamp(now)),
                ];
                values.extend(totals_fields(totals));
                let row = DataStore::in_transaction(transaction)
                    .create(&identifier("invoices"), &values, &[])
                    .await?
                    .ok_or(Failure::Database)?;
                Ok(invoice(row)?)
            })
        })
        .await
    }

    pub async fn update(
        &self,
        user: Uuid,
        id: Uuid,
        patch: InvoicePatch,
    ) -> Result<Option<Invoice>> {
        self.change(user, id, Change::Update(patch)).await
    }

    pub async fn delete(&self, user: Uuid, id: Uuid) -> Result<bool> {
        Ok(self.change(user, id, Change::Delete).await?.is_some())
    }

    pub async fn record_payment(
        &self,
        user: Uuid,
        id: Uuid,
        amount: f64,
    ) -> Result<Option<Invoice>> {
        if !amount.is_finite() || amount <= 0.0 {
            return Err(Failure::InvalidAmount);
        }
        self.change(user, id, Change::Payment(amount)).await
    }

    pub(crate) async fn change(
        &self,
        user: Uuid,
        id: Uuid,
        change: Change,
    ) -> Result<Option<Invoice>> {
        if let Change::Update(patch) = &change {
            patch.validate()?;
        }
        let dialect = self.dialect;
        with_transaction(self.database.as_ref(), move |transaction| {
            Box::pin(async move {
                let Some(existing) = lock_invoice(transaction, dialect, user, id).await? else {
                    return Ok(None);
                };
                let store = DataStore::in_transaction(transaction);
                match change {
                    Change::Delete => {
                        store
                            .delete_by_id(&identifier("invoices"), Parameter::Uuid(id))
                            .await?;
                        Ok(Some(existing))
                    }
                    Change::Update(patch) => update(store, existing, patch).await,
                    Change::Payment(amount) => pay(store, existing, amount).await,
                }
            })
        })
        .await
    }
}

async fn lock_numbering(
    transaction: &mut dyn Transaction,
    dialect: Dialect,
    user: Uuid,
) -> Result<()> {
    match dialect {
        Dialect::Postgres => {
            let key = format!("invoice-number:{user}");
            transaction
                .query(
                    "SELECT 1 FROM pg_advisory_xact_lock(hashtextextended($1,0))",
                    &[Parameter::Text(&key)],
                )
                .await?;
        }
        Dialect::Sqlite => write_lock(transaction).await?,
    }
    Ok(())
}

async fn write_lock(transaction: &mut dyn Transaction) -> Result<()> {
    transaction
        .query("UPDATE invoices SET updated_at = updated_at WHERE 0", &[])
        .await?;
    Ok(())
}

async fn next_number(transaction: &mut dyn Transaction, user: Uuid, year: i32) -> Result<String> {
    let result = transaction
        .query(
            "SELECT number FROM invoices WHERE user_id = $1",
            &[Parameter::Uuid(user)],
        )
        .await?;
    let mut sequence = result.rows.len().saturating_add(1);
    let numbers: BTreeSet<_> = result
        .rows
        .into_iter()
        .filter_map(|mut row| match row.remove("number") {
            Some(Cell::Text(number)) => Some(number),
            _ => None,
        })
        .collect();
    loop {
        let candidate = format!("INV-{year}-{sequence:04}");
        if !numbers.contains(&candidate) {
            return Ok(candidate);
        }
        sequence = sequence.checked_add(1).ok_or(Failure::Database)?;
    }
}

async fn lock_invoice(
    transaction: &mut dyn Transaction,
    dialect: Dialect,
    user: Uuid,
    id: Uuid,
) -> Result<Option<Invoice>> {
    let sql = match dialect {
        Dialect::Postgres => "SELECT * FROM invoices WHERE user_id = $1 AND id = $2 FOR UPDATE",
        Dialect::Sqlite => {
            write_lock(transaction).await?;
            "SELECT * FROM invoices WHERE user_id = $1 AND id = $2"
        }
    };
    transaction
        .query(sql, &[Parameter::Uuid(user), Parameter::Uuid(id)])
        .await?
        .rows
        .into_iter()
        .next()
        .map(invoice)
        .transpose()
        .map_err(Into::into)
}

async fn update(
    store: DataStore<'_>,
    previous: Invoice,
    patch: InvoicePatch,
) -> Result<Option<Invoice>> {
    let now = Utc::now();
    let mut changes = vec![bind("updated_at", Parameter::Timestamp(now))];
    let rate = patch.tax_rate.unwrap_or(previous.tax_rate);
    let mut total_for_paid = previous.total;
    if patch.items.is_some() || patch.tax_rate.is_some() {
        let totals = compute_totals(patch.items.as_deref().unwrap_or(&previous.items), rate)?;
        changes.extend(totals_fields(totals));
        total_for_paid = totals.total;
    }
    let items = patch
        .items
        .as_ref()
        .map(serde_json::to_value)
        .transpose()
        .map_err(|_| Failure::Database)?;
    if let Some(items) = &items {
        changes.push(bind("items", Parameter::Json(items)));
    }
    if let Some(tax) = patch.tax_rate {
        changes.push(bind("tax_rate", Parameter::Float(round_money(tax)?)));
    }
    if let Some(value) = &patch.due_date {
        let date = due_date(value).ok_or(Failure::InvalidDueDate)?;
        changes.push(bind("due_date", Parameter::Date(date)));
    }
    if let Some(notes) = &patch.notes {
        changes.push(bind("notes", Parameter::Text(notes)));
    }
    if let Some(currency) = &patch.currency {
        changes.push(bind("currency", Parameter::Text(currency)));
    }
    if let Some(status) = patch.status {
        changes.push(bind("status", Parameter::Text(status.as_str())));
        if status == InvoiceStatus::Paid && previous.status != InvoiceStatus::Paid {
            changes.push(bind("amount_paid", Parameter::Float(total_for_paid)));
            changes.push(bind("paid_at", Parameter::Timestamp(now)));
        }
    }
    save(&store, previous.id, &changes).await
}

async fn pay(store: DataStore<'_>, previous: Invoice, amount: f64) -> Result<Option<Invoice>> {
    if !amount.is_finite() || amount <= 0.0 {
        return Err(InvalidInvoice::new("amount", "too_small", "Amount must be positive").into());
    }
    let paid = add_money(previous.amount_paid, amount)?;
    let complete = paid >= previous.total;
    let status = if complete {
        InvoiceStatus::Paid
    } else {
        InvoiceStatus::Partial
    };
    let now = Utc::now();
    let mut changes = vec![
        bind("amount_paid", Parameter::Float(paid)),
        bind("status", Parameter::Text(status.as_str())),
        bind("updated_at", Parameter::Timestamp(now)),
    ];
    if complete {
        changes.push(bind("paid_at", Parameter::Timestamp(now)));
    }
    save(&store, previous.id, &changes).await
}

async fn save(
    store: &DataStore<'_>,
    id: Uuid,
    changes: &[(Identifier, Parameter<'_>)],
) -> Result<Option<Invoice>> {
    store
        .update_by_id(&identifier("invoices"), Parameter::Uuid(id), changes)
        .await?
        .map(invoice)
        .transpose()
        .map_err(Into::into)
}

fn totals_fields(totals: Totals) -> [(Identifier, Parameter<'static>); 3] {
    [
        bind("subtotal", Parameter::Float(totals.subtotal)),
        bind("tax_amount", Parameter::Float(totals.tax_amount)),
        bind("total", Parameter::Float(totals.total)),
    ]
}

fn bind<'a>(name: &str, parameter: Parameter<'a>) -> (Identifier, Parameter<'a>) {
    (identifier(name), parameter)
}

fn identifier(name: &str) -> Identifier {
    Identifier::new(name).expect("known invoice identifier")
}

fn equal<'a>(name: &str, value: Parameter<'a>) -> Filter<'a> {
    Filter {
        column: identifier(name),
        comparison: Comparison::Equal(value),
    }
}

fn invoice(row: Row) -> std::result::Result<Invoice, DatabaseError> {
    let decode_error = || DatabaseError::new(ErrorKind::Decode, None, None);
    let mut fields = Map::new();
    for (key, cell) in row {
        let value = match cell {
            Cell::Text(value) if key == "items" => {
                serde_json::from_str(&value).map_err(|_| decode_error())?
            }
            Cell::Text(value)
                if matches!(
                    key.as_str(),
                    "subtotal" | "tax_rate" | "tax_amount" | "total" | "amount_paid"
                ) =>
            {
                Value::from(value.parse::<f64>().map_err(|_| decode_error())?)
            }
            Cell::Text(value)
                if matches!(key.as_str(), "created_at" | "updated_at" | "paid_at") =>
            {
                Value::String(
                    DateTime::parse_from_rfc3339(&value).map_or(value, |date| date.to_rfc3339()),
                )
            }
            Cell::Text(value) => Value::String(value),
            Cell::Float(value) => Value::from(value),
            Cell::Integer(value) => Value::from(value),
            Cell::Json(value) => value,
            Cell::Null => Value::Null,
            Cell::Boolean(value) => Value::Bool(value),
            Cell::Bytes(_) => return Err(decode_error()),
        };
        fields.insert(key, value);
    }
    serde_json::from_value(Value::Object(fields)).map_err(|_| decode_error())
}
