//! Public pricing and authenticated subscription management routes.

mod tiers;

use std::sync::Arc;

use async_trait::async_trait;
use axum::extract::rejection::JsonRejection;
use axum::extract::{Request, State};
use axum::http::{StatusCode, request::Parts};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Extension, Json, Router};
use chrono::{DateTime, Utc};
use molecule_api::bond::Registry;
use molecule_api::data_store::{DataStore, Identifier};
use molecule_api::database::{Cell, DATABASE, Parameter};
use molecule_api::logger::{Entry, Level, Logger};
use molecule_api::payments::{
    AppOrigin, Capabilities, PAYMENTS, PLANS, PaymentError, PaymentProvider, Plan, PlanPeriod,
    SubscriptionChange,
};
use molecule_api::secrets::{Definition, Definitions};
use molecule_api_auth::{Auth, AuthenticationError, ResourceUser};
use serde::Serialize;
use serde_json::{Value, json};
use uuid::Uuid;

pub use tiers::{BillingStatus, Period, PricingPrice, PricingTier, TierDef, TierError, Tiers};

/// Read a billing identity from an application's trusted authentication context.
#[async_trait]
pub trait UserResolver: Send + Sync {
    async fn resolve(&self, request: &Parts) -> Result<Option<Uuid>, AuthenticationError>;
}

/// Register discovery metadata for Stripe's default billing provider.
pub fn register_secrets(definitions: &Definitions) {
    let mut stripe = Definition::required(
        "STRIPE_SECRET_KEY",
        "Stripe secret key — Stripe Dashboard → Developers → API keys; use the sk_test_ key in test mode, sk_live_ in production.",
    );
    stripe.help_url = Some("https://dashboard.stripe.com/apikeys".to_owned());
    stripe.example = Some("sk_test_...".to_owned());
    definitions.register(stripe);
}

/// A custom source of current entitlements. Return `None` to use the user's stored plan.
#[async_trait]
pub trait StatusResolver<Limits>: Send + Sync {
    async fn status(&self, user: Uuid)
    -> Result<Option<BillingStatus<Limits>>, ResolveStatusError>;

    async fn status_for_request(
        &self,
        user: Uuid,
        _request: &Parts,
    ) -> Result<Option<BillingStatus<Limits>>, ResolveStatusError> {
        self.status(user).await
    }
}

#[derive(Debug)]
pub struct ResolveStatusError;

impl std::fmt::Display for ResolveStatusError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("could not resolve billing status")
    }
}

impl std::error::Error for ResolveStatusError {}

pub type PricingCatalog<Limits> = dyn Fn() -> Vec<PricingTier<Limits>> + Send + Sync;
pub type PriceFormatter = dyn Fn(u64, Period) -> String + Send + Sync;

/// Billing configuration with explicit application origin and tier definitions.
pub struct Options<Limits> {
    pub tiers: Tiers<Limits>,
    pub origin: AppOrigin,
    pub provider: Option<Arc<dyn PaymentProvider>>,
    pub provider_name: Option<String>,
    pub public_pricing: Option<Arc<PricingCatalog<Limits>>>,
    pub format_price: Arc<PriceFormatter>,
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
            format_price: Arc::new(tiers::format_usd),
            resolve_status: None,
        }
    }
}

struct Billing<Limits> {
    options: Options<Limits>,
    bonds: Arc<Registry>,
    secrets: Definitions,
}

impl<Limits> Billing<Limits> {
    fn warn_unpriced_catalogue(&self) {
        if self.options.public_pricing.is_some() {
            return;
        }
        let paid: Vec<_> = self
            .options
            .tiers
            .get_pricing_tiers()
            .iter()
            .filter(|tier| !tier.is_free())
            .collect();
        if !paid.is_empty()
            && paid
                .iter()
                .all(|tier| tier.stripe_price_id.as_deref().is_none_or(str::is_empty))
        {
            let ids: Vec<_> = paid.iter().map(|tier| &tier.id).collect();
            let fields = serde_json::Map::from_iter([("tiers".to_owned(), json!(ids))]);
            self.bonds.logger().emit(Entry {
                level: Level::Warn,
                message: "billing-routes: no paid tier has a Stripe price ID",
                fields: &fields,
            });
        }
    }

    fn payment_failure(&self, error: PaymentError, fallback: impl FnOnce() -> Failure) -> Failure {
        match error {
            PaymentError::NotConfigured(config) => Failure::new(
                StatusCode::SERVICE_UNAVAILABLE,
                "config.notConfigured",
                config.describe(&self.secrets),
            ),
            _ => fallback(),
        }
    }

    fn provider(&self) -> Option<Arc<dyn PaymentProvider>> {
        self.named_provider().map(|(_, provider)| provider)
    }

    fn named_provider(&self) -> Option<(String, Arc<dyn PaymentProvider>)> {
        if let Some(provider) = &self.options.provider {
            let name = self.options.provider_name.as_deref().unwrap_or("stripe");
            return Some((name.to_owned(), Arc::clone(provider)));
        }
        if let Some(name) = &self.options.provider_name {
            return self
                .bonds
                .get_named(PAYMENTS, name)
                .map(|provider| (name.clone(), provider));
        }
        let bonded = self.bonds.named(PAYMENTS);
        let checkout = bonded
            .iter()
            .filter(|(_, provider)| provider.billing().checkout.is_some());
        preferred(checkout).or_else(|| preferred(bonded.iter()))
    }

    fn register_tiers(&self) {
        let Some(plans) = self.bonds.get(PLANS) else {
            return;
        };
        let provider = self
            .named_provider()
            .map_or_else(|| "stripe".to_owned(), |(name, _)| name);
        let plans_from_tiers = self
            .options
            .tiers
            .get_pricing_tiers()
            .iter()
            .filter_map(|tier| {
                let price = tier
                    .stripe_price_id
                    .as_deref()
                    .filter(|price| !price.is_empty())?;
                let yearly = tier.price_yearly.is_some_and(|price| price > 0)
                    && tier.price_monthly.unwrap_or_default() == 0;
                let minor = tier.price_monthly.or(tier.price_yearly).unwrap_or_default();
                let mut display_price = tiers::format_amount(minor);
                if minor % 100 != 0 && minor % 10 == 0 {
                    display_price.pop();
                }
                Some(Plan {
                    plan_key: tier.id.clone(),
                    alias: tier.id.clone().into(),
                    platform_key: provider.clone(),
                    platform_product_id: price.to_owned(),
                    platform_price_ids: vec![price.to_owned()],
                    period: if yearly {
                        PlanPeriod::Year
                    } else {
                        PlanPeriod::Month
                    },
                    price: display_price,
                    auto_renews: Some(minor > 0),
                    title: tier.name.clone(),
                    description: tier.features.join(", "),
                    capabilities: Capabilities { premium: minor > 0 },
                    ..Plan::default()
                })
            });
        plans.register(plans_from_tiers.collect());
    }
}

fn preferred<'a>(
    mut entries: impl Iterator<Item = (&'a String, &'a Arc<dyn PaymentProvider>)>,
) -> Option<(String, Arc<dyn PaymentProvider>)> {
    let (name, first) = entries.next()?;
    if name == "stripe" {
        return Some((name.clone(), Arc::clone(first)));
    }
    let Some(second) = entries.next() else {
        return Some((name.clone(), Arc::clone(first)));
    };
    std::iter::once(second)
        .chain(entries)
        .find(|(name, _)| name.as_str() == "stripe")
        .map(|(name, provider)| (name.clone(), Arc::clone(provider)))
}

/// Mount at `/billing` inside the application's API router.
pub fn router<Limits>(auth: Auth, bonds: Arc<Registry>, options: Options<Limits>) -> Router
where
    Limits: Clone + Default + Serialize + Send + Sync + 'static,
{
    build_router(BillingAuth::Session(auth), bonds, options)
}

/// Mount billing when the application supplies its own authenticated user resolver.
pub fn router_with_user_resolver<Limits>(
    resolver: Arc<dyn UserResolver>,
    bonds: Arc<Registry>,
    options: Options<Limits>,
) -> Router
where
    Limits: Clone + Default + Serialize + Send + Sync + 'static,
{
    build_router(BillingAuth::Custom(resolver), bonds, options)
}

#[derive(Clone)]
enum BillingAuth {
    Session(Auth),
    Custom(Arc<dyn UserResolver>),
}

fn build_router<Limits>(auth: BillingAuth, bonds: Arc<Registry>, options: Options<Limits>) -> Router
where
    Limits: Clone + Default + Serialize + Send + Sync + 'static,
{
    let secrets = Definitions::default();
    register_secrets(&secrets);
    let billing = Billing {
        options,
        bonds,
        secrets,
    };
    billing.register_tiers();
    billing.warn_unpriced_catalogue();
    Router::new()
        .route("/checkout", post(checkout::<Limits>))
        .route("/cancel", post(cancel::<Limits>))
        .route("/portal", post(portal::<Limits>))
        .route("/status", get(status::<Limits>))
        .route_layer(middleware::from_fn_with_state(auth, authenticate))
        .route("/tiers", get(pricing::<Limits>))
        .with_state(Arc::new(billing))
}

async fn authenticate(
    State(auth): State<BillingAuth>,
    request: Request,
    next: Next,
) -> Result<Response, Failure> {
    let (mut parts, body) = request.into_parts();
    let user = match auth {
        BillingAuth::Session(auth) => auth
            .verify_session(&parts.headers, &parts.method)
            .await
            .map(|session| Some(session.user_id)),
        BillingAuth::Custom(resolver) => resolver.resolve(&parts).await,
    };
    let id = match user {
        Ok(Some(id)) => id,
        Err(AuthenticationError::Unavailable) => return Err(Failure::status_unavailable()),
        Ok(None) | Err(AuthenticationError::Unauthorized) => {
            return Err(Failure::new(
                StatusCode::UNAUTHORIZED,
                "auth.unauthorized",
                "Authentication required.",
            ));
        }
    };
    parts.extensions.insert(ResourceUser(id));
    Ok(next.run(Request::from_parts(parts, body)).await)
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
    let fail = || {
        Failure::new(
            StatusCode::BAD_GATEWAY,
            "billing.checkoutFailed",
            "Could not start checkout. Try again later.",
        )
    };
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
        Ok(_) => Err(fail()),
        Err(error) => Err(billing.payment_failure(error, fail)),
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
        Ok(false) => Err(Failure::new(
            StatusCode::BAD_REQUEST,
            "billing.cancelFailed",
            "No active subscription to cancel.",
        )),
        Err(error) => Err(billing.payment_failure(error, || {
            Failure::new(
                StatusCode::BAD_GATEWAY,
                "billing.cancelFailed",
                "No active subscription to cancel.",
            )
        })),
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
        .map_err(|error| billing.payment_failure(error, fail))?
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
    let mut data = options.public_pricing.as_ref().map_or_else(
        || {
            options
                .tiers
                .get_pricing_tiers()
                .iter()
                .map(|tier| tier.pricing(options.format_price.as_ref()))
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
    request: Request,
) -> Result<Json<BillingStatus<Limits>>, Failure> {
    if let Some(resolver) = &billing.options.resolve_status {
        let (parts, _) = request.into_parts();
        if let Some(status) = resolver
            .status_for_request(user, &parts)
            .await
            .map_err(|_| Failure::status_unavailable())?
        {
            return Ok(Json(status));
        }
    }
    let tiers = &billing.options.tiers;
    let Some(id) = read_plan(&billing.bonds, user).await? else {
        return Ok(Json(tiers.default_tier().status()));
    };
    if let Some(tier) = tiers.get_tier_by_id(&id) {
        return Ok(Json(tier.status()));
    }
    if let Some(plan) = billing.bonds.get(PLANS).and_then(|plans| plans.find(&id)) {
        let is_free = !plan.capabilities.premium;
        return Ok(Json(BillingStatus {
            plan_key: id.clone(),
            category: if is_free {
                "free".to_owned()
            } else {
                id.clone()
            },
            name: if plan.title.is_empty() {
                id
            } else {
                plan.title
            },
            limits: Limits::default(),
            is_free,
        }));
    }
    Ok(Json(tiers.default_tier().status()))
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
