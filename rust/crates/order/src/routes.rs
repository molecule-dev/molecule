use std::{num::NonZeroU32, sync::Arc};

use async_trait::async_trait;
use axum::{
    Extension, Json, Router,
    body::HttpBody,
    extract::{FromRequest, Path, Query, Request, State},
    http::{HeaderMap, StatusCode},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{get, post, put},
};
use molecule_api::{
    bond::Registry,
    data_store::Page,
    i18n::{Interpolation, TranslateOptions, Values, translate},
    middleware::body::JsonBody,
    resource::Error,
};
use molecule_api_auth::{Auth, AuthenticationError, ResourceUser};
use serde::Deserialize;
use serde_json::{Map, Value};
use uuid::Uuid;

use crate::{
    Order, OrderEvent, OrderStatus, OrderStore, Paginated, Refund,
    model::{Amounts, ChangeInput, Money, NewItem, RefundInput},
    store::CreateError,
};

/// Application-owned merchant decision for a particular order and request.
#[async_trait]
pub trait MerchantAuthorization: Send + Sync {
    async fn allows(&self, order: &Order, actor: Uuid, headers: &HeaderMap) -> bool;
}

#[derive(Clone)]
pub struct OrderRoutes {
    store: OrderStore,
    auth: Auth,
    registry: Arc<Registry>,
    merchant: Option<Arc<dyn MerchantAuthorization>>,
}

impl OrderRoutes {
    pub fn new(store: OrderStore, auth: Auth, registry: Arc<Registry>) -> Self {
        Self {
            store,
            auth,
            registry,
            merchant: None,
        }
    }

    pub fn with_merchant_authorization(
        mut self,
        authorizer: Arc<dyn MerchantAuthorization>,
    ) -> Self {
        self.merchant = Some(authorizer);
        self
    }

    pub fn router(&self) -> Router {
        Router::new()
            .route("/orders", get(list).post(create))
            .route("/orders/{id}", get(read))
            .route("/orders/{id}/status", put(update_status))
            .route("/orders/{id}/cancel", post(cancel))
            .route("/orders/{id}/refund", post(refund))
            .route("/orders/{id}/history", get(history))
            .route_layer(middleware::from_fn_with_state(self.clone(), authenticate))
            .with_state(self.clone())
    }

    fn error(&self, status: StatusCode, key: &'static str, fallback: &'static str) -> Error {
        self.localized_error(status, key, fallback, None)
    }

    fn localized_error(
        &self,
        status: StatusCode,
        key: &'static str,
        fallback: &'static str,
        values: Option<&Values>,
    ) -> Error {
        let message = translate(
            &self.registry,
            key,
            values,
            TranslateOptions {
                default_value: Some(fallback),
                ..TranslateOptions::default()
            },
        );
        Error::new(status, key, message)
    }

    fn missing(&self) -> Error {
        self.error(
            StatusCode::NOT_FOUND,
            "order.error.notFound",
            "Order not found",
        )
    }

    fn forbidden(&self) -> Error {
        self.error(
            StatusCode::FORBIDDEN,
            "order.error.forbidden",
            "You do not have access to this order",
        )
    }

    fn amount_error(&self) -> Error {
        self.error(
            StatusCode::BAD_REQUEST,
            "order.error.invalidAmounts",
            "discount, tax, and shipping must be non-negative",
        )
    }

    async fn lookup(&self, id: &str, action: Action) -> Result<Order, Error> {
        let id: Uuid = id.parse().map_err(|_| self.missing())?;
        self.store
            .read(id)
            .await
            .map_err(|_| action.failed(self))?
            .ok_or_else(|| self.missing())
    }

    async fn allow_transition(
        &self,
        order: &Order,
        actor: Uuid,
        target: OrderStatus,
        headers: &HeaderMap,
    ) -> Result<(), Error> {
        if order.status == OrderStatus::Pending && target == OrderStatus::Cancelled {
            return (order.user_id == actor)
                .then_some(())
                .ok_or_else(|| self.forbidden());
        }
        if let Some(merchant) = &self.merchant
            && merchant.allows(order, actor, headers).await
        {
            return Ok(());
        }
        Err(self.error(
            StatusCode::FORBIDDEN,
            "order.error.merchantForbidden",
            "Merchant authorization is required to manage this order",
        ))
    }

    async fn apply(
        &self,
        snapshot: Order,
        action: Action,
        target: OrderStatus,
        metadata: Option<Map<String, Value>>,
    ) -> Result<Order, Error> {
        if !snapshot.status.can_transition_to(target) {
            return Err(action.conflict(self, snapshot.status, target));
        }
        let from = snapshot.status;
        let id = snapshot.id;
        let changed = self
            .store
            .transition(snapshot, target, metadata)
            .await
            .map_err(|_| action.failed(self))?;
        if let Some(changed) = changed {
            return Ok(changed);
        }
        let current = self.store.read(id).await.map_err(|_| action.failed(self))?;
        Err(action.conflict(self, current.map_or(from, |order| order.status), target))
    }
}

#[derive(Clone, Copy)]
enum Action {
    Read,
    History,
    Create,
    List,
    Update,
    Cancel,
    Refund,
}

impl Action {
    fn failed(self, app: &OrderRoutes) -> Error {
        let (key, message) = match self {
            Self::Read => ("order.error.readFailed", "Failed to read order"),
            Self::History => ("order.error.historyFailed", "Failed to get order history"),
            Self::Create => ("order.error.createFailed", "Failed to create order"),
            Self::List => ("order.error.listFailed", "Failed to list orders"),
            Self::Update => (
                "order.error.updateStatusFailed",
                "Failed to update order status",
            ),
            Self::Cancel => ("order.error.cancelFailed", "Failed to cancel order"),
            Self::Refund => ("order.error.refundFailed", "Failed to refund order"),
        };
        app.error(StatusCode::INTERNAL_SERVER_ERROR, key, message)
    }

    fn conflict(self, app: &OrderRoutes, from: OrderStatus, to: OrderStatus) -> Error {
        let status = Interpolation::Text(from.as_str().to_owned());
        let output = Interpolation::Text(to.as_str().to_owned());
        let (key, message, values) = match self {
            Self::Cancel => (
                "order.error.cannotCancel",
                "Order cannot be cancelled from '{{status}}' status",
                Values::from([("status".to_owned(), status)]),
            ),
            Self::Refund => (
                "order.error.cannotRefund",
                "Order cannot be refunded from '{{status}}' status",
                Values::from([("status".to_owned(), status)]),
            ),
            _ => (
                "order.error.invalidTransition",
                "Cannot transition from '{{from}}' to '{{to}}'",
                Values::from([("from".to_owned(), status), ("to".to_owned(), output)]),
            ),
        };
        app.localized_error(StatusCode::CONFLICT, key, message, Some(&values))
    }
}

async fn create(
    State(app): State<OrderRoutes>,
    Extension(ResourceUser(user)): Extension<ResourceUser>,
    JsonBody { value, .. }: JsonBody<Value>,
) -> Result<(StatusCode, Json<Order>), Error> {
    let items = value
        .get("items")
        .and_then(Value::as_array)
        .filter(|items| !items.is_empty())
        .ok_or_else(|| {
            app.error(
                StatusCode::BAD_REQUEST,
                "order.error.itemsRequired",
                "At least one item is required",
            )
        })?;
    let items = items.iter().cloned()
        .map(|item| serde_json::from_value::<NewItem>(item).ok().filter(NewItem::valid))
        .collect::<Option<Vec<_>>>()
        .ok_or_else(|| app.error(StatusCode::BAD_REQUEST, "order.error.invalidItem",
            "Each item must have productId, name, a non-negative price, and an integer quantity >= 1"))?;
    let amount = |field| {
        value
            .get(field)
            .filter(|value| !value.is_null())
            .map_or(Some(Money::ZERO), |value| {
                value.as_f64().and_then(Money::read)
            })
            .ok_or_else(|| app.amount_error())
    };
    let amounts = Amounts {
        tax: amount("tax")?,
        shipping: amount("shipping")?,
        discount: amount("discount")?,
    };
    let input = serde_json::from_value(value).map_err(|_| {
        app.error(
            StatusCode::BAD_REQUEST,
            "middleware.error.badRequest",
            "Bad request.",
        )
    })?;
    let order = app
        .store
        .create(user, input, items, amounts)
        .await
        .map_err(|error| match error {
            CreateError::UnknownProduct => app.error(
                StatusCode::BAD_REQUEST,
                "order.error.unknownProduct",
                "One or more items reference a product that is not available in the catalog",
            ),
            CreateError::AmountOutOfRange => app.amount_error(),
            CreateError::Database => Action::Create.failed(&app),
        })?;
    Ok((StatusCode::CREATED, Json(order)))
}

#[derive(Default, Deserialize)]
struct ListQuery {
    status: Option<String>,
    page: Option<String>,
    limit: Option<String>,
}

async fn list(
    State(app): State<OrderRoutes>,
    Extension(ResourceUser(user)): Extension<ResourceUser>,
    Query(query): Query<ListQuery>,
) -> Result<Json<Paginated<Order>>, Error> {
    let number = query
        .page
        .as_deref()
        .and_then(|page| page.trim().parse::<i64>().ok())
        .unwrap_or(1)
        .clamp(1, i64::from(u32::MAX)) as u32;
    let mut page = Page::from_query(
        query.limit.as_deref(),
        None,
        NonZeroU32::new(20).expect("positive"),
        NonZeroU32::new(100).expect("positive"),
    );
    page.offset = (number - 1).saturating_mul(page.limit.get());
    app.store
        .list(user, query.status.as_deref(), page, number)
        .await
        .map(Json)
        .map_err(|_| Action::List.failed(&app))
}

async fn read(
    State(app): State<OrderRoutes>,
    Extension(ResourceUser(user)): Extension<ResourceUser>,
    Path(id): Path<String>,
) -> Result<Json<Order>, Error> {
    let order = app.lookup(&id, Action::Read).await?;
    if order.user_id != user {
        return Err(app.forbidden());
    }
    app.store
        .with_items(order)
        .await
        .map(Json)
        .map_err(|_| Action::Read.failed(&app))
}

async fn history(
    State(app): State<OrderRoutes>,
    Extension(ResourceUser(user)): Extension<ResourceUser>,
    Path(id): Path<String>,
) -> Result<Json<Vec<OrderEvent>>, Error> {
    let order = app.lookup(&id, Action::History).await?;
    if order.user_id != user {
        return Err(app.forbidden());
    }
    app.store
        .history(order.id)
        .await
        .map(Json)
        .map_err(|_| Action::History.failed(&app))
}

async fn update_status(
    State(app): State<OrderRoutes>,
    Extension(ResourceUser(user)): Extension<ResourceUser>,
    Path(id): Path<String>,
    headers: HeaderMap,
    JsonBody { value, .. }: JsonBody<Value>,
) -> Result<Json<Order>, Error> {
    let input: ChangeInput = serde_json::from_value(value).map_err(|_| {
        app.error(
            StatusCode::BAD_REQUEST,
            "order.error.invalidStatus",
            "Invalid order status",
        )
    })?;
    let order = app.lookup(&id, Action::Update).await?;
    app.allow_transition(&order, user, input.status, &headers)
        .await?;
    app.apply(order, Action::Update, input.status, input.metadata)
        .await
        .map(Json)
}

#[derive(Default, Deserialize)]
struct CancelInput {
    reason: Option<String>,
}

async fn cancel(
    State(app): State<OrderRoutes>,
    Extension(ResourceUser(user)): Extension<ResourceUser>,
    Path(id): Path<String>,
    request: Request,
) -> Result<Json<Order>, Response> {
    let headers = request.headers().clone();
    let input: CancelInput = optional_body(request).await?;
    let order = app
        .lookup(&id, Action::Cancel)
        .await
        .map_err(IntoResponse::into_response)?;
    let target = OrderStatus::Cancelled;
    app.allow_transition(&order, user, target, &headers)
        .await
        .map_err(IntoResponse::into_response)?;
    app.apply(order, Action::Cancel, target, reason(input.reason))
        .await
        .map(Json)
        .map_err(IntoResponse::into_response)
}

async fn refund(
    State(app): State<OrderRoutes>,
    Extension(ResourceUser(user)): Extension<ResourceUser>,
    Path(id): Path<String>,
    request: Request,
) -> Result<Json<Refund>, Response> {
    let headers = request.headers().clone();
    let input: RefundInput = optional_body(request).await?;
    let order = app
        .lookup(&id, Action::Refund)
        .await
        .map_err(IntoResponse::into_response)?;
    let target = OrderStatus::Refunded;
    app.allow_transition(&order, user, target, &headers)
        .await
        .map_err(IntoResponse::into_response)?;
    if !order.status.can_transition_to(target) {
        return Err(Action::Refund
            .conflict(&app, order.status, target)
            .into_response());
    }
    let amount = input.amount.unwrap_or(order.total);
    let payable = Money::read(amount)
        .filter(|rounded| rounded.value() > 0.0 && amount <= order.total)
        .ok_or_else(|| {
            app.error(
                StatusCode::BAD_REQUEST,
                "order.error.invalidRefundAmount",
                "Refund amount must be between 0 and the order total",
            )
            .into_response()
        })?;
    let amount = payable.value();
    let mut metadata = reason(input.reason).unwrap_or_default();
    metadata.insert("amount".to_owned(), Value::from(amount));
    // This records an authorized accounting event. A payment bond is a separate operation.
    let updated = app
        .apply(order, Action::Refund, target, Some(metadata))
        .await
        .map_err(IntoResponse::into_response)?;
    Ok(Json(Refund {
        order_id: updated.id,
        amount,
        status: updated.status,
        refunded_at: updated.updated_at,
    }))
}

fn reason(value: Option<String>) -> Option<Map<String, Value>> {
    value
        .filter(|value| !value.is_empty())
        .map(|value| Map::from_iter([("reason".to_owned(), Value::String(value))]))
}

async fn optional_body<T>(request: Request) -> Result<T, Response>
where
    T: serde::de::DeserializeOwned + Default,
{
    if request.body().is_end_stream() {
        return Ok(T::default());
    }
    JsonBody::<Option<T>>::from_request(request, &())
        .await
        .map(|body| body.value.unwrap_or_default())
        .map_err(IntoResponse::into_response)
}

async fn authenticate(
    State(app): State<OrderRoutes>,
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
                "order.error.unauthorized",
                "Unauthorized",
            ),
            AuthenticationError::Unavailable => app.error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "resource.error.unknownError",
                "Something went wrong.",
            ),
        })?;
    request
        .extensions_mut()
        .insert(ResourceUser(session.user_id));
    Ok(next.run(request).await)
}
