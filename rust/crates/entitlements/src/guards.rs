use std::{fmt, sync::Arc};

use async_trait::async_trait;
use axum::{
    Json, Router,
    extract::{Request, State},
    http::{StatusCode, request::Parts},
    middleware::{Next, from_fn_with_state},
    response::{IntoResponse, Response},
};
use molecule_api::{
    bond::{AlreadyBonded, MissingBond, Registry},
    database::DatabaseError,
    entitlements::{Limit, LimitErrorPayload, Tier, Tiers, category, provider},
    i18n::{Interpolation, TranslateOptions, Values, translate},
};
use molecule_api_auth::ResourceUser;
use serde_json::json;

use crate::{CacheError, PlanCache};

pub struct Access<L> {
    pub tiers: Arc<Tiers<L>>,
    pub cache: Arc<PlanCache>,
    pub bonds: Arc<Registry>,
}

#[derive(Debug)]
pub enum AccessError {
    MissingProvider {
        message: String,
        source: MissingBond,
    },
    CacheAlreadyBonded(AlreadyBonded),
}

impl fmt::Display for AccessError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::MissingProvider { message, .. } => formatter.write_str(message),
            Self::CacheAlreadyBonded(error) => fmt::Display::fmt(error, formatter),
        }
    }
}

impl std::error::Error for AccessError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::MissingProvider { source, .. } => Some(source),
            Self::CacheAlreadyBonded(source) => Some(source),
        }
    }
}

impl<L: Send + Sync + 'static> Access<L> {
    /// Resolve the app's tier registry and attach its cache invalidator.
    pub fn from_registry(bonds: Arc<Registry>, cache: Arc<PlanCache>) -> Result<Self, AccessError> {
        bonds.expect_bond(category::<L>());
        let tiers = provider(&bonds).map_err(|source| AccessError::MissingProvider {
            message: translate(
                &bonds,
                "entitlements.error.noProvider",
                None,
                TranslateOptions {
                    default_value: Some("Entitlements provider not configured. Call setProvider(tierRegistry) at startup."),
                    ..TranslateOptions::default()
                },
            ),
            source,
        })?;
        Self::new(tiers, cache, bonds).map_err(AccessError::CacheAlreadyBonded)
    }
}

impl<L> Access<L> {
    /// Wire entitlement gates and billing updates to the same application cache.
    pub fn new(
        tiers: Arc<Tiers<L>>,
        cache: Arc<PlanCache>,
        bonds: Arc<Registry>,
    ) -> Result<Self, AlreadyBonded> {
        cache.register_invalidator(&bonds)?;
        Ok(Self {
            tiers,
            cache,
            bonds,
        })
    }

    pub async fn effective_tier(&self, user: Option<&str>) -> Result<&Tier<L>, CacheError> {
        let Some(user) = user.filter(|id| !id.is_empty()) else {
            return Ok(self.tiers.default_tier());
        };
        let key = self.cache.get_key(user).await?;
        Ok(self.tiers.find(key.as_deref()))
    }
}

pub struct LimitErrorOptions<'a, L> {
    pub limit_type: &'a str,
    pub category: &'a str,
    pub current_limit: u64,
    pub resolve_upgraded_limit: Option<&'a dyn Fn(&L) -> Limit>,
    pub retry_after: Option<u64>,
    pub message: Option<&'a str>,
}

pub fn build_limit_error<L>(
    tiers: &Tiers<L>,
    bonds: &Registry,
    options: LimitErrorOptions<'_, L>,
) -> LimitErrorPayload {
    let next = tiers.next(options.category);
    let upgraded_limit = next
        .and_then(|category| tiers.all().find(|tier| tier.category == category))
        .and_then(|tier| {
            options
                .resolve_upgraded_limit
                .map(|read| read(&tier.limits))
        })
        .and_then(|limit| match limit {
            Limit::Bounded(limit) => Some(limit),
            Limit::Unlimited => None,
        });
    let requires_signup = options.category == "anonymous";
    let (key, default) = if requires_signup {
        (
            "entitlements.error.limitExceededSignup",
            "Limit reached ({{currentLimit}}). Create a free account for more.",
        )
    } else {
        (
            "entitlements.error.limitExceeded",
            "Limit reached ({{currentLimit}}). Upgrade your plan for more.",
        )
    };
    let error = options.message.map_or_else(
        || {
            let values = Values::from([
                (
                    "limitType".to_owned(),
                    Interpolation::Text(options.limit_type.to_owned()),
                ),
                (
                    "currentLimit".to_owned(),
                    Interpolation::Text(options.current_limit.to_string()),
                ),
                (
                    "currentTier".to_owned(),
                    Interpolation::Text(options.category.to_owned()),
                ),
            ]);
            translate(
                bonds,
                key,
                Some(&values),
                TranslateOptions {
                    default_value: Some(default),
                    ..TranslateOptions::default()
                },
            )
        },
        str::to_owned,
    );
    LimitErrorPayload {
        error,
        limit_type: options.limit_type.to_owned(),
        current_limit: options.current_limit,
        upgraded_limit,
        current_tier: options.category.to_owned(),
        upgrade_tier: next.map(str::to_owned),
        requires_signup,
        retry_after: options.retry_after,
    }
}

#[async_trait]
pub trait Usage: Send + Sync {
    /// The request parts include the parsed body when mounted after the body parser.
    async fn current(&self, user: &str, request: &Parts) -> Result<u64, DatabaseError>;
}

type ReadLimit<L> = Arc<dyn Fn(&L) -> Limit + Send + Sync>;

pub struct LimitRule<L> {
    pub limit_type: String,
    pub read_limit: ReadLimit<L>,
    pub usage: Arc<dyn Usage>,
    rejection_status: StatusCode,
}

impl<L> LimitRule<L> {
    pub fn new(
        limit_type: impl Into<String>,
        read_limit: impl Fn(&L) -> Limit + Send + Sync + 'static,
        usage: Arc<dyn Usage>,
    ) -> Self {
        Self {
            limit_type: limit_type.into(),
            read_limit: Arc::new(read_limit),
            usage,
            rejection_status: StatusCode::FORBIDDEN,
        }
    }

    pub fn with_rejection_status(mut self, status: StatusCode) -> Self {
        self.rejection_status = status;
        self
    }
}

pub enum Gate<L> {
    Categories(Vec<String>),
    CategoryAtLeast(String),
    UsageLimit(LimitRule<L>),
}

struct GuardState<L> {
    access: Arc<Access<L>>,
    gate: Gate<L>,
}

impl<L: Send + Sync + 'static> Gate<L> {
    pub fn apply(self, router: Router, access: Arc<Access<L>>) -> Router {
        router.route_layer(from_fn_with_state(
            Arc::new(GuardState { access, gate: self }),
            authorize::<L>,
        ))
    }
}

async fn authorize<L: Send + Sync + 'static>(
    State(state): State<Arc<GuardState<L>>>,
    request: Request,
    next: Next,
) -> Response {
    let access = state.access.as_ref();
    let Some(user) = request
        .extensions()
        .get::<ResourceUser>()
        .map(|user| user.0.to_string())
    else {
        let error = translate(
            &access.bonds,
            "entitlements.error.unauthenticated",
            None,
            TranslateOptions {
                default_value: Some("Authentication required."),
                ..TranslateOptions::default()
            },
        );
        return (StatusCode::UNAUTHORIZED, Json(json!({ "error": error }))).into_response();
    };

    let Ok(tier) = access.effective_tier(Some(&user)).await else {
        return unavailable();
    };
    let (parts, body) = request.into_parts();
    match &state.gate {
        Gate::Categories(allowed) if !allowed.contains(&tier.category) => {
            return reject(access, tier, "category", 0, StatusCode::FORBIDDEN, None);
        }
        Gate::CategoryAtLeast(minimum) => {
            let actual = access.tiers.rank(&tier.category);
            let required = access.tiers.rank(minimum);
            if !actual
                .zip(required)
                .is_some_and(|(actual, required)| actual >= required)
            {
                return reject(
                    access,
                    tier,
                    "categoryAtLeast",
                    actual.unwrap_or_default() as u64,
                    StatusCode::FORBIDDEN,
                    None,
                );
            }
        }
        Gate::UsageLimit(rule) => {
            let limit = (rule.read_limit)(&tier.limits);
            let Ok(current) = rule.usage.current(&user, &parts).await else {
                return unavailable();
            };
            if let Limit::Bounded(limit) = limit
                && current >= limit
            {
                return reject(
                    access,
                    tier,
                    &rule.limit_type,
                    limit,
                    rule.rejection_status,
                    Some(rule.read_limit.as_ref()),
                );
            }
        }
        Gate::Categories(_) => {}
    }
    next.run(Request::from_parts(parts, body)).await
}

fn reject<L>(
    access: &Access<L>,
    tier: &Tier<L>,
    limit_type: &str,
    current_limit: u64,
    status: StatusCode,
    resolve_upgraded_limit: Option<&dyn Fn(&L) -> Limit>,
) -> Response {
    let payload = build_limit_error(
        &access.tiers,
        &access.bonds,
        LimitErrorOptions {
            limit_type,
            category: &tier.category,
            current_limit,
            resolve_upgraded_limit,
            retry_after: None,
            message: None,
        },
    );
    (status, Json(payload)).into_response()
}

fn unavailable() -> Response {
    molecule_api::resource::Error::failed("resource.error.unknownError", "Something went wrong.")
        .into_response()
}
