//! Signed-in saved payment-method routes over a typed database and payment bond.

mod store;

use std::sync::Arc;

use axum::{
    Extension, Json, Router,
    extract::{Path, Request, State},
    http::{StatusCode, header},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{delete, get, post, put},
};
use molecule_api::{
    bond::Registry,
    i18n::{TranslateOptions, translate},
    logger::{Entry, LOGGER, Level},
    payments::{PAYMENTS, PaymentProvider, SetupIntent, SetupIntentParams},
    rate_limit::{Throttle, throttle},
    resource::Error,
};
use molecule_api_auth::{Auth, AuthenticationError, ResourceUser};
use serde::Serialize;
use uuid::Uuid;

pub use store::{Dialect, PaymentMethodStore, SavedMethod, VerifiedAttachment};

pub const PROVIDER_NAME: &str = "stripe";

#[derive(Clone)]
pub struct PaymentMethods {
    store: PaymentMethodStore,
    auth: Auth,
    registry: Arc<Registry>,
}

impl PaymentMethods {
    pub fn new(store: PaymentMethodStore, auth: Auth, registry: Arc<Registry>) -> Self {
        Self {
            store,
            auth,
            registry,
        }
    }

    pub fn router(&self) -> Router {
        let limit = Throttle::for_resource(self.registry.clone(), |request: &Request| {
            request.extensions().get::<ResourceUser>().map_or_else(
                || "payment-method:setup-intent".to_owned(),
                |user| format!("payment-method:setup-intent:{}", user.0),
            )
        });
        Router::new()
            .route(
                "/me/payment-methods/setup-intent",
                post(setup).route_layer(middleware::from_fn_with_state(limit, throttle)),
            )
            .route("/me/payment-methods", get(list))
            .route("/me/payment-methods/{id}/default", put(default))
            .route("/me/payment-methods/{id}", delete(remove))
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

    fn not_found(&self) -> Error {
        self.error(
            StatusCode::NOT_FOUND,
            "paymentMethod.error.notFound",
            "Payment method not found",
        )
    }

    fn provider(&self, name: &str) -> Result<Arc<dyn PaymentProvider>, Error> {
        self.registry.get_named(PAYMENTS, name).ok_or_else(|| {
            self.error(
                StatusCode::SERVICE_UNAVAILABLE,
                "config.notConfigured",
                "Payment provider is not configured",
            )
        })
    }
}

#[derive(Serialize)]
struct SetupResponse {
    #[serde(flatten)]
    intent: SetupIntent,
    provider: &'static str,
}

async fn authenticate(
    State(app): State<PaymentMethods>,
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
                "paymentMethod.error.unauthorized",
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

async fn setup(
    State(app): State<PaymentMethods>,
    Extension(user): Extension<ResourceUser>,
) -> Result<Response, Error> {
    let provider = app.provider(PROVIDER_NAME)?;
    let failure = || {
        app.error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "paymentMethod.error.setupIntentFailed",
            "Failed to create setup intent",
        )
    };
    let customer_id = app.store.customer(user.0).await.map_err(|_| failure())?;
    let intent = provider
        .setup_intent(SetupIntentParams {
            customer_id,
            metadata: [("userId".to_owned(), user.0.to_string())].into(),
            ..SetupIntentParams::default()
        })
        .await
        .map_err(|_| failure())?;
    Ok((
        StatusCode::CREATED,
        [(header::CACHE_CONTROL, "no-store")],
        Json(SetupResponse {
            intent,
            provider: PROVIDER_NAME,
        }),
    )
        .into_response())
}

async fn list(
    State(app): State<PaymentMethods>,
    Extension(user): Extension<ResourceUser>,
) -> Result<Json<Vec<SavedMethod>>, Error> {
    app.store.list(user.0).await.map(Json).map_err(|_| {
        app.error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "paymentMethod.error.listFailed",
            "Failed to list payment methods",
        )
    })
}

async fn default(
    State(app): State<PaymentMethods>,
    Extension(user): Extension<ResourceUser>,
    Path(id): Path<String>,
) -> Result<Json<SavedMethod>, Error> {
    let id: Uuid = id.parse().map_err(|_| app.not_found())?;
    let saved = app.store.set_default(user.0, id).await.map_err(|_| {
        app.error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "paymentMethod.error.setDefaultFailed",
            "Failed to set default payment method",
        )
    })?;
    saved.map(Json).ok_or_else(|| app.not_found())
}

async fn remove(
    State(app): State<PaymentMethods>,
    Extension(user): Extension<ResourceUser>,
    Path(id): Path<String>,
) -> Result<StatusCode, Error> {
    let id: Uuid = id.parse().map_err(|_| app.not_found())?;
    let failure = || {
        app.error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "paymentMethod.error.deleteFailed",
            "Failed to delete payment method",
        )
    };
    let target = app
        .store
        .get(user.0, id)
        .await
        .map_err(|_| failure())?
        .ok_or_else(|| app.not_found())?;
    let provider = app.provider(&target.provider)?;
    let removed = app
        .store
        .remove(user.0, id)
        .await
        .map_err(|_| failure())?
        .ok_or_else(|| app.not_found())?;
    if !matches!(
        provider
            .detach_payment_method(&removed.provider_payment_method_id)
            .await,
        Ok(true)
    ) {
        if let Some(logger) = app.registry.get(LOGGER) {
            logger.emit(Entry {
                level: Level::Warn,
                message: "Could not detach a locally removed payment method",
                fields: &Default::default(),
            });
        }
    }
    Ok(StatusCode::NO_CONTENT)
}
