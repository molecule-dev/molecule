//! Public pricing and authenticated subscription management routes.

mod tiers;

use std::sync::Arc;

use async_trait::async_trait;
use axum::extract::rejection::JsonRejection;
use axum::extract::{Request, State};
use axum::http::StatusCode;
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Extension, Json, Router};
use chrono::{DateTime, Utc};
use molecule_api::bond::Registry;
use molecule_api::data_store::{DataStore, Identifier};
use molecule_api::database::{Cell, DATABASE, Parameter};
use molecule_api::payments::{AppOrigin, PAYMENTS, PaymentProvider, SubscriptionChange};
use molecule_api_auth::{Auth, AuthenticationError, ResourceUser};
use serde::Serialize;
use serde_json::{Value, json};
use uuid::Uuid;

pub use tiers::{BillingStatus, Period, PricingPrice, PricingTier, TierDef, TierError, Tiers};

/// A custom source of current entitlements. Return `None` to use the user's stored plan.
#[async_trait]
pub trait StatusResolver<Limits>: Send + Sync {
    async fn status(&self, user: Uuid)
    -> Result<Option<BillingStatus<Limits>>, ResolveStatusError>;
}

#[derive(Debug)]
pub struct ResolveStatusError;

impl std::fmt::Display for ResolveStatusError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("could not resolve billing status")
    }
}

impl std::error::Error for ResolveStatusError {}

/// Billing configuration with explicit application origin and tier definitions.
pub struct Options<Limits> {
    pub tiers: Tiers<Limits>,
    pub origin: AppOrigin,
    pub provider: Option<Arc<dyn PaymentProvider>>,
    pub provider_name: Option<String>,
    pub public_pricing: Option<fn() -> Vec<PricingTier<Limits>>>,
    pub format_price: fn(u64, Period) -> String,
    pub resolve_status: Option<Arc<dyn StatusResolver<Limits>>>,
}

impl<Limits> Options<Limits> {
    pub fn new(tiers: Tiers<Limits>, origin: AppOrigin) -> Self {
        Self {
            tiers,
            origin,
            provider: None,
            provider_name: None,
            public_pricing: None,
            format_price: tiers::format_usd,
            resolve_status: None,
        }
    }
}

struct Billing<Limits> {
    options: Options<Limits>,
    bonds: Arc<Registry>,
}

impl<Limits> Billing<Limits> {
    fn provider(&self) -> Option<Arc<dyn PaymentProvider>> {
        if let Some(provider) = &self.options.provider {
            return Some(Arc::clone(provider));
        }
        if let Some(name) = &self.options.provider_name {
            return self.bonds.get_named(PAYMENTS, name);
        }
        let bonded = self.bonds.named(PAYMENTS);
        let checkout = bonded
            .iter()
            .filter(|(_, provider)| provider.billing().checkout.is_some());
        preferred(checkout).or_else(|| preferred(bonded.iter()))
    }
}

fn preferred<'a>(
    mut entries: impl Iterator<Item = (&'a String, &'a Arc<dyn PaymentProvider>)>,
) -> Option<Arc<dyn PaymentProvider>> {
    let (name, first) = entries.next()?;
    if name == "stripe" {
        return Some(Arc::clone(first));
    }
    let Some(second) = entries.next() else {
        return Some(Arc::clone(first));
    };
    std::iter::once(second)
        .chain(entries)
        .find(|(name, _)| name.as_str() == "stripe")
        .map(|(_, provider)| Arc::clone(provider))
}

/// Mount at `/billing` inside the application's API router.
pub fn router<Limits>(auth: Auth, bonds: Arc<Registry>, options: Options<Limits>) -> Router
where
    Limits: Clone + Default + Serialize + Send + Sync + 'static,
{
    Router::new()
        .route("/checkout", post(checkout::<Limits>))
        .route("/cancel", post(cancel::<Limits>))
        .route("/portal", post(portal::<Limits>))
        .route("/status", get(status::<Limits>))
        .route_layer(middleware::from_fn_with_state(auth, authenticate))
        .route("/tiers", get(pricing::<Limits>))
        .with_state(Arc::new(Billing { options, bonds }))
}

async fn authenticate(
    State(auth): State<Auth>,
    mut request: Request,
    next: Next,
) -> Result<Response, Failure> {
    let session = auth
        .verify_session(request.headers(), request.method())
        .await
        .map_err(|error| match error {
            AuthenticationError::Unauthorized => Failure::new(
                StatusCode::UNAUTHORIZED,
                "auth.unauthorized",
                "Authentication required.",
            ),
            AuthenticationError::Unavailable => Failure::status_unavailable(),
        })?;
    request
        .extensions_mut()
        .insert(ResourceUser(session.user_id));
    Ok(next.run(request).await)
}

type Payload = Result<Json<Value>, JsonRejection>;

async fn checkout<Limits: Send + Sync>(
    State(billing): State<Arc<Billing<Limits>>>,
    Extension(ResourceUser(user)): Extension<ResourceUser>,
    payload: Payload,
) -> Result<Json<Value>, Failure> {
    let body = payload.map_or(Value::Null, |Json(value)| value);
    let price = body["priceId"]
        .as_str()
        .filter(|price| !price.is_empty())
        .ok_or_else(|| {
            Failure::new(
                StatusCode::BAD_REQUEST,
                "billing.invalidPriceId",
                "Body must include a non-empty priceId.",
            )
        })?;
    if !billing.options.tiers.includes_price(price) {
        return Err(Failure::new(
            StatusCode::BAD_REQUEST,
            "billing.unknownPriceId",
            format!("Unknown priceId \"{price}\"."),
        ));
    }
    let provider = billing
        .provider()
        .ok_or_else(Failure::provider_unavailable)?;
    let checkout = provider
        .billing()
        .checkout
        .ok_or_else(Failure::provider_unavailable)?;
    match checkout.checkout(user, price).await {
        Ok(SubscriptionChange::Checkout { url }) if !url.is_empty() => {
            Ok(Json(json!({"checkoutUrl": url})))
        }
        Ok(SubscriptionChange::Updated {
            subscription: Some(subscription),
        }) => Ok(Json(json!({"updated": true, "subscription": subscription}))),
        Ok(SubscriptionChange::Updated { subscription: None }) => {
            Ok(Json(json!({"updated": true})))
        }
        _ => Err(Failure::new(
            StatusCode::BAD_GATEWAY,
            "billing.checkoutFailed",
            "Could not start checkout. Try again later.",
        )),
    }
}

async fn cancel<Limits: Send + Sync>(
    State(billing): State<Arc<Billing<Limits>>>,
    Extension(ResourceUser(user)): Extension<ResourceUser>,
) -> Result<Json<Value>, Failure> {
    let provider = billing
        .provider()
        .ok_or_else(Failure::provider_unavailable)?;
    let cancel = provider
        .billing()
        .cancellation
        .ok_or_else(Failure::provider_unavailable)?;
    match cancel.cancel(user).await {
        Ok(true) => Ok(Json(json!({"canceled": true}))),
        other => {
            let status = if other.is_ok() {
                StatusCode::BAD_REQUEST
            } else {
                StatusCode::BAD_GATEWAY
            };
            Err(Failure::new(
                status,
                "billing.cancelFailed",
                "No active subscription to cancel.",
            ))
        }
    }
}

async fn portal<Limits: Send + Sync>(
    State(billing): State<Arc<Billing<Limits>>>,
    Extension(ResourceUser(user)): Extension<ResourceUser>,
    payload: Payload,
) -> Result<Json<Value>, Failure> {
    let provider = billing
        .provider()
        .ok_or_else(Failure::provider_unavailable)?;
    let portal = provider.billing().portal.ok_or_else(|| {
        Failure::new(
            StatusCode::NOT_IMPLEMENTED,
            "billing.portalNotSupported",
            "The configured billing provider does not support customer-portal sessions.",
        )
    })?;
    let body = payload.map_or(Value::Null, |Json(value)| value);
    let fail = || {
        Failure::new(
            StatusCode::BAD_GATEWAY,
            "billing.portalFailed",
            "Could not create customer-portal session. Try again later.",
        )
    };
    let return_url = billing
        .options
        .origin
        .portal_url(
            body["returnPath"].as_str(),
            body["returnUrl"].as_str(),
            None,
        )
        .map_err(|_| fail())?;
    let session = portal
        .portal(user, &return_url)
        .await
        .map_err(|_| fail())?
        .filter(|session| !session.url.is_empty())
        .ok_or_else(fail)?;
    Ok(Json(json!({"url": session.url})))
}

#[derive(Serialize)]
struct PricingResponse<Limits> {
    data: Vec<PricingTier<Limits>>,
}

async fn pricing<Limits: Clone + Default + Serialize + Send + Sync>(
    State(billing): State<Arc<Billing<Limits>>>,
) -> Json<PricingResponse<Limits>> {
    let purchasable = billing
        .provider()
        .is_some_and(|provider| provider.billing().checkout.is_some());
    let options = &billing.options;
    let mut data = options.public_pricing.map_or_else(
        || {
            options
                .tiers
                .get_pricing_tiers()
                .iter()
                .map(|tier| tier.pricing(options.format_price))
                .collect()
        },
        |pricing| pricing(),
    );
    if !purchasable {
        for price in data.iter_mut().flat_map(|tier| &mut tier.prices) {
            price.stripe_price_id = None;
        }
    }
    Json(PricingResponse { data })
}

async fn status<Limits: Clone + Default + Serialize + Send + Sync>(
    State(billing): State<Arc<Billing<Limits>>>,
    Extension(ResourceUser(user)): Extension<ResourceUser>,
) -> Result<Json<BillingStatus<Limits>>, Failure> {
    if let Some(resolver) = &billing.options.resolve_status {
        if let Some(status) = resolver
            .status(user)
            .await
            .map_err(|_| Failure::status_unavailable())?
        {
            return Ok(Json(status));
        }
    }
    let tiers = &billing.options.tiers;
    let tier = read_plan(&billing.bonds, user)
        .await?
        .and_then(|id| tiers.get_tier_by_id(&id));
    Ok(Json(tier.unwrap_or_else(|| tiers.default_tier()).status()))
}

async fn read_plan(bonds: &Registry, user: Uuid) -> Result<Option<String>, Failure> {
    let Some(database) = bonds.get(DATABASE) else {
        return Ok(None);
    };
    let users = Identifier::new("users").expect("fixed SQL identifier");
    let user = user.to_string();
    // Older Rust databases may omit the optional billing columns.
    let row = DataStore::new(database)
        .find_by_id(&users, Parameter::Text(&user))
        .await
        .map_err(|_| Failure::status_unavailable())?;
    let Some(row) = row else {
        return Ok(None);
    };
    let active = match row.get("planExpiresAt") {
        Some(Cell::Text(expiry)) => {
            DateTime::parse_from_rfc3339(expiry).is_ok_and(|at| at >= Utc::now())
        }
        Some(Cell::Null) | None => true,
        Some(_) => false,
    };
    Ok(match row.get("planKey") {
        Some(Cell::Text(key)) if active && !key.is_empty() => Some(key.clone()),
        _ => None,
    })
}

struct Failure {
    status: StatusCode,
    code: &'static str,
    message: String,
}

impl Failure {
    fn new(status: StatusCode, code: &'static str, message: impl Into<String>) -> Self {
        Self {
            status,
            code,
            message: message.into(),
        }
    }

    fn status_unavailable() -> Self {
        Self::new(
            StatusCode::BAD_GATEWAY,
            "billing.statusFailed",
            "Could not load billing status. Try again later.",
        )
    }

    fn provider_unavailable() -> Self {
        Self::new(
            StatusCode::SERVICE_UNAVAILABLE,
            "billing.providerUnavailable",
            "Billing provider unavailable. Try again later.",
        )
    }
}

impl IntoResponse for Failure {
    fn into_response(self) -> Response {
        (
            self.status,
            Json(json!({"code": self.code, "message": self.message})),
        )
            .into_response()
    }
}
