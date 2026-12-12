//! Provider-neutral rate limiting and Axum middleware.

use std::fmt;
use std::net::SocketAddr;
use std::num::NonZeroU32;
use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering},
};

use async_trait::async_trait;
use axum::Json;
use axum::extract::{ConnectInfo, Request, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use chrono::{DateTime, Utc};
use serde_json::{Map, json};
use uuid::Uuid;

use crate::bond::{Category, MissingBond, Registry};
use crate::i18n::{TranslateOptions, translate};
use crate::logger::{Entry, Level, Logger};
use crate::middleware::response_completion::on_completion;
use crate::resource::Error;

/// Application category for a swappable rate limiter.
pub const RATE_LIMIT: Category<dyn Limiter> = Category::new("rate-limit");

/// Positive window duration and maximum number of admitted tokens.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Limit {
    pub window_ms: NonZeroU32,
    pub max: u32,
}

impl Default for Limit {
    fn default() -> Self {
        Self {
            window_ms: NonZeroU32::new(60_000).expect("fixed window is positive"),
            max: 100,
        }
    }
}

/// Per-consumption limit overrides. They have no effect on provider configuration.
#[derive(Clone, Copy, Debug, Default)]
pub struct Override {
    pub window_ms: Option<NonZeroU32>,
    pub max: Option<u32>,
}

impl Override {
    pub fn apply(self, limit: Limit) -> Limit {
        Limit {
            window_ms: self.window_ms.unwrap_or(limit.window_ms),
            max: self.max.unwrap_or(limit.max),
        }
    }
}

/// Configuration shared by a limiter's operations.
#[derive(Clone, Debug, Default)]
pub struct Options {
    pub limit: Limit,
    pub key_prefix: String,
}

impl Options {
    /// Resolve a caller key under the configured prefix.
    pub fn key(&self, key: &str) -> String {
        if self.key_prefix.is_empty() {
            key.to_owned()
        } else {
            format!("{}:{key}", self.key_prefix)
        }
    }
}

/// The admission decision and the current window's observable state.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Decision {
    pub allowed: bool,
    pub remaining: u32,
    pub total: u32,
    pub reset_at: DateTime<Utc>,
    pub retry_after: Option<u64>,
}

/// Safe classifications for invalid operation costs or unavailable limiters.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum RateLimitError {
    InvalidCost,
    Unavailable,
}

impl fmt::Display for RateLimitError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(match self {
            Self::InvalidCost => "invalid rate-limit operation cost",
            Self::Unavailable => "rate limiter unavailable",
        })
    }
}

impl std::error::Error for RateLimitError {}

/// A provider that can atomically admit or deny requests across its sharing scope.
#[async_trait]
pub trait Limiter: Send + Sync {
    async fn check(&self, key: &str) -> Result<Decision, RateLimitError>;

    async fn consume(
        &self,
        key: &str,
        cost: NonZeroU32,
        overrides: Override,
    ) -> Result<Decision, RateLimitError>;

    async fn reset(&self, key: &str) -> Result<(), RateLimitError>;

    async fn remaining(&self, key: &str) -> Result<u32, RateLimitError> {
        Ok(self.check(key).await?.remaining)
    }

    async fn refund(&self, key: &str, cost: u32) -> Result<(), RateLimitError>;

    fn configure(&self, options: Options);
}

#[derive(Debug)]
pub enum RateLimitAccessError {
    MissingProvider {
        source: MissingBond,
        message: String,
    },
    Operation(RateLimitError),
}

impl fmt::Display for RateLimitAccessError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::MissingProvider { message, .. } => formatter.write_str(message),
            Self::Operation(error) => error.fmt(formatter),
        }
    }
}

impl std::error::Error for RateLimitAccessError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::MissingProvider { source, .. } => Some(source),
            Self::Operation(error) => Some(error),
        }
    }
}

impl From<RateLimitError> for RateLimitAccessError {
    fn from(value: RateLimitError) -> Self {
        Self::Operation(value)
    }
}

/// Programmatic access to the application's current rate-limit bond.
pub struct BondedRateLimiter<'a>(&'a Registry);

impl<'a> BondedRateLimiter<'a> {
    pub fn new(registry: &'a Registry) -> Self {
        registry.expect_bond(RATE_LIMIT);
        Self(registry)
    }

    pub fn provider(&self) -> Result<Arc<dyn Limiter>, RateLimitAccessError> {
        self.0.require(RATE_LIMIT).map_err(|source| RateLimitAccessError::MissingProvider {
            source,
            message: translate(self.0, "rateLimit.error.noProvider", None, TranslateOptions {
                default_value: Some("Rate-limit provider not configured. Bond one first using bond('rate-limit', provider)."),
                ..TranslateOptions::default()
            }),
        })
    }

    pub fn has_provider(&self) -> bool {
        self.0.get(RATE_LIMIT).is_some()
    }

    pub async fn check(&self, key: &str) -> Result<Decision, RateLimitAccessError> {
        Ok(self.provider()?.check(key).await?)
    }

    pub async fn consume(
        &self,
        key: &str,
        cost: Option<NonZeroU32>,
        overrides: Override,
    ) -> Result<Decision, RateLimitAccessError> {
        Ok(self
            .provider()?
            .consume(key, cost.unwrap_or(NonZeroU32::MIN), overrides)
            .await?)
    }

    pub async fn reset(&self, key: &str) -> Result<(), RateLimitAccessError> {
        Ok(self.provider()?.reset(key).await?)
    }

    pub async fn remaining(&self, key: &str) -> Result<u32, RateLimitAccessError> {
        Ok(self.provider()?.remaining(key).await?)
    }

    pub async fn refund(&self, key: &str, cost: Option<u32>) -> Result<(), RateLimitAccessError> {
        Ok(self.provider()?.refund(key, cost.unwrap_or(1)).await?)
    }

    pub fn configure(&self, options: Options) -> Result<(), RateLimitAccessError> {
        self.provider()?.configure(options);
        Ok(())
    }
}

type Key = Arc<dyn Fn(&Request) -> String + Send + Sync>;

struct ResourceScope {
    name: &'static str,
    warned_missing: AtomicBool,
}

/// Axum admission policy with optional response-based token refunds.
#[derive(Clone)]
pub struct Throttle {
    registry: Arc<Registry>,
    key: Key,
    prefix: String,
    overrides: Override,
    skip_failed: bool,
    skip_successful: bool,
    resource_route: bool,
    resource_scope: Option<Arc<ResourceScope>>,
}

impl Throttle {
    /// Limit by the connection's client address. Forwarding headers are caller-untrusted.
    pub fn by_client_ip(registry: Arc<Registry>) -> Self {
        Self {
            registry,
            prefix: String::new(),
            key: Arc::new(client_ip),
            overrides: Override::default(),
            skip_failed: false,
            skip_successful: false,
            resource_route: false,
            resource_scope: None,
        }
    }

    /// Apply a resource-specific key using trusted request context such as an authenticated actor.
    pub fn for_resource(
        registry: Arc<Registry>,
        key: impl Fn(&Request) -> String + Send + Sync + 'static,
    ) -> Self {
        Self {
            key: Arc::new(key),
            resource_route: true,
            ..Self::by_client_ip(registry)
        }
    }

    /// Scope a resource bucket to its route and a trusted actor, falling back to the connection IP.
    pub fn for_resource_scope(
        registry: Arc<Registry>,
        scope: &'static str,
        actor: impl Fn(&Request) -> Option<Uuid> + Send + Sync + 'static,
    ) -> Self {
        let mut policy = Self::for_resource(registry, move |request| {
            actor(request).map_or_else(
                || format!("resource:{scope}:ip:{}", client_ip(request)),
                |actor| format!("resource:{scope}:actor:{actor}"),
            )
        });
        policy.resource_scope = Some(Arc::new(ResourceScope {
            name: scope,
            warned_missing: AtomicBool::new(false),
        }));
        policy
    }

    pub fn with_overrides(mut self, overrides: Override) -> Self {
        self.overrides = overrides;
        self
    }

    /// Give a route a separate bucket under the same provider configuration.
    pub fn with_prefix(mut self, prefix: impl Into<String>) -> Self {
        self.prefix = prefix.into();
        self
    }

    pub fn with_refunds(mut self, skip_failed: bool, skip_successful: bool) -> Self {
        self.skip_failed = skip_failed;
        self.skip_successful = skip_successful;
        self
    }
}

/// Check the application's current provider and add rate-limit headers to the response.
pub async fn throttle(State(policy): State<Throttle>, request: Request, next: Next) -> Response {
    let Some(provider) = policy.registry.get(RATE_LIMIT) else {
        if policy.resource_route {
            if let Some(scope) = &policy.resource_scope
                && !scope.warned_missing.swap(true, Ordering::Relaxed)
            {
                policy.registry.logger().emit(Entry {
                    level: Level::Warn,
                    message: "Rate-limit provider is unavailable for resource route",
                    fields: &Map::from_iter([("scope".into(), scope.name.into())]),
                });
            }
            return next.run(request).await;
        }
        return unavailable();
    };
    let key = (policy.key)(&request);
    let key = if policy.prefix.is_empty() {
        key
    } else {
        format!("{}:{key}", policy.prefix)
    };
    let decision = match provider
        .consume(&key, NonZeroU32::MIN, policy.overrides)
        .await
    {
        Ok(decision) => decision,
        Err(_) if policy.resource_route => {
            if let Some(scope) = &policy.resource_scope {
                policy.registry.logger().emit(Entry {
                    level: Level::Error,
                    message: "Rate limit could not be checked for resource route",
                    fields: &Map::from_iter([("scope".into(), scope.name.into())]),
                });
            }
            return next.run(request).await;
        }
        Err(_) => return unavailable(),
    };
    let mut response = if decision.allowed {
        let response = next.run(request).await;
        let failed = response.status().as_u16() >= 400;
        if failed && policy.skip_failed || !failed && policy.skip_successful {
            let log = policy.registry.logger();
            on_completion(response, move || {
                if Utc::now() < decision.reset_at {
                    tokio::spawn(async move {
                        if provider.refund(&key, 1).await.is_err() {
                            log.emit(Entry {
                                level: Level::Warn,
                                message: "Rate-limit refund failed. The request remains counted.",
                                fields: &Map::new(),
                            });
                        }
                    });
                }
            })
        } else {
            response
        }
    } else {
        let error_key = "rateLimit.error.tooManyRequests";
        let message = translate(
            &policy.registry,
            error_key,
            None,
            TranslateOptions {
                default_value: Some("Too many requests. Please try again later."),
                ..TranslateOptions::default()
            },
        );
        if policy.resource_route {
            Error::new(StatusCode::TOO_MANY_REQUESTS, error_key, message).into_response()
        } else {
            (
                StatusCode::TOO_MANY_REQUESTS,
                Json(json!({"error":message})),
            )
                .into_response()
        }
    };
    attach_headers(response.headers_mut(), decision);
    response
}

fn client_ip(request: &Request) -> String {
    request
        .extensions()
        .get::<ConnectInfo<SocketAddr>>()
        .map_or_else(
            || "unknown".to_owned(),
            |address| address.0.ip().to_string(),
        )
}

fn unavailable() -> Response {
    Error::new(
        StatusCode::SERVICE_UNAVAILABLE,
        "rateLimit.error.unavailable",
        "The rate limiter is unavailable.",
    )
    .into_response()
}

fn attach_headers(headers: &mut HeaderMap, decision: Decision) {
    headers.insert("ratelimit-limit", HeaderValue::from(decision.total));
    headers.insert("ratelimit-remaining", HeaderValue::from(decision.remaining));
    let seconds =
        decision.reset_at.timestamp() + i64::from(decision.reset_at.timestamp_subsec_nanos() != 0);
    headers.insert("ratelimit-reset", HeaderValue::from(seconds));
    if !decision.allowed {
        headers.insert(
            header::RETRY_AFTER,
            HeaderValue::from(decision.retry_after.unwrap_or(1)),
        );
    }
}
