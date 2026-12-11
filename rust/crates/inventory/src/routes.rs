use std::{num::NonZeroU32, sync::Arc};

use axum::{
    Extension, Json, Router,
    extract::rejection::PathRejection,
    extract::{Path, RawQuery, State},
    http::StatusCode,
    middleware,
    routing::{delete, get, post},
};
use molecule_api::{
    bond::Registry,
    i18n::{TranslateOptions, translate},
    middleware::{
        body::{BodyRejection, JsonBody},
        validation::{coerce_number, query_values},
    },
    resource::Error,
};
use molecule_api_auth::{
    Auth, ResourceUser, VerifiedResourceClaims, authenticate_resource, can_manage_resource,
};
use serde_json::Value;
use uuid::Uuid;

use crate::{
    Adjustment, Alert, BulkItemResult, BulkUpdateResult, Inventory, InventoryError, MovementPage,
    Reservation, ReservationAction, ReserveStock, Stock,
};

/// These claims originate in trusted application middleware after authentication.
#[derive(Clone)]
pub struct TrustedInventoryClaims {
    pub user: Uuid,
    pub is_admin: bool,
    pub role: Option<String>,
    pub roles: Vec<String>,
    pub permissions: Vec<String>,
}

type Claims = (
    Option<Extension<TrustedInventoryClaims>>,
    Option<Extension<VerifiedResourceClaims>>,
);

#[derive(Clone)]
pub struct InventoryRoutes {
    store: Arc<Inventory>,
    auth: Auth,
    registry: Arc<Registry>,
}

impl InventoryRoutes {
    pub fn new(store: Inventory, auth: Auth, registry: Arc<Registry>) -> Self {
        Self {
            store: Arc::new(store),
            auth,
            registry,
        }
    }

    pub fn router(&self) -> Router {
        Router::new()
            .route("/inventory/{productId}", get(stock).put(adjust))
            .route("/inventory/{productId}/reserve", post(reserve))
            .route("/inventory/reservations/{reservationId}", delete(release))
            .route(
                "/inventory/reservations/{reservationId}/confirm",
                post(confirm),
            )
            .route("/inventory/alerts", get(alerts))
            .route("/inventory/{productId}/movements", get(movements))
            .route("/inventory/bulk", post(bulk))
            .route_layer(middleware::from_fn_with_state(
                self.auth.clone(),
                authenticate_resource,
            ))
            .with_state(self.clone())
    }

    async fn admin(&self, user: Uuid, (claims, signed): Claims) -> bool {
        claims.is_some_and(|Extension(claims)| {
            claims.user == user
                && (claims.is_admin
                    || claims.role.as_deref() == Some("admin")
                    || claims.roles.iter().any(|role| role == "admin")
                    || claims.permissions.iter().any(|permission| {
                        matches!(permission.as_str(), "admin" | "inventory:manage")
                    }))
        }) || signed.is_some_and(|Extension(claims)| claims.grants_admin(user, "inventory:manage"))
            || can_manage_resource(&self.registry, user, "inventory").await
    }

    async fn require_admin(&self, user: Uuid, claims: Claims) -> Result<(), Error> {
        if self.admin(user, claims).await {
            Ok(())
        } else {
            Err(self.error(
                StatusCode::FORBIDDEN,
                "inventory.error.forbidden",
                "Admin access required to manage inventory",
            ))
        }
    }

    fn error(&self, status: StatusCode, key: &'static str, fallback: &'static str) -> Error {
        Error::new(
            status,
            key,
            translate(
                &self.registry,
                key,
                None,
                TranslateOptions {
                    default_value: Some(fallback),
                    ..TranslateOptions::default()
                },
            ),
        )
    }

    fn storage_error(&self, key: &'static str, fallback: &'static str) -> Error {
        self.error(StatusCode::INTERNAL_SERVER_ERROR, key, fallback)
    }

    fn operation_error(
        &self,
        error: InventoryError,
        key: &'static str,
        fallback: &'static str,
    ) -> Error {
        let (status, key) = match error {
            InventoryError::Database(_) => return self.storage_error(key, fallback),
            InventoryError::NegativeQuantity => {
                (StatusCode::BAD_REQUEST, "inventory.error.negativeQuantity")
            }
            InventoryError::InvalidQuantity => {
                (StatusCode::BAD_REQUEST, "inventory.error.invalidQuantity")
            }
            InventoryError::StockLimitExceeded => {
                (StatusCode::BAD_REQUEST, "inventory.error.invalidAdjustment")
            }
            InventoryError::OrderRequired => {
                (StatusCode::BAD_REQUEST, "inventory.error.orderIdRequired")
            }
            InventoryError::StockNotFound => {
                (StatusCode::NOT_FOUND, "inventory.error.stockNotFound")
            }
            InventoryError::ReservationNotFound => {
                (StatusCode::NOT_FOUND, "inventory.error.reservationNotFound")
            }
            InventoryError::Forbidden => (
                StatusCode::FORBIDDEN,
                "inventory.error.reservationForbidden",
            ),
            InventoryError::InsufficientAvailable => (
                StatusCode::CONFLICT,
                "inventory.error.insufficientAvailable",
            ),
            InventoryError::InsufficientStock => {
                (StatusCode::CONFLICT, "inventory.error.insufficientStock")
            }
            InventoryError::InsufficientStockSet => {
                (StatusCode::CONFLICT, "inventory.error.insufficientStockSet")
            }
        };
        self.error(status, key, error.message())
    }

    fn read_body(
        &self,
        body: Result<JsonBody<Value>, BodyRejection>,
        key: &'static str,
        fallback: &'static str,
    ) -> Result<Value, Error> {
        body.map(|body| body.value).map_err(|error| match error {
            BodyRejection::TooLarge => self.error(
                StatusCode::PAYLOAD_TOO_LARGE,
                "middleware.error.payloadTooLarge",
                "The request is too large.",
            ),
            _ => self.error(StatusCode::BAD_REQUEST, key, fallback),
        })
    }
}

fn variant_query(raw: Option<&str>) -> Option<String> {
    let filters = query_values(raw.unwrap_or_default());
    filters
        .get("variantId")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .map(str::to_owned)
}

async fn stock(
    State(app): State<InventoryRoutes>,
    Path(product): Path<String>,
    RawQuery(query): RawQuery,
) -> Result<Json<Stock>, Error> {
    let variant = variant_query(query.as_deref());
    let stock = app
        .store
        .stock(&product, variant.as_deref())
        .await
        .map_err(|_| {
            app.storage_error(
                "inventory.error.getStockFailed",
                "Failed to get stock information",
            )
        })?
        .ok_or_else(|| {
            app.error(
                StatusCode::NOT_FOUND,
                "inventory.error.stockNotFound",
                "Stock record not found",
            )
        })?;
    Ok(Json(stock))
}

async fn adjust(
    State(app): State<InventoryRoutes>,
    Path(product): Path<String>,
    Extension(ResourceUser(user)): Extension<ResourceUser>,
    claims: Claims,
    body: Result<JsonBody<Value>, BodyRejection>,
) -> Result<Json<Stock>, Error> {
    app.require_admin(user, claims).await?;
    let key = "inventory.error.invalidAdjustment";
    let fallback = "Invalid adjustment: quantity and valid type (add, remove, set) are required";
    let input = adjustment(app.read_body(body, key, fallback)?)
        .ok_or_else(|| app.error(StatusCode::BAD_REQUEST, key, fallback))?;
    app.store
        .adjust(&product, input)
        .await
        .map(Json)
        .map_err(|error| {
            app.operation_error(
                error,
                "inventory.error.updateFailed",
                "Failed to update stock",
            )
        })
}

async fn reserve(
    State(app): State<InventoryRoutes>,
    Path(product): Path<String>,
    Extension(ResourceUser(user)): Extension<ResourceUser>,
    RawQuery(query): RawQuery,
    body: Result<JsonBody<Value>, BodyRejection>,
) -> Result<(StatusCode, Json<Reservation>), Error> {
    let key = "inventory.error.invalidQuantity";
    let fallback = "Quantity must be at least 1";
    let body = app.read_body(body, key, fallback)?;
    let input = ReserveStock {
        quantity: stock_quantity(&body["quantity"]),
        order_id: body["orderId"].as_str().map(str::to_owned),
    };
    let variant = variant_query(query.as_deref());
    let reservation = app
        .store
        .reserve(&product, variant.as_deref(), user, input)
        .await
        .map_err(|error| {
            app.operation_error(
                error,
                "inventory.error.reserveFailed",
                "Failed to reserve stock",
            )
        })?;
    Ok((StatusCode::CREATED, Json(reservation)))
}

async fn release(
    State(app): State<InventoryRoutes>,
    id: Result<Path<Uuid>, PathRejection>,
    Extension(ResourceUser(user)): Extension<ResourceUser>,
    claims: Claims,
) -> Result<StatusCode, Error> {
    let id = reservation_id(&app, id)?;
    let admin = app.admin(user, claims).await;
    app.store
        .resolve(id, user, admin, ReservationAction::Release)
        .await
        .map_err(|error| {
            app.operation_error(
                error,
                "inventory.error.releaseFailed",
                "Failed to release reservation",
            )
        })?;
    Ok(StatusCode::NO_CONTENT)
}

async fn confirm(
    State(app): State<InventoryRoutes>,
    id: Result<Path<Uuid>, PathRejection>,
    Extension(ResourceUser(user)): Extension<ResourceUser>,
    claims: Claims,
) -> Result<StatusCode, Error> {
    let id = reservation_id(&app, id)?;
    let admin = app.admin(user, claims).await;
    app.store
        .resolve(id, user, admin, ReservationAction::Confirm)
        .await
        .map_err(|error| {
            app.operation_error(
                error,
                "inventory.error.confirmFailed",
                "Failed to confirm reservation",
            )
        })?;
    Ok(StatusCode::NO_CONTENT)
}

fn reservation_id(
    app: &InventoryRoutes,
    path: Result<Path<Uuid>, PathRejection>,
) -> Result<Uuid, Error> {
    path.map(|Path(id)| id).map_err(|_| {
        app.error(
            StatusCode::BAD_REQUEST,
            "inventory.error.invalidReservationId",
            "Reservation ID must be a UUID",
        )
    })
}

async fn alerts(
    State(app): State<InventoryRoutes>,
    RawQuery(query): RawQuery,
) -> Result<Json<Vec<Alert>>, Error> {
    let filters = query_values(query.as_deref().unwrap_or_default());
    let threshold = filters
        .get("threshold")
        .filter(|value| value.as_str() != Some(""))
        .map(coerce_number);
    app.store.alerts(threshold).await.map(Json).map_err(|_| {
        app.storage_error(
            "inventory.error.alertsFailed",
            "Failed to get low stock alerts",
        )
    })
}

async fn movements(
    State(app): State<InventoryRoutes>,
    Path(product): Path<String>,
    RawQuery(query): RawQuery,
) -> Result<Json<MovementPage>, Error> {
    let filters = query_values(query.as_deref().unwrap_or_default());
    let page = movement_parameter(filters.get("page"), NonZeroU32::MIN, NonZeroU32::MAX);
    let limit = movement_parameter(
        filters.get("limit"),
        NonZeroU32::new(20).unwrap(),
        NonZeroU32::new(100).unwrap(),
    );
    app.store
        .movements(&product, page, limit)
        .await
        .map(Json)
        .map_err(|_| {
            app.storage_error(
                "inventory.error.movementsFailed",
                "Failed to get stock movements",
            )
        })
}

fn movement_parameter(
    value: Option<&Value>,
    default: NonZeroU32,
    maximum: NonZeroU32,
) -> NonZeroU32 {
    let Some(number) = value
        .map(coerce_number)
        .filter(|n| !n.is_nan() && *n != 0.0)
    else {
        return default;
    };
    let bounded = number.clamp(1.0, f64::from(maximum.get())) as u32;
    NonZeroU32::new(bounded).unwrap_or(default)
}

async fn bulk(
    State(app): State<InventoryRoutes>,
    Extension(ResourceUser(user)): Extension<ResourceUser>,
    claims: Claims,
    body: Result<JsonBody<Value>, BodyRejection>,
) -> Result<Json<BulkUpdateResult>, Error> {
    app.require_admin(user, claims).await?;
    let key = "inventory.error.adjustmentsRequired";
    let fallback = "At least one adjustment is required";
    let body = app.read_body(body, key, fallback)?;
    let items = body["adjustments"]
        .as_array()
        .filter(|items| !items.is_empty())
        .ok_or_else(|| app.error(StatusCode::BAD_REQUEST, key, fallback))?;
    let mut results = Vec::with_capacity(items.len());
    let mut succeeded = 0;
    for item in items {
        let product = item["productId"].as_str().unwrap_or("unknown");
        let variant = item["variantId"].as_str().map(str::to_owned);
        let adjustment = adjustment(item.clone()).filter(|change| change.quantity >= 0);
        let result = match (
            item["productId"].as_str().filter(|id| !id.is_empty()),
            adjustment,
        ) {
            (Some(product), Some(change)) => {
                app.store
                    .adjust(product, change)
                    .await
                    .map_err(|error| match error {
                        InventoryError::InsufficientStock => "Would drop below reserved quantity",
                        InventoryError::InsufficientStockSet => "Value is below reserved quantity",
                        InventoryError::StockLimitExceeded => "Invalid adjustment parameters",
                        _ => "Internal error processing adjustment",
                    })
            }
            _ => Err("Invalid adjustment parameters"),
        };
        let (stock, error) = match result {
            Ok(stock) => {
                succeeded += 1;
                (Some(stock), None)
            }
            Err(message) => (None, Some(message.into())),
        };
        results.push(BulkItemResult {
            product_id: product.into(),
            variant_id: variant,
            success: error.is_none(),
            error,
            stock,
        });
    }
    let total = results.len();
    Ok(Json(BulkUpdateResult {
        total,
        succeeded,
        failed: total - succeeded,
        results,
    }))
}

fn adjustment(mut value: Value) -> Option<Adjustment> {
    let fields = value.as_object_mut()?;
    let quantity = stock_quantity(fields.get("quantity")?)?;
    fields.insert("quantity".into(), quantity.into());
    serde_json::from_value(value).ok()
}

fn stock_quantity(value: &Value) -> Option<i64> {
    let number = value.as_f64()?;
    let limit = f64::from(i32::MAX);
    if (-limit..=limit).contains(&number) && number.fract() == 0.0 {
        return Some(number as i64);
    }
    None
}
