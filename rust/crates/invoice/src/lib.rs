//! Account-scoped invoices and atomic payment accounting with portable SQL storage.

mod model;
mod store;

use std::{num::NonZeroU32, sync::Arc};

use axum::{
    Extension, Json, Router,
    extract::{Path, RawQuery, Request, State},
    http::StatusCode,
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use molecule_api::{
    bond::Registry,
    i18n::{TranslateOptions, translate},
    middleware::{
        body::JsonBody,
        validation::{coerce_number, query_values},
    },
};
use molecule_api_auth::{Auth, AuthenticationError, ResourceUser};
use serde::Deserialize;
use serde_json::{Value, json};
use uuid::Uuid;

pub use model::{
    INVOICE_STATUSES, InvalidInvoice, Invoice, InvoicePatch, InvoiceStatus, LineItem, MAX_AMOUNT,
    NewInvoice, Totals, compute_totals,
};
pub use store::{Dialect, InvoiceList, InvoiceStore, InvoiceStoreError};

use store::{Change, Failure, Listing};

#[derive(Clone)]
pub struct Invoices {
    store: InvoiceStore,
    auth: Auth,
    registry: Arc<Registry>,
}

impl Invoices {
    pub fn new(store: InvoiceStore, auth: Auth, registry: Arc<Registry>) -> Self {
        Self {
            store,
            auth,
            registry,
        }
    }

    pub fn router(&self) -> Router {
        Router::new()
            .route("/invoices", get(list).post(create))
            .route("/invoices/{id}", get(get_one).put(update).delete(remove))
            .route("/invoices/{id}/payment", post(pay))
            .route_layer(middleware::from_fn_with_state(self.clone(), authenticate))
            .with_state(self.clone())
    }

    fn error(&self, code: StatusCode, key: &'static str, fallback: &'static str) -> InvoiceError {
        let message = translate(
            &self.registry,
            key,
            None,
            TranslateOptions {
                default_value: Some(fallback),
                ..TranslateOptions::default()
            },
        );
        InvoiceError((code, Json(json!({"error":message}))).into_response())
    }

    fn missing(&self) -> InvoiceError {
        self.error(
            StatusCode::NOT_FOUND,
            "invoice.notFound",
            "Invoice not found",
        )
    }

    fn failed(&self, failure: Failure) -> InvoiceError {
        match failure {
            Failure::Database => self.error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "resource.error.unknownError",
                "Something went wrong.",
            ),
            Failure::InvalidDueDate => InvoiceError(
                (
                    StatusCode::BAD_REQUEST,
                    Json(json!({
                        "error":"Invoice due date is invalid",
                        "errorKey":"invoice.invalidDueDate"
                    })),
                )
                    .into_response(),
            ),
            Failure::InvalidAmount => InvoiceError(
                (
                    StatusCode::BAD_REQUEST,
                    Json(json!({
                        "error":"Invoice amount exceeds the supported range",
                        "errorKey":"invoice.invalidAmount"
                    })),
                )
                    .into_response(),
            ),
            Failure::Invalid(error) => InvoiceError(
                (
                    StatusCode::BAD_REQUEST,
                    Json(json!({"error":"Validation failed","errors":[error]})),
                )
                    .into_response(),
            ),
        }
    }

    fn invoice_id(&self, value: &str) -> Result<Uuid, InvoiceError> {
        value.parse().map_err(|_| self.missing())
    }
}

struct InvoiceError(Response);

impl IntoResponse for InvoiceError {
    fn into_response(self) -> Response {
        self.0
    }
}

async fn authenticate(
    State(app): State<Invoices>,
    mut request: Request,
    next: Next,
) -> Result<Response, InvoiceError> {
    let session = app
        .auth
        .verify_session(request.headers(), request.method())
        .await
        .map_err(|error| match error {
            AuthenticationError::Unauthorized => app.error(
                StatusCode::UNAUTHORIZED,
                "resource.error.unauthorized",
                "Unauthorized.",
            ),
            AuthenticationError::Unavailable => app.failed(Failure::Database),
        })?;
    request
        .extensions_mut()
        .insert(ResourceUser(session.user_id));
    Ok(next.run(request).await)
}

fn positive_page(value: Option<&Value>, fallback: u32) -> u32 {
    value
        .filter(|value| value.is_string())
        .map(coerce_number)
        .filter(|number| number.is_finite() && *number != 0.0)
        .map_or(fallback, |number| {
            number.trunc().clamp(1.0, f64::from(i32::MAX)) as u32
        })
}

async fn list(
    State(app): State<Invoices>,
    Extension(user): Extension<ResourceUser>,
    RawQuery(raw): RawQuery,
) -> Result<Json<Listing>, InvoiceError> {
    let query = query_values(raw.as_deref().unwrap_or_default());
    let page = positive_page(query.get("page"), 1);
    let limit = NonZeroU32::new(positive_page(query.get("limit"), 50))
        .expect("invoice page length is positive");
    app.store
        .list(
            user.0,
            query.get("client_id").and_then(Value::as_str),
            query.get("status").and_then(Value::as_str),
            page,
            limit,
        )
        .await
        .map(Json)
        .map_err(|error| app.failed(error))
}

async fn create(
    State(app): State<Invoices>,
    Extension(user): Extension<ResourceUser>,
    JsonBody { value, .. }: JsonBody<NewInvoice>,
) -> Result<(StatusCode, Json<Invoice>), InvoiceError> {
    let invoice = app
        .store
        .create(user.0, value)
        .await
        .map_err(|error| app.failed(error))?;
    Ok((StatusCode::CREATED, Json(invoice)))
}

async fn get_one(
    State(app): State<Invoices>,
    Extension(user): Extension<ResourceUser>,
    Path(id): Path<String>,
) -> Result<Json<Invoice>, InvoiceError> {
    app.store
        .get(user.0, app.invoice_id(&id)?)
        .await
        .map_err(|error| app.failed(error))?
        .map(Json)
        .ok_or_else(|| app.missing())
}

async fn update(
    State(app): State<Invoices>,
    Extension(user): Extension<ResourceUser>,
    Path(id): Path<String>,
    JsonBody { value, .. }: JsonBody<InvoicePatch>,
) -> Result<Json<Invoice>, InvoiceError> {
    change(&app, user.0, &id, Change::Update(value))
        .await
        .map(Json)
}

async fn remove(
    State(app): State<Invoices>,
    Extension(user): Extension<ResourceUser>,
    Path(id): Path<String>,
) -> Result<StatusCode, InvoiceError> {
    change(&app, user.0, &id, Change::Delete)
        .await
        .map(|_| StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
struct Payment {
    amount: f64,
}

async fn pay(
    State(app): State<Invoices>,
    Extension(user): Extension<ResourceUser>,
    Path(id): Path<String>,
    JsonBody { value, .. }: JsonBody<Payment>,
) -> Result<Json<Invoice>, InvoiceError> {
    if value.amount <= 0.0 {
        return Err(app.failed(
            InvalidInvoice::new("amount", "too_small", "Too small: expected number to be >0")
                .into(),
        ));
    }
    if value.amount > MAX_AMOUNT {
        return Err(app.failed(
            InvalidInvoice::new(
                "amount",
                "too_big",
                "Too big: expected number to be <=9999999999.99",
            )
            .into(),
        ));
    }
    change(&app, user.0, &id, Change::Payment(value.amount))
        .await
        .map(Json)
}

async fn change(
    app: &Invoices,
    user: Uuid,
    id: &str,
    operation: Change,
) -> Result<Invoice, InvoiceError> {
    app.store
        .change(user, app.invoice_id(id)?, operation)
        .await
        .map_err(|error| app.failed(error))?
        .ok_or_else(|| app.missing())
}
