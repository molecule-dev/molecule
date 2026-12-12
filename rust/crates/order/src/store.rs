use std::{collections::HashMap, num::NonZeroU32, sync::Arc};

use chrono::{DateTime, SecondsFormat, Utc};
use molecule_api::{
    data_store::{Comparison, DataStore, Filter, Identifier, Order as Sort, Page},
    database::{
        Cell, Database, DatabaseError, ErrorKind, Parameter, ParameterType, Row, Transaction,
        with_transaction,
    },
};
use serde::de::DeserializeOwned;
use serde_json::{Map, Value};
use uuid::Uuid;

use crate::{
    Order, OrderEvent, OrderItem, OrderStatus, Paginated,
    model::{Amounts, Money, NewItem, NewOrder},
};

#[derive(Clone, Copy)]
pub enum Dialect {
    Sqlite,
    Postgres,
}

#[derive(Clone)]
pub struct OrderStore {
    database: Arc<dyn Database>,
    dialect: Dialect,
}

#[derive(Debug)]
pub(crate) enum CreateError {
    UnknownProduct,
    AmountOutOfRange,
    Database,
}

impl From<DatabaseError> for CreateError {
    fn from(_error: DatabaseError) -> Self {
        Self::Database
    }
}

impl OrderStore {
    pub async fn open(
        database: Arc<dyn Database>,
        dialect: Dialect,
    ) -> Result<Self, DatabaseError> {
        let mut transaction = database.begin_schema("orders").await?;
        for statement in include_str!("schema.sql")
            .split(';')
            .map(str::trim)
            .filter(|statement| !statement.is_empty())
        {
            transaction.query(statement, &[]).await?;
        }
        let needs_position = match dialect {
            Dialect::Postgres => false,
            Dialect::Sqlite => !transaction
                .query("PRAGMA table_info(order_items)", &[])
                .await?
                .rows
                .iter()
                .any(|row| row.get("name") == Some(&Cell::Text(String::from("position")))),
        };
        if needs_position {
            transaction.query("ALTER TABLE order_items ADD COLUMN position INTEGER NOT NULL DEFAULT 0 CHECK (position >= 0)", &[]).await?;
        }
        if matches!(dialect, Dialect::Postgres) {
            transaction.query("ALTER TABLE order_items ADD COLUMN IF NOT EXISTS position INTEGER NOT NULL DEFAULT 0 CHECK (position >= 0)", &[]).await?;
            restore_postgres_defaults(transaction.as_mut()).await?;
        }
        transaction.commit().await?;
        Ok(Self { database, dialect })
    }

    pub(crate) async fn create(
        &self,
        user: Uuid,
        input: NewOrder,
        items: Vec<NewItem>,
        amounts: Amounts,
    ) -> Result<Order, CreateError> {
        let prices = self.prices(&items).await?;
        let subtotal = items
            .iter()
            .zip(&prices)
            .try_fold(0_i64, |sum, (item, price)| {
                sum.checked_add(price.line_total(item.quantity)?)
            });
        let (subtotal, total) = subtotal
            .and_then(|sum| amounts.total(sum))
            .ok_or(CreateError::AmountOutOfRange)?;
        let shipping = input
            .shipping_address
            .map(serde_json::to_value)
            .transpose()
            .map_err(|_| decode_error())?;
        let billing = input
            .billing_address
            .map(serde_json::to_value)
            .transpose()
            .map_err(|_| decode_error())?;
        with_transaction(self.database.as_ref(), |transaction| {
            Box::pin(async move {
                let data = DataStore::in_transaction(transaction);
                let id = Uuid::new_v4();
                let now = Utc::now();
                let status = OrderStatus::Pending;
                let row = data
                    .create(
                        &column("orders"),
                        &[
                            ("id", Parameter::Uuid(id)),
                            ("userId", Parameter::Uuid(user)),
                            ("status", Parameter::Text(status.as_str())),
                            ("subtotal", Parameter::Float(subtotal.value())),
                            ("tax", Parameter::Float(amounts.tax.value())),
                            ("shipping", Parameter::Float(amounts.shipping.value())),
                            ("discount", Parameter::Float(amounts.discount.value())),
                            ("total", Parameter::Float(total.value())),
                            ("shippingAddress", optional_json(shipping.as_ref())),
                            ("billingAddress", optional_json(billing.as_ref())),
                            ("paymentId", optional_text(input.payment_id.as_deref())),
                            ("notes", optional_text(input.notes.as_deref())),
                            ("createdAt", Parameter::Timestamp(now)),
                            ("updatedAt", Parameter::Timestamp(now)),
                        ]
                        .map(field),
                        &[],
                    )
                    .await?
                    .ok_or_else(decode_error)?;
                let mut order = decode_order(row)?;
                for (position, (item, price)) in items.iter().zip(prices).enumerate() {
                    let row = data
                        .create(
                            &column("order_items"),
                            &[
                                ("id", Parameter::Uuid(Uuid::new_v4())),
                                ("orderId", Parameter::Uuid(id)),
                                ("productId", Parameter::Text(&item.product_id)),
                                ("variantId", optional_text(item.variant_id.as_deref())),
                                ("name", Parameter::Text(&item.name)),
                                ("price", Parameter::Float(price.value())),
                                ("quantity", Parameter::Integer(i64::from(item.quantity))),
                                ("image", optional_text(item.image.as_deref())),
                                ("position", Parameter::Integer(position as i64)),
                            ]
                            .map(field),
                            &[],
                        )
                        .await?
                        .ok_or_else(decode_error)?;
                    order.items.push(decode_item(row)?);
                }
                event(&data, id, status, None, now).await?;
                Ok(order)
            })
        })
        .await
    }

    async fn prices(&self, items: &[NewItem]) -> Result<Vec<Money>, CreateError> {
        if !self.table_exists("products").await? {
            return items
                .iter()
                .map(|item| Money::read(item.price).ok_or(CreateError::AmountOutOfRange))
                .collect();
        }
        let variants = items.iter().any(|item| item.variant_id.is_some())
            && self.table_exists("product_variants").await?;
        let mut products = HashMap::new();
        let mut overrides = HashMap::new();
        let mut prices = Vec::with_capacity(items.len());
        for item in items {
            let product_id = item.product_id.as_str();
            let base = if let Some(price) = products.get(product_id) {
                *price
            } else {
                let result = self.database.query(
                    r#"SELECT price FROM products WHERE CAST(id AS TEXT) = $1 AND "deletedAt" IS NULL"#,
                    &[Parameter::Text(product_id)],
                ).await?;
                let price = result
                    .rows
                    .first()
                    .and_then(|row| numeric(row.get("price")))
                    .and_then(Money::read)
                    .ok_or(CreateError::UnknownProduct)?;
                products.insert(product_id, price);
                price
            };
            let price = if let Some(variant) = item.variant_id.as_deref().filter(|_| variants) {
                let key = (product_id, variant);
                if let Some(price) = overrides.get(&key) {
                    *price
                } else {
                    let result = self.database.query(
                        r#"SELECT price FROM product_variants WHERE CAST(id AS TEXT) = $1 AND CAST("productId" AS TEXT) = $2"#,
                        &[Parameter::Text(variant), Parameter::Text(product_id)],
                    ).await?;
                    let price = match result.rows.first().and_then(|row| row.get("price")) {
                        None | Some(Cell::Null) => base,
                        value => numeric(value)
                            .and_then(Money::read)
                            .ok_or(CreateError::UnknownProduct)?,
                    };
                    overrides.insert(key, price);
                    price
                }
            } else {
                base
            };
            prices.push(price);
        }
        Ok(prices)
    }

    async fn table_exists(&self, table: &str) -> Result<bool, DatabaseError> {
        let sql = match self.dialect {
            Dialect::Sqlite => {
                "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type IN ('table', 'view') AND name = $1) AS present"
            }
            Dialect::Postgres => "SELECT to_regclass($1) IS NOT NULL AS present",
        };
        let result = self.database.query(sql, &[Parameter::Text(table)]).await?;
        match result.rows.first().and_then(|row| row.get("present")) {
            Some(Cell::Boolean(present)) => Ok(*present),
            Some(Cell::Integer(present)) => Ok(*present != 0),
            _ => Err(decode_error()),
        }
    }

    pub(crate) async fn read(&self, id: Uuid) -> Result<Option<Order>, DatabaseError> {
        self.data()
            .find_by_id(&column("orders"), Parameter::Uuid(id))
            .await?
            .map(decode_order)
            .transpose()
    }

    pub(crate) async fn with_items(&self, mut order: Order) -> Result<Order, DatabaseError> {
        order.items = items(&self.data(), order.id).await?;
        Ok(order)
    }

    pub(crate) async fn list(
        &self,
        user: Uuid,
        status: Option<&str>,
        page: Page,
        number: u32,
    ) -> Result<Paginated<Order>, DatabaseError> {
        let data = self.data();
        let mut filters = vec![equals("userId", Parameter::Uuid(user))];
        if let Some(status) = status.filter(|status| !status.is_empty()) {
            filters.push(equals("status", Parameter::Text(status)));
        }
        let (rows, total) = data
            .find_many_with_count(
                &column("orders"),
                &filters,
                &[order("createdAt", true), order("id", true)],
                page,
            )
            .await?;
        let mut orders = Vec::with_capacity(rows.len());
        for row in rows {
            let mut order = decode_order(row)?;
            order.items = items(&data, order.id).await?;
            orders.push(order);
        }
        Ok(Paginated {
            data: orders,
            total,
            page: number,
            limit: page.limit.get(),
        })
    }

    pub(crate) async fn history(&self, id: Uuid) -> Result<Vec<OrderEvent>, DatabaseError> {
        let rows = self
            .data()
            .find_many(
                &column("order_events"),
                &[equals("orderId", Parameter::Uuid(id))],
                &[order("createdAt", false), order("id", false)],
                all(),
            )
            .await?;
        rows.into_iter()
            .map(|row| decode(row, &["metadata"]))
            .collect()
    }

    pub(crate) async fn transition(
        &self,
        snapshot: Order,
        target: OrderStatus,
        metadata: Option<Map<String, Value>>,
    ) -> Result<Option<Order>, DatabaseError> {
        with_transaction(self.database.as_ref(), |transaction| {
            Box::pin(async move {
                let data = DataStore::in_transaction(transaction);
                let now = Utc::now();
                let id = snapshot.id;
                // Compare with the state that was authorized so a competing write
                // cannot invalidate the merchant decision or append a duplicate event.
                let rows = data
                    .update_where(
                        &column("orders"),
                        &[
                            equals("id", Parameter::Uuid(id)),
                            equals("status", Parameter::Text(snapshot.status.as_str())),
                        ],
                        &[
                            field(("status", Parameter::Text(target.as_str()))),
                            field(("updatedAt", Parameter::Timestamp(now))),
                        ],
                    )
                    .await?;
                let Some(row) = rows.into_iter().next() else {
                    return Ok(None);
                };
                let mut order = decode_order(row)?;
                event(&data, id, target, metadata.map(Value::Object), now).await?;
                order.items = items(&data, id).await?;
                Ok(Some(order))
            })
        })
        .await
    }

    fn data(&self) -> DataStore<'static> {
        DataStore::new(self.database.clone())
    }
}

async fn restore_postgres_defaults(transaction: &mut dyn Transaction) -> Result<(), DatabaseError> {
    let missing = transaction.query(
        "SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = current_schema() \
         AND table_name IN ('orders', 'order_items', 'order_events') AND column_default IS NULL",
        &[],
    ).await?;
    // The published PostgreSQL resource delegates identifiers and timestamps to these defaults.
    for (table, column, expression) in [
        ("orders", "id", "gen_random_uuid()"),
        ("orders", "createdAt", "CURRENT_TIMESTAMP"),
        ("orders", "updatedAt", "CURRENT_TIMESTAMP"),
        ("order_items", "id", "gen_random_uuid()"),
        ("order_events", "id", "gen_random_uuid()"),
        ("order_events", "createdAt", "CURRENT_TIMESTAMP"),
    ] {
        let unset = missing.rows.iter().any(|row| {
            matches!(row.get("table_name"), Some(Cell::Text(name)) if name == table)
                && matches!(row.get("column_name"), Some(Cell::Text(name)) if name == column)
        });
        if unset {
            transaction
                .query(
                    &format!(
                        r#"ALTER TABLE "{table}" ALTER COLUMN "{column}" SET DEFAULT {expression}"#
                    ),
                    &[],
                )
                .await?;
        }
    }
    Ok(())
}

async fn items(data: &DataStore<'_>, id: Uuid) -> Result<Vec<OrderItem>, DatabaseError> {
    let rows = data
        .find_many(
            &column("order_items"),
            &[equals("orderId", Parameter::Uuid(id))],
            &[order("position", false), order("id", false)],
            all(),
        )
        .await?;
    rows.into_iter().map(decode_item).collect()
}

async fn event(
    data: &DataStore<'_>,
    id: Uuid,
    status: OrderStatus,
    metadata: Option<Value>,
    now: DateTime<Utc>,
) -> Result<(), DatabaseError> {
    data.create(
        &column("order_events"),
        &[
            ("id", Parameter::Uuid(Uuid::new_v4())),
            ("orderId", Parameter::Uuid(id)),
            ("status", Parameter::Text(status.as_str())),
            ("metadata", optional_json(metadata.as_ref())),
            ("createdAt", Parameter::Timestamp(now)),
        ]
        .map(field),
        &[],
    )
    .await?;
    Ok(())
}

fn field<'a>((name, value): (&str, Parameter<'a>)) -> (Identifier, Parameter<'a>) {
    (column(name), value)
}

fn column(name: &str) -> Identifier {
    Identifier::new(name).expect("fixed order table or column name")
}

fn equals<'a>(name: &str, value: Parameter<'a>) -> Filter<'a> {
    Filter {
        column: column(name),
        comparison: Comparison::Equal(value),
    }
}

fn order(name: &str, descending: bool) -> Sort {
    Sort {
        column: column(name),
        descending,
    }
}

fn all() -> Page {
    Page {
        limit: NonZeroU32::MAX,
        offset: 0,
    }
}

fn optional_json(value: Option<&Value>) -> Parameter<'_> {
    value.map_or(Parameter::Null(ParameterType::Json), Parameter::Json)
}

fn optional_text(value: Option<&str>) -> Parameter<'_> {
    value.map_or(Parameter::Null(ParameterType::Text), Parameter::Text)
}

fn numeric(cell: Option<&Cell>) -> Option<f64> {
    match cell? {
        Cell::Integer(value) => Some(*value as f64),
        Cell::Float(value) => Some(*value),
        Cell::Text(value) => value.parse().ok(),
        _ => None,
    }
}

fn decode_order(mut row: Row) -> Result<Order, DatabaseError> {
    omit_empty(&mut row, &["paymentId", "notes"]);
    decode(row, &["shippingAddress", "billingAddress"])
}

fn decode_item(mut row: Row) -> Result<OrderItem, DatabaseError> {
    omit_empty(&mut row, &["variantId", "image"]);
    decode(row, &[])
}

fn omit_empty(row: &mut Row, fields: &[&str]) {
    for field in fields {
        if row
            .get(*field)
            .is_some_and(|value| matches!(value, Cell::Text(text) if text.is_empty()))
        {
            row.remove(*field);
        }
    }
}

fn decode<T: DeserializeOwned>(row: Row, json: &[&str]) -> Result<T, DatabaseError> {
    let object = row
        .into_iter()
        .map(|(name, cell)| {
            let value = match cell {
                Cell::Null => Value::Null,
                Cell::Integer(value) => Value::from(value),
                Cell::Float(value) => Value::from(value),
                Cell::Text(text) if json.contains(&name.as_str()) => {
                    serde_json::from_str(&text).unwrap_or(Value::Null)
                }
                Cell::Text(text)
                    if matches!(
                        name.as_str(),
                        "subtotal" | "tax" | "shipping" | "discount" | "total" | "price"
                    ) =>
                {
                    Value::from(text.parse::<f64>().map_err(|_| decode_error())?)
                }
                Cell::Text(text) if matches!(name.as_str(), "createdAt" | "updatedAt") => {
                    DateTime::parse_from_rfc3339(&text).map_or(Value::String(text), |date| {
                        Value::String(
                            date.with_timezone(&Utc)
                                .to_rfc3339_opts(SecondsFormat::Millis, true),
                        )
                    })
                }
                Cell::Text(text) => Value::String(text),
                Cell::Json(value) => value,
                _ => return Err(decode_error()),
            };
            Ok((name, value))
        })
        .collect::<Result<Map<_, _>, _>>()?;
    serde_json::from_value(Value::Object(object)).map_err(|_| decode_error())
}

fn decode_error() -> DatabaseError {
    DatabaseError::new(ErrorKind::Decode, None, None)
}
