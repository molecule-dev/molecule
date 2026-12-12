use std::sync::Arc;

use chrono::{DateTime, SecondsFormat, Utc};
use molecule_api::{
    data_store::{Comparison, DataStore, Filter, Identifier, Order},
    database::{
        Cell, Database, DatabaseError, ErrorKind, Parameter, ParameterType, Row, Transaction,
        with_transaction,
    },
};
use serde_json::{Map, Value};
use uuid::Uuid;

use crate::{AddItem, Cart, Coupon, DiscountType, DisplayPrice, Item, Quantity, Summary};

const CARTS: &str = "carts";
const ITEMS: &str = "cart_items";
const SCHEMA: [&str; 6] = [
    r#"CREATE TABLE IF NOT EXISTS carts (
        id UUID PRIMARY KEY NOT NULL, "userId" TEXT NOT NULL CHECK (length("userId") > 0),
        coupon JSONB, "createdAt" TIMESTAMPTZ NOT NULL, "updatedAt" TIMESTAMPTZ NOT NULL
    )"#,
    r#"CREATE INDEX IF NOT EXISTS "carts_userId_idx" ON carts ("userId")"#,
    r#"CREATE TABLE IF NOT EXISTS cart_items (
        id UUID PRIMARY KEY NOT NULL, "cartId" UUID NOT NULL REFERENCES carts(id) ON DELETE CASCADE,
        "productId" TEXT NOT NULL, "variantId" TEXT, name TEXT NOT NULL,
        price NUMERIC(10, 2) NOT NULL CHECK (price >= 0), quantity INTEGER NOT NULL CHECK(quantity >= 1),
        image TEXT, metadata JSONB, "createdAt" TIMESTAMPTZ NOT NULL
    )"#,
    r#"CREATE INDEX IF NOT EXISTS "cart_items_cartId_idx" ON cart_items ("cartId", "createdAt")"#,
    r#"CREATE TABLE IF NOT EXISTS coupons (
        id UUID PRIMARY KEY NOT NULL, code TEXT NOT NULL UNIQUE,
        type TEXT NOT NULL CHECK (type IN ('percentage', 'fixed')),
        value NUMERIC(10, 2) NOT NULL CHECK (value >= 0), active BOOLEAN NOT NULL DEFAULT true
    )"#,
    // Existing carts can contain duplicate rows from the previous runtime. A
    // separate lock row serializes Rust writes without rewriting legacy data.
    r#"CREATE TABLE IF NOT EXISTS cart_owner_locks (owner TEXT PRIMARY KEY NOT NULL)"#,
];

#[derive(Debug)]
pub enum CartError {
    Missing,
    ItemMissing,
    CouponMissing,
    InvalidQuantity,
    Database(DatabaseError),
}

impl From<DatabaseError> for CartError {
    fn from(error: DatabaseError) -> Self {
        Self::Database(error)
    }
}

impl std::fmt::Display for CartError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Missing => formatter.write_str("Cart not found"),
            Self::ItemMissing => formatter.write_str("Cart item not found"),
            Self::CouponMissing => formatter.write_str("Coupon not found or inactive"),
            Self::InvalidQuantity => formatter.write_str("Quantity exceeds the supported range"),
            Self::Database(error) => std::fmt::Display::fmt(error, formatter),
        }
    }
}

impl std::error::Error for CartError {}

#[derive(Clone)]
pub struct CartStore {
    database: Arc<dyn Database>,
}

pub enum Mutation {
    Add(AddItem),
    Update { item: Uuid, quantity: Quantity },
    Remove { item: Uuid },
    ApplyCoupon { code: String },
    RemoveCoupon,
    Clear,
}

impl CartStore {
    pub async fn open(database: Arc<dyn Database>) -> Result<Self, DatabaseError> {
        with_transaction(database.as_ref(), |transaction| {
            Box::pin(async move {
                for statement in SCHEMA {
                    transaction.query(statement, &[]).await?;
                }
                Ok::<_, DatabaseError>(())
            })
        })
        .await?;
        Ok(Self { database })
    }

    pub async fn get(&self, owner: &str) -> Result<Cart, CartError> {
        let owner = valid_owner(owner)?.to_owned();
        with_transaction(self.database.as_ref(), |transaction| {
            Box::pin(async move {
                lock(transaction, &owner).await?;
                let data = DataStore::in_transaction(transaction);
                let selected = get_or_create(&data, &owner).await?;
                cart(&data, selected).await.map_err(Into::into)
            })
        })
        .await
    }

    pub async fn summary(&self, owner: &str) -> Result<Summary, CartError> {
        let owner = valid_owner(owner)?.to_owned();
        with_transaction(self.database.as_ref(), |transaction| {
            Box::pin(async move {
                let data = DataStore::in_transaction(transaction);
                match find_cart(&data, &owner).await? {
                    Some(selected) => Ok(cart(&data, selected).await?.summary()),
                    None => Ok(Summary::default()),
                }
            })
        })
        .await
    }

    pub async fn mutate(&self, owner: &str, mutation: Mutation) -> Result<Option<Cart>, CartError> {
        let owner = valid_owner(owner)?.to_owned();
        with_transaction(self.database.as_ref(), |transaction| {
            Box::pin(async move {
                lock(transaction, &owner).await?;
                if let Mutation::Add(input) = mutation {
                    let selected = {
                        let data = DataStore::in_transaction(transaction);
                        get_or_create(&data, &owner).await?
                    };
                    add_item(transaction, selected.id, input).await?;
                    let data = DataStore::in_transaction(transaction);
                    return refresh(&data, selected, None)
                        .await
                        .map(Some)
                        .map_err(Into::into);
                }
                let data = DataStore::in_transaction(transaction);
                let selected = match mutation {
                    Mutation::ApplyCoupon { code } => {
                        let coupon = lookup_coupon(&data, &code).await?;
                        let selected = get_or_create(&data, &owner).await?;
                        return refresh(&data, selected, Some(Some(coupon)))
                            .await
                            .map(Some)
                            .map_err(Into::into);
                    }
                    Mutation::Clear => {
                        if let Some(selected) = find_cart(&data, &owner).await? {
                            data.delete_where(
                                &name(ITEMS),
                                &[equal("cartId", Parameter::Uuid(selected.id))],
                            )
                            .await?;
                            update_cart(&data, selected, Some(None)).await?;
                        }
                        return Ok(None);
                    }
                    _ => find_cart(&data, &owner).await?.ok_or(CartError::Missing)?,
                };
                let coupon = match mutation {
                    Mutation::Update { item, quantity } => {
                        let removed = data
                            .update_where(
                                &name(ITEMS),
                                &scoped_item(selected.id, item),
                                &[(
                                    name("quantity"),
                                    Parameter::Integer(i64::from(quantity.get())),
                                )],
                            )
                            .await?;
                        if removed.is_empty() {
                            return Err(CartError::ItemMissing);
                        }
                        None
                    }
                    Mutation::Remove { item } => {
                        if data
                            .delete_where(&name(ITEMS), &scoped_item(selected.id, item))
                            .await?
                            .is_empty()
                        {
                            return Err(CartError::ItemMissing);
                        }
                        None
                    }
                    Mutation::RemoveCoupon => Some(None),
                    Mutation::Add(_) | Mutation::ApplyCoupon { .. } | Mutation::Clear => {
                        unreachable!("handled cart mutations")
                    }
                };
                refresh(&data, selected, coupon)
                    .await
                    .map(Some)
                    .map_err(Into::into)
            })
        })
        .await
    }
}

async fn lock(transaction: &mut dyn Transaction, owner: &str) -> Result<(), DatabaseError> {
    transaction.query("INSERT INTO cart_owner_locks (owner) VALUES ($1) ON CONFLICT (owner) DO UPDATE SET owner = excluded.owner",
        &[Parameter::Text(owner)]).await?;
    Ok(())
}

async fn get_or_create(data: &DataStore<'_>, owner: &str) -> Result<Selected, DatabaseError> {
    if let Some(existing) = find_cart(data, owner).await? {
        return Ok(existing);
    }
    let now = Utc::now();
    let row = data
        .create(
            &name(CARTS),
            &[
                (name("id"), Parameter::Uuid(Uuid::new_v4())),
                (name("userId"), Parameter::Text(owner)),
                (name("createdAt"), Parameter::Timestamp(now)),
                (name("updatedAt"), Parameter::Timestamp(now)),
            ],
            &[],
        )
        .await?
        .ok_or_else(decode)?;
    parse_cart(row)
}

async fn find_cart(data: &DataStore<'_>, owner: &str) -> Result<Option<Selected>, DatabaseError> {
    data.find_many(
        &name(CARTS),
        &[equal("userId", Parameter::Text(owner))],
        &[order("createdAt"), order("id")],
        molecule_api::data_store::Page {
            limit: std::num::NonZeroU32::MIN,
            offset: 0,
        },
    )
    .await?
    .into_iter()
    .next()
    .map(parse_cart)
    .transpose()
}

async fn refresh(
    data: &DataStore<'_>,
    selected: Selected,
    coupon: Option<Option<Coupon>>,
) -> Result<Cart, DatabaseError> {
    let updated = update_cart(data, selected, coupon).await?;
    cart(data, updated).await
}

async fn update_cart(
    data: &DataStore<'_>,
    selected: Selected,
    coupon: Option<Option<Coupon>>,
) -> Result<Selected, DatabaseError> {
    let now = Utc::now().max(selected.updated_at + chrono::TimeDelta::milliseconds(1));
    let mut fields = vec![(name("updatedAt"), Parameter::Timestamp(now))];
    let serialized = match coupon.as_ref() {
        Some(Some(coupon)) => Some(serde_json::to_value(coupon).map_err(|_| decode())?),
        _ => None,
    };
    if let Some(coupon) = &serialized {
        fields.push((name("coupon"), Parameter::Json(coupon)));
    } else if coupon.is_some() {
        fields.push((name("coupon"), Parameter::Null(ParameterType::Json)));
    }
    let updated = data
        .update_by_id(&name(CARTS), Parameter::Uuid(selected.id), &fields)
        .await?
        .ok_or_else(decode)?;
    parse_cart(updated)
}

async fn cart(data: &DataStore<'_>, selected: Selected) -> Result<Cart, DatabaseError> {
    let row = data
        .find_all(
            &name(ITEMS),
            &[equal("cartId", Parameter::Uuid(selected.id))],
            &[order("createdAt"), order("id")],
        )
        .await?;
    let items = row
        .into_iter()
        .map(parse_item)
        .collect::<Result<Vec<_>, _>>()?;
    Ok(Cart::assemble(
        selected.id,
        selected.owner,
        items,
        selected.coupon,
        selected
            .updated_at
            .to_rfc3339_opts(SecondsFormat::Millis, true),
    ))
}

async fn lookup_coupon(data: &DataStore<'_>, code: &str) -> Result<Coupon, CartError> {
    let mut row = data
        .find_one(
            &name("coupons"),
            &[
                equal("code", Parameter::Text(code)),
                equal("active", Parameter::Boolean(true)),
            ],
        )
        .await?
        .ok_or(CartError::CouponMissing)?;
    let discount_type = match text(&mut row, "type")?.as_str() {
        "percentage" => DiscountType::Percentage,
        "fixed" => DiscountType::Fixed,
        _ => return Err(CartError::CouponMissing),
    };
    let coupon = Coupon {
        code: text(&mut row, "code")?,
        discount_type,
        value: number(&mut row, "value")?,
    };
    if coupon.valid() {
        Ok(coupon)
    } else {
        Err(CartError::CouponMissing)
    }
}

async fn add_item(
    transaction: &mut dyn Transaction,
    cart: Uuid,
    input: AddItem,
) -> Result<(), CartError> {
    if input.product_id.is_empty() || input.name.is_empty() {
        return Err(DatabaseError::new(ErrorKind::InvalidParameters, None, None).into());
    }
    let data = DataStore::in_transaction(transaction);
    let variant = input
        .variant_id
        .as_deref()
        .filter(|value| !value.is_empty());
    let filters = [
        equal("cartId", Parameter::Uuid(cart)),
        equal("productId", Parameter::Text(&input.product_id)),
        Filter {
            column: name("variantId"),
            comparison: variant.map_or(Comparison::IsNull, |value| {
                Comparison::Equal(Parameter::Text(value))
            }),
        },
    ];
    if let Some(mut row) = data.find_one(&name(ITEMS), &filters).await? {
        let id = uuid(&mut row, "id")?;
        let combined = quantity(&mut row)?
            .checked_add(input.quantity)
            .ok_or(CartError::InvalidQuantity)?;
        data.update_by_id(
            &name(ITEMS),
            Parameter::Uuid(id),
            &[(
                name("quantity"),
                Parameter::Integer(i64::from(combined.get())),
            )],
        )
        .await?;
        return Ok(());
    }
    let price = input.price.as_decimal();
    let metadata = input.metadata.map(Value::Object);
    transaction.query(
        r#"INSERT INTO cart_items (id,"cartId","productId","variantId",name,price,quantity,image,metadata,"createdAt")
        VALUES ($1,$2,$3,$4,$5,CAST($6 AS NUMERIC(10, 2)),$7,$8,$9,$10)"#,
        &[
            Parameter::Uuid(Uuid::new_v4()),Parameter::Uuid(cart),Parameter::Text(&input.product_id),
            maybe_text(variant),Parameter::Text(&input.name),Parameter::Text(&price),
            Parameter::Integer(i64::from(input.quantity.get())),maybe_text(input.image.as_deref()),
            metadata.as_ref().map_or(Parameter::Null(ParameterType::Json),Parameter::Json),
            Parameter::Timestamp(Utc::now()),
        ],
    ).await?;
    Ok(())
}

struct Selected {
    id: Uuid,
    owner: String,
    coupon: Option<Coupon>,
    updated_at: DateTime<Utc>,
}

fn parse_cart(mut row: Row) -> Result<Selected, DatabaseError> {
    let coupon = json(&mut row, "coupon")
        .and_then(|value| serde_json::from_value::<Coupon>(value).ok())
        .filter(Coupon::valid);
    let updated_at = DateTime::parse_from_rfc3339(&text(&mut row, "updatedAt")?)
        .map_err(|_| decode())?
        .with_timezone(&Utc);
    Ok(Selected {
        id: uuid(&mut row, "id")?,
        owner: text(&mut row, "userId")?,
        coupon,
        updated_at,
    })
}

fn parse_item(mut row: Row) -> Result<Item, DatabaseError> {
    let price = DisplayPrice::from_amount(number(&mut row, "price")?).ok_or_else(decode)?;
    let metadata = json(&mut row, "metadata")
        .and_then(|value| serde_json::from_value::<Map<String, Value>>(value).ok());
    Ok(Item {
        id: uuid(&mut row, "id")?,
        product_id: text(&mut row, "productId")?,
        variant_id: optional_text(&mut row, "variantId"),
        name: text(&mut row, "name")?,
        price,
        quantity: quantity(&mut row)?,
        image: optional_text(&mut row, "image"),
        metadata,
    })
}

fn name(value: &'static str) -> Identifier {
    Identifier::new(value).expect("known cart identifier")
}

fn order(column: &'static str) -> Order {
    Order {
        column: name(column),
        descending: false,
    }
}

fn equal<'a>(column: &'static str, parameter: Parameter<'a>) -> Filter<'a> {
    Filter {
        column: name(column),
        comparison: Comparison::Equal(parameter),
    }
}

fn scoped_item(cart: Uuid, item: Uuid) -> [Filter<'static>; 2] {
    [
        equal("id", Parameter::Uuid(item)),
        equal("cartId", Parameter::Uuid(cart)),
    ]
}

fn valid_owner(owner: &str) -> Result<&str, DatabaseError> {
    if owner.is_empty() {
        Err(DatabaseError::new(ErrorKind::InvalidParameters, None, None))
    } else {
        Ok(owner)
    }
}

fn maybe_text(value: Option<&str>) -> Parameter<'_> {
    value.map_or(Parameter::Null(ParameterType::Text), Parameter::Text)
}

fn quantity(row: &mut Row) -> Result<Quantity, DatabaseError> {
    match row.remove("quantity") {
        Some(Cell::Integer(value)) => u32::try_from(value)
            .ok()
            .and_then(Quantity::new)
            .ok_or_else(decode),
        _ => Err(decode()),
    }
}

fn json(row: &mut Row, key: &str) -> Option<Value> {
    match row.remove(key) {
        Some(Cell::Json(Value::String(value)) | Cell::Text(value)) => {
            serde_json::from_str(&value).ok()
        }
        Some(Cell::Json(value)) => Some(value),
        _ => None,
    }
}

fn number(row: &mut Row, key: &str) -> Result<f64, DatabaseError> {
    match row.remove(key) {
        Some(Cell::Float(value)) => Ok(value),
        Some(Cell::Integer(value)) => Ok(value as f64),
        Some(Cell::Text(value)) => value.parse().map_err(|_| decode()),
        _ => Err(decode()),
    }
}

fn optional_text(row: &mut Row, key: &str) -> Option<String> {
    match row.remove(key) {
        Some(Cell::Text(value)) if !value.is_empty() => Some(value),
        _ => None,
    }
}

fn text(row: &mut Row, key: &str) -> Result<String, DatabaseError> {
    optional_text(row, key).ok_or_else(decode)
}

fn uuid(row: &mut Row, key: &str) -> Result<Uuid, DatabaseError> {
    Uuid::parse_str(&text(row, key)?).map_err(|_| decode())
}

fn decode() -> DatabaseError {
    DatabaseError::new(ErrorKind::Decode, None, None)
}
