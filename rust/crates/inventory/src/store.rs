use std::{num::NonZeroU32, sync::Arc};

use chrono::Utc;
use molecule_api::data_store::{Comparison, DataStore, Filter, Identifier, Order, Page};
use molecule_api::database::{
    Cell, Database, DatabaseError, ErrorKind, Parameter, ParameterType, Row, SqlDialect,
    Transaction,
    migration::{CREATED_AT, ColumnDefault, UPDATED_AT, UUID_ID, ensure_postgres_defaults},
    with_transaction,
};
use serde::{Deserialize, de::DeserializeOwned};
use serde_json::Value;
use uuid::Uuid;

use crate::{
    Adjustment, AdjustmentKind, Alert, InventoryError, Movement, MovementKind, MovementPage,
    Reservation, ReservationAction, ReserveStock, Stock,
};

const STOCK: &str = "inventory_stock";
const RESERVATIONS: &str = "inventory_reservations";
const MOVEMENTS: &str = "inventory_movements";

const SCHEMA: &[&str] = &[
    r#"CREATE TABLE IF NOT EXISTS inventory_stock (
        id UUID PRIMARY KEY NOT NULL, "productId" TEXT NOT NULL, "variantId" TEXT,
        total INTEGER NOT NULL CHECK (total >= 0), reserved INTEGER NOT NULL CHECK (reserved >= 0 AND reserved <= total),
        "lowStockThreshold" INTEGER NOT NULL CHECK ("lowStockThreshold" >= 0),
        "createdAt" TIMESTAMPTZ NOT NULL, "updatedAt" TIMESTAMPTZ NOT NULL, UNIQUE ("productId", "variantId")
    )"#,
    r#"CREATE UNIQUE INDEX IF NOT EXISTS idx_inventory_stock_product_without_variant ON inventory_stock ((CAST(CASE WHEN "variantId" IS NULL THEN "productId" END AS TEXT)))"#,
    r#"CREATE TABLE IF NOT EXISTS inventory_reservations (
        id UUID PRIMARY KEY NOT NULL, "productId" TEXT NOT NULL, "variantId" TEXT,
        quantity INTEGER NOT NULL CHECK (quantity >= 1), "orderId" TEXT NOT NULL,
        "userId" TEXT CHECK (length("userId") > 0), "createdAt" TIMESTAMPTZ NOT NULL
    )"#,
    r#"CREATE TABLE IF NOT EXISTS inventory_movements (
        id UUID PRIMARY KEY NOT NULL, "productId" TEXT NOT NULL, "variantId" TEXT,
        type TEXT NOT NULL CHECK (type IN ('adjustment', 'reservation', 'release', 'confirmation')),
        quantity INTEGER NOT NULL, reason TEXT, "referenceId" TEXT, "createdAt" TIMESTAMPTZ NOT NULL
    )"#,
    r#"CREATE INDEX IF NOT EXISTS idx_inventory_movements_product_created ON inventory_movements ("productId", "createdAt" DESC)"#,
    "CREATE TABLE IF NOT EXISTS inventory_stock_locks (product_id TEXT NOT NULL, variant_key TEXT NOT NULL, PRIMARY KEY (product_id, variant_key))",
];

pub struct Inventory {
    database: Arc<dyn Database>,
    data: DataStore<'static>,
}

impl Inventory {
    pub async fn open(database: Arc<dyn Database>) -> Result<Self, DatabaseError> {
        let mut transaction = database.begin_schema(STOCK).await?;
        for statement in SCHEMA {
            transaction.query(statement, &[]).await?;
        }
        if transaction.sql_dialect() == SqlDialect::Postgres {
            transaction.query(
                r#"ALTER TABLE inventory_reservations ADD COLUMN IF NOT EXISTS "userId" TEXT CHECK (length("userId") > 0)"#,
                &[],
            ).await?;
        } else if transaction.sql_dialect() == SqlDialect::Sqlite
            && transaction.query(
                "SELECT name FROM pragma_table_info('inventory_reservations') WHERE name = 'userId'",
                &[],
            ).await?.rows.is_empty()
        {
            transaction.query(
                r#"ALTER TABLE inventory_reservations ADD COLUMN "userId" TEXT CHECK (length("userId") > 0)"#,
                &[],
            ).await?;
        }
        ensure_postgres_defaults(
            transaction.as_mut(),
            &[
                (
                    STOCK,
                    &[
                        UUID_ID,
                        CREATED_AT,
                        UPDATED_AT,
                        ("total", ColumnDefault::Integer(0)),
                        ("reserved", ColumnDefault::Integer(0)),
                        ("lowStockThreshold", ColumnDefault::Integer(10)),
                    ],
                ),
                (RESERVATIONS, &[UUID_ID, CREATED_AT]),
                (MOVEMENTS, &[UUID_ID, CREATED_AT]),
            ],
        )
        .await?;
        transaction.commit().await?;
        Ok(Self {
            database: database.clone(),
            data: DataStore::new(database),
        })
    }

    pub async fn stock(
        &self,
        product: &str,
        variant: Option<&str>,
    ) -> Result<Option<Stock>, DatabaseError> {
        Ok(stock_row(&self.data, product, variant)
            .await?
            .map(Stock::from))
    }

    pub async fn adjust(
        &self,
        product: &str,
        adjustment: Adjustment,
    ) -> Result<Stock, InventoryError> {
        if adjustment.quantity < 0 {
            return Err(InventoryError::NegativeQuantity);
        }
        if adjustment.quantity > i64::from(i32::MAX) {
            return Err(InventoryError::InvalidQuantity);
        }
        let product = product.to_owned();
        with_transaction(self.database.as_ref(), |transaction| {
            Box::pin(async move {
                let variant = adjustment.variant_id.as_deref();
                lock_stock(transaction, &product, variant).await?;
                let data = DataStore::in_transaction(transaction);
                let previous = stock_row(&data, &product, variant).await?;
                let total = match (previous.as_ref(), adjustment.kind) {
                    (Some(row), AdjustmentKind::Add) => row.total + adjustment.quantity,
                    (Some(row), AdjustmentKind::Remove) => row.total - adjustment.quantity,
                    (None, AdjustmentKind::Remove) => 0,
                    _ => adjustment.quantity,
                };
                if total > i64::from(i32::MAX) {
                    return Err(InventoryError::StockLimitExceeded);
                }
                if previous.as_ref().is_some_and(|row| total < row.reserved) {
                    return Err(match adjustment.kind {
                        AdjustmentKind::Set => InventoryError::InsufficientStockSet,
                        _ => InventoryError::InsufficientStock,
                    });
                }
                let now = Parameter::Timestamp(Utc::now());
                let mut fields = vec![
                    (name("total"), Parameter::Integer(total)),
                    (name("updatedAt"), now),
                ];
                let updated = if let Some(previous) = previous {
                    data.update_by_id(&name(STOCK), Parameter::Uuid(previous.id), &fields)
                        .await?
                } else {
                    fields.extend([
                        (name("id"), Parameter::Uuid(Uuid::new_v4())),
                        (name("productId"), Parameter::Text(&product)),
                        (name("variantId"), nullable(variant)),
                        (name("reserved"), Parameter::Integer(0)),
                        (name("lowStockThreshold"), Parameter::Integer(10)),
                        (name("createdAt"), now),
                    ]);
                    data.create(&name(STOCK), &fields, &[]).await?
                };
                let quantity = if adjustment.kind == AdjustmentKind::Remove {
                    -adjustment.quantity
                } else {
                    adjustment.quantity
                };
                movement(
                    &data,
                    &product,
                    variant,
                    MovementKind::Adjustment,
                    quantity,
                    adjustment.reason.as_deref(),
                    None,
                )
                .await?;
                Ok(Stock::from(decode::<StockRow>(
                    updated.ok_or_else(corrupt)?,
                )?))
            })
        })
        .await
    }

    pub async fn reserve(
        &self,
        product: &str,
        variant: Option<&str>,
        user: Uuid,
        input: ReserveStock,
    ) -> Result<Reservation, InventoryError> {
        let quantity = input
            .quantity
            .filter(|quantity| (1..=i64::from(i32::MAX)).contains(quantity))
            .ok_or(InventoryError::InvalidQuantity)?;
        let order = input
            .order_id
            .filter(|order| !order.is_empty())
            .ok_or(InventoryError::OrderRequired)?;
        let (product, variant) = (product.to_owned(), variant.map(str::to_owned));
        with_transaction(self.database.as_ref(), |transaction| {
            Box::pin(async move {
                lock_stock(transaction, &product, variant.as_deref()).await?;
                let data = DataStore::in_transaction(transaction);
                let stock = stock_row(&data, &product, variant.as_deref())
                    .await?
                    .ok_or(InventoryError::StockNotFound)?;
                if quantity > stock.total - stock.reserved {
                    return Err(InventoryError::InsufficientAvailable);
                }
                let user = user.to_string();
                let fields = [
                    (name("id"), Parameter::Uuid(Uuid::new_v4())),
                    (name("productId"), Parameter::Text(&product)),
                    (name("variantId"), nullable(variant.as_deref())),
                    (name("quantity"), Parameter::Integer(quantity)),
                    (name("orderId"), Parameter::Text(&order)),
                    (name("userId"), Parameter::Text(&user)),
                    (name("createdAt"), Parameter::Timestamp(Utc::now())),
                ];
                let reservation = data
                    .create(&name(RESERVATIONS), &fields, &[])
                    .await?
                    .ok_or_else(corrupt)?;
                update_stock(&data, &stock, stock.total, stock.reserved + quantity).await?;
                movement(
                    &data,
                    &product,
                    variant.as_deref(),
                    MovementKind::Reservation,
                    -quantity,
                    None,
                    Some(&order),
                )
                .await?;
                let mut reservation: Reservation = decode(reservation)?;
                reservation.variant_id = nonempty(reservation.variant_id);
                Ok(reservation)
            })
        })
        .await
    }

    pub async fn resolve(
        &self,
        id: Uuid,
        user: Uuid,
        admin: bool,
        action: ReservationAction,
    ) -> Result<(), InventoryError> {
        let actor = user.to_string();
        with_transaction(self.database.as_ref(), |transaction| {
            let actor = actor.clone();
            Box::pin(async move {
                let sql = match transaction.sql_dialect() {
                    SqlDialect::Postgres => {
                        "SELECT * FROM inventory_reservations WHERE id = $1 FOR UPDATE"
                    }
                    _ => {
                        "UPDATE inventory_reservations SET quantity = quantity WHERE id = $1 RETURNING *"
                    }
                };
                let row = transaction
                    .query(sql, &[Parameter::Uuid(id)])
                    .await?
                    .rows
                    .into_iter()
                    .next();
                let reservation: ReservationRow =
                    decode(row.ok_or(InventoryError::ReservationNotFound)?)?;
                let owner = nonempty(reservation.user_id);
                if !admin && owner.as_deref() != Some(actor.as_str()) {
                    return Err(InventoryError::Forbidden);
                }
                lock_stock(
                    transaction,
                    &reservation.product_id,
                    reservation.variant_id.as_deref(),
                )
                .await?;
                let data = DataStore::in_transaction(transaction);
                let (kind, quantity, removed) = match action {
                    ReservationAction::Release => (MovementKind::Release, reservation.quantity, 0),
                    ReservationAction::Confirm => (
                        MovementKind::Confirmation,
                        -reservation.quantity,
                        reservation.quantity,
                    ),
                };
                if let Some(stock) = stock_row(
                    &data,
                    &reservation.product_id,
                    reservation.variant_id.as_deref(),
                )
                .await?
                {
                    let reserved = (stock.reserved - reservation.quantity).max(0);
                    update_stock(&data, &stock, (stock.total - removed).max(reserved), reserved)
                        .await?;
                }
                let reference = id.to_string();
                movement(
                    &data,
                    &reservation.product_id,
                    reservation.variant_id.as_deref(),
                    kind,
                    quantity,
                    None,
                    Some(&reference),
                )
                .await?;
                data.delete_by_id(&name(RESERVATIONS), Parameter::Uuid(id))
                    .await?
                    .ok_or_else(corrupt)?;
                Ok(())
            })
        })
        .await
    }

    pub async fn alerts(&self, threshold: Option<f64>) -> Result<Vec<Alert>, DatabaseError> {
        let rows = self.data.find_all(&name(STOCK), &[], &[]).await?;
        let mut alerts = Vec::new();
        for row in rows {
            let row: StockRow = decode(row)?;
            let available = row.total - row.reserved;
            if available as f64 <= threshold.unwrap_or(row.low_stock_threshold as f64) {
                alerts.push(Alert {
                    product_id: row.product_id,
                    variant_id: nonempty(row.variant_id),
                    available,
                    threshold: row.low_stock_threshold,
                });
            }
        }
        Ok(alerts)
    }

    pub async fn movements(
        &self,
        product: &str,
        page: NonZeroU32,
        limit: NonZeroU32,
    ) -> Result<MovementPage, DatabaseError> {
        let window = Page {
            limit,
            offset: (page.get() - 1).saturating_mul(limit.get()),
        };
        let filter = [equal("productId", Parameter::Text(product))];
        let order = [
            Order {
                column: name("createdAt"),
                descending: true,
            },
            Order {
                column: name("id"),
                descending: true,
            },
        ];
        let (rows, total) = self
            .data
            .find_many_with_count(&name(MOVEMENTS), &filter, &order, window)
            .await?;
        let movements = rows
            .into_iter()
            .map(|row| {
                let mut movement: Movement = decode(row)?;
                movement.variant_id = nonempty(movement.variant_id);
                movement.reason = nonempty(movement.reason);
                movement.reference_id = nonempty(movement.reference_id);
                Ok(movement)
            })
            .collect::<Result<_, _>>()?;
        Ok(MovementPage {
            data: movements,
            total,
            page,
            limit,
        })
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReservationRow {
    product_id: String,
    variant_id: Option<String>,
    quantity: i64,
    user_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct StockRow {
    id: Uuid,
    product_id: String,
    variant_id: Option<String>,
    total: i64,
    reserved: i64,
    low_stock_threshold: i64,
}

impl From<StockRow> for Stock {
    fn from(row: StockRow) -> Self {
        let available = row.total - row.reserved;
        Self {
            product_id: row.product_id,
            variant_id: nonempty(row.variant_id),
            available,
            reserved: row.reserved,
            total: row.total,
            low_stock_threshold: row.low_stock_threshold,
            is_low_stock: available <= row.low_stock_threshold,
        }
    }
}

async fn lock_stock(
    transaction: &mut dyn Transaction,
    product: &str,
    variant: Option<&str>,
) -> Result<(), DatabaseError> {
    if transaction.sql_dialect() == SqlDialect::Postgres {
        let encoded = serde_json::to_string(&(product, variant)).map_err(|_| corrupt())?;
        let lock_key = format!("inventory:stock:{encoded}");
        transaction
            .query(
                "SELECT 1 FROM pg_advisory_xact_lock(hashtextextended($1, 0))",
                &[Parameter::Text(&lock_key)],
            )
            .await?;
        return Ok(());
    }
    let key = variant.map_or_else(|| "0".to_owned(), |variant| format!("1{variant}"));
    transaction
        .query(
            "INSERT INTO inventory_stock_locks (product_id, variant_key) VALUES ($1, $2)
         ON CONFLICT (product_id, variant_key) DO UPDATE SET variant_key = EXCLUDED.variant_key",
            &[Parameter::Text(product), Parameter::Text(&key)],
        )
        .await?;
    Ok(())
}

async fn stock_row(
    data: &DataStore<'_>,
    product: &str,
    variant: Option<&str>,
) -> Result<Option<StockRow>, DatabaseError> {
    let filters = [
        equal("productId", Parameter::Text(product)),
        equal("variantId", nullable(variant)),
    ];
    data.find_one(&name(STOCK), &filters)
        .await?
        .map(decode)
        .transpose()
}

async fn update_stock(
    data: &DataStore<'_>,
    stock: &StockRow,
    total: i64,
    reserved: i64,
) -> Result<(), DatabaseError> {
    let fields = [
        (name("total"), Parameter::Integer(total)),
        (name("reserved"), Parameter::Integer(reserved)),
        (name("updatedAt"), Parameter::Timestamp(Utc::now())),
    ];
    data.update_by_id(&name(STOCK), Parameter::Uuid(stock.id), &fields)
        .await?
        .ok_or_else(corrupt)?;
    Ok(())
}

async fn movement(
    data: &DataStore<'_>,
    product: &str,
    variant: Option<&str>,
    kind: MovementKind,
    quantity: i64,
    reason: Option<&str>,
    reference: Option<&str>,
) -> Result<(), DatabaseError> {
    let fields = [
        (name("id"), Parameter::Uuid(Uuid::new_v4())),
        (name("productId"), Parameter::Text(product)),
        (name("variantId"), nullable(variant)),
        (name("type"), Parameter::Text(kind.as_str())),
        (name("quantity"), Parameter::Integer(quantity)),
        (name("reason"), nullable(reason)),
        (name("referenceId"), nullable(reference)),
        (name("createdAt"), Parameter::Timestamp(Utc::now())),
    ];
    data.create(&name(MOVEMENTS), &fields, &[])
        .await?
        .ok_or_else(corrupt)?;
    Ok(())
}

fn nullable(value: Option<&str>) -> Parameter<'_> {
    value.map_or(Parameter::Null(ParameterType::Text), Parameter::Text)
}

fn nonempty(value: Option<String>) -> Option<String> {
    value.filter(|value| !value.is_empty())
}

fn equal<'a>(key: &str, value: Parameter<'a>) -> Filter<'a> {
    Filter {
        column: name(key),
        comparison: Comparison::Equal(value),
    }
}

fn name(key: &str) -> Identifier {
    Identifier::new(key).expect("fixed inventory table or column identifier")
}

fn corrupt() -> DatabaseError {
    DatabaseError::new(ErrorKind::Decode, None, None)
}

fn decode<T: DeserializeOwned>(row: Row) -> Result<T, DatabaseError> {
    let object = row
        .into_iter()
        .map(|(key, cell)| {
            let value = match cell {
                Cell::Text(value) => Value::String(value),
                Cell::Integer(value) => Value::from(value),
                Cell::Null => Value::Null,
                _ => return Err(corrupt()),
            };
            Ok((key, value))
        })
        .collect::<Result<serde_json::Map<_, _>, _>>()?;
    serde_json::from_value(Value::Object(object)).map_err(|_| corrupt())
}
