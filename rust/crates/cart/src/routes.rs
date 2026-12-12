use std::sync::Arc;

use axum::{
    Extension, Json, Router,
    extract::{Path, Request, State},
    http::StatusCode,
    middleware::{self, Next},
    response::Response,
    routing::{get, post, put},
};
use molecule_api::{
    bond::Registry,
    i18n::{TranslateOptions, translate},
    middleware::body::JsonBody,
    rate_limit::{Throttle, throttle},
    resource::Error,
};
use molecule_api_auth::{Auth, AuthenticationError, ResourceUser};
use serde_json::Value;
use uuid::Uuid;

use crate::{AddItem, Cart, CartError, CartStore, DisplayPrice, Mutation, Quantity, Summary};

#[derive(Clone)]
pub struct Carts {
    store: CartStore,
    auth: Auth,
    registry: Arc<Registry>,
}

impl Carts {
    pub fn new(store: CartStore, auth: Auth, registry: Arc<Registry>) -> Self {
        Self {
            store,
            auth,
            registry,
        }
    }

    pub fn router(&self) -> Router {
        let limited = Router::new()
            .route("/cart/coupon", post(apply_coupon))
            .route_layer(middleware::from_fn_with_state(
                Throttle::for_resource(self.registry.clone(), |request| {
                    let actor = request
                        .extensions()
                        .get::<ResourceUser>()
                        .map(|actor| actor.0.to_string())
                        .unwrap_or_default();
                    format!("resource:cart:coupon:actor:{actor}")
                }),
                throttle,
            ));
        Router::new()
            .route("/cart", get(read).delete(clear))
            .route("/cart/items", post(add))
            .route("/cart/items/{id}", put(update).delete(remove))
            .route("/cart/coupon", axum::routing::delete(remove_coupon))
            .route("/cart/summary", get(summary))
            .merge(limited)
            .route_layer(middleware::from_fn_with_state(self.clone(), authenticate))
            .with_state(self.clone())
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

    fn failed(&self, key: &'static str, fallback: &'static str) -> Error {
        self.error(StatusCode::INTERNAL_SERVER_ERROR, key, fallback)
    }

    fn resource_error(&self, error: CartError, key: &'static str, fallback: &'static str) -> Error {
        match error {
            CartError::Missing => self.error(
                StatusCode::NOT_FOUND,
                "cart.error.notFound",
                "Cart not found",
            ),
            CartError::ItemMissing => self.item_missing(),
            CartError::CouponMissing => self.error(
                StatusCode::NOT_FOUND,
                "cart.error.couponNotFound",
                "Coupon not found or inactive",
            ),
            CartError::InvalidQuantity => self.invalid_quantity(),
            CartError::Database(_) => self.failed(key, fallback),
        }
    }

    fn item_missing(&self) -> Error {
        self.error(
            StatusCode::NOT_FOUND,
            "cart.error.itemNotFound",
            "Cart item not found",
        )
    }

    fn invalid_quantity(&self) -> Error {
        self.error(
            StatusCode::BAD_REQUEST,
            "cart.error.invalidQuantity",
            "Quantity must be an integer of at least 1",
        )
    }

    fn parse_quantity(&self, value: Option<&Value>) -> Result<Quantity, Error> {
        value
            .and_then(Value::as_f64)
            .filter(|value| value.fract() == 0.0 && *value > 0.0 && *value <= f64::from(i32::MAX))
            .and_then(|value| Quantity::new(value as u32))
            .ok_or_else(|| self.invalid_quantity())
    }

    async fn mutate(
        &self,
        user: Uuid,
        operation: Mutation,
        key: &'static str,
        fallback: &'static str,
    ) -> Result<Json<Cart>, Error> {
        self.store
            .mutate(&user.to_string(), operation)
            .await
            .map_err(|error| self.resource_error(error, key, fallback))?
            .map(Json)
            .ok_or_else(|| self.failed(key, fallback))
    }
}

async fn authenticate(
    State(app): State<Carts>,
    mut request: Request,
    next: Next,
) -> Result<Response, Error> {
    let session = app
        .auth
        .verify_session(request.headers(), request.method())
        .await
        .map_err(|error| match error {
            AuthenticationError::Unauthorized => app.error(
                StatusCode::UNAUTHORIZED,
                "cart.error.unauthorized",
                "Unauthorized",
            ),
            AuthenticationError::Unavailable => {
                app.failed("resource.error.unknownError", "Something went wrong.")
            }
        })?;
    request
        .extensions_mut()
        .insert(ResourceUser(session.user_id));
    Ok(next.run(request).await)
}

async fn read(
    State(app): State<Carts>,
    Extension(ResourceUser(user)): Extension<ResourceUser>,
) -> Result<Json<Cart>, Error> {
    app.store
        .get(&user.to_string())
        .await
        .map(Json)
        .map_err(|error| app.resource_error(error, "cart.error.getFailed", "Failed to get cart"))
}

async fn summary(
    State(app): State<Carts>,
    Extension(ResourceUser(user)): Extension<ResourceUser>,
) -> Result<Json<Summary>, Error> {
    app.store
        .summary(&user.to_string())
        .await
        .map(Json)
        .map_err(|error| {
            app.resource_error(
                error,
                "cart.error.summaryFailed",
                "Failed to get cart summary",
            )
        })
}

async fn add(
    State(app): State<Carts>,
    Extension(ResourceUser(user)): Extension<ResourceUser>,
    JsonBody { value, .. }: JsonBody<Value>,
) -> Result<(StatusCode, Json<Cart>), Error> {
    let invalid_text = ["variantId", "image"].into_iter().any(|key| {
        value
            .get(key)
            .is_some_and(|field| !field.is_null() && !field.is_string())
    });
    let invalid_metadata = value
        .get("metadata")
        .is_some_and(|field| !field.is_null() && !field.is_object());
    let product = text(&value, "productId").filter(|_| !invalid_text && !invalid_metadata);
    let name = text(&value, "name");
    let price = value.get("price").filter(|value| !value.is_null());
    let quantity = value.get("quantity").filter(|value| !value.is_null());
    let (Some(product), Some(name), Some(price), Some(quantity)) = (product, name, price, quantity)
    else {
        return Err(app.error(
            StatusCode::BAD_REQUEST,
            "cart.error.itemRequired",
            "productId, name, price, and quantity are required",
        ));
    };
    let price = price
        .as_f64()
        .and_then(DisplayPrice::from_amount)
        .ok_or_else(|| {
            app.error(
                StatusCode::BAD_REQUEST,
                "cart.error.invalidPrice",
                "Price must be a non-negative number",
            )
        })?;
    let quantity = app.parse_quantity(Some(quantity))?;
    let item = AddItem {
        product_id: product.to_owned(),
        variant_id: text(&value, "variantId").map(str::to_owned),
        name: name.to_owned(),
        price,
        quantity,
        image: text(&value, "image").map(str::to_owned),
        metadata: value.get("metadata").and_then(Value::as_object).cloned(),
    };
    let response = app
        .mutate(
            user,
            Mutation::Add(item),
            "cart.error.addItemFailed",
            "Failed to add item to cart",
        )
        .await?;
    Ok((StatusCode::CREATED, response))
}

async fn update(
    State(app): State<Carts>,
    Path(id): Path<String>,
    Extension(ResourceUser(user)): Extension<ResourceUser>,
    JsonBody { value, .. }: JsonBody<Value>,
) -> Result<Json<Cart>, Error> {
    let quantity = app.parse_quantity(value.get("quantity"))?;
    let item = id.parse().map_err(|_| app.item_missing())?;
    app.mutate(
        user,
        Mutation::Update { item, quantity },
        "cart.error.updateFailed",
        "Failed to update cart item",
    )
    .await
}

async fn remove(
    State(app): State<Carts>,
    Path(id): Path<String>,
    Extension(ResourceUser(user)): Extension<ResourceUser>,
) -> Result<Json<Cart>, Error> {
    let item = id.parse().map_err(|_| app.item_missing())?;
    app.mutate(
        user,
        Mutation::Remove { item },
        "cart.error.removeItemFailed",
        "Failed to remove item from cart",
    )
    .await
}

async fn clear(
    State(app): State<Carts>,
    Extension(ResourceUser(user)): Extension<ResourceUser>,
) -> Result<StatusCode, Error> {
    app.store
        .mutate(&user.to_string(), Mutation::Clear)
        .await
        .map_err(|error| {
            app.resource_error(error, "cart.error.clearFailed", "Failed to clear cart")
        })?;
    Ok(StatusCode::NO_CONTENT)
}

async fn apply_coupon(
    State(app): State<Carts>,
    Extension(ResourceUser(user)): Extension<ResourceUser>,
    JsonBody { value, .. }: JsonBody<Value>,
) -> Result<Json<Cart>, Error> {
    let code = text(&value, "code")
        .ok_or_else(|| {
            app.error(
                StatusCode::BAD_REQUEST,
                "cart.error.couponCodeRequired",
                "Coupon code is required",
            )
        })?
        .to_owned();
    app.mutate(
        user,
        Mutation::ApplyCoupon { code },
        "cart.error.applyCouponFailed",
        "Failed to apply coupon",
    )
    .await
}

async fn remove_coupon(
    State(app): State<Carts>,
    Extension(ResourceUser(user)): Extension<ResourceUser>,
) -> Result<Json<Cart>, Error> {
    app.mutate(
        user,
        Mutation::RemoveCoupon,
        "cart.error.removeCouponFailed",
        "Failed to remove coupon",
    )
    .await
}

fn text<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    value
        .get(key)
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
}
