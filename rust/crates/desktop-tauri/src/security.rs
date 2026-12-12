//! Loopback origin enforcement and per-launch desktop session token validation.

use std::{
    collections::BTreeSet,
    net::{Ipv4Addr, Ipv6Addr},
    sync::Arc,
};

use axum::{
    Json,
    extract::{Request, State},
    http::{HeaderName, HeaderValue, Method, StatusCode, header},
    middleware::Next,
    response::{IntoResponse, Response},
};
use molecule_api::middleware::cors::{Cors, CorsOptions, Origins};
use serde_json::json;
use subtle::ConstantTimeEq;
use url::{Host, Url};

use crate::{DesktopError, paths::generate_random_hex_key};

/// HTTP header carrying the optional per-launch desktop bridge token.
pub const DESKTOP_TOKEN_HEADER: &str = "x-molecule-desktop-token";

/// Standard Tauri v2 WebView origins across Linux, macOS, and Windows.
pub const DEFAULT_TAURI_ORIGINS: [&str; 3] = [
    "tauri://localhost",
    "http://tauri.localhost",
    "https://tauri.localhost",
];

/// Generate a cryptographically random per-launch desktop session token (64 hex chars).
pub fn generate_desktop_token() -> Result<String, DesktopError> {
    generate_random_hex_key()
}

/// Constant-time comparison for desktop bridge session tokens.
#[must_use]
pub fn verify_desktop_token(expected: &str, candidate: &str) -> bool {
    !expected.is_empty() && bool::from(expected.as_bytes().ct_eq(candidate.as_bytes()))
}

/// Returns `true` when `origin` is a strict loopback HTTP/HTTPS origin
/// (`localhost`, `127.0.0.1`, or `[::1]` with an optional port and no path/userinfo).
#[must_use]
pub fn is_loopback_origin(origin: &str) -> bool {
    let trimmed = origin.trim();
    if trimmed != origin || trimmed.is_empty() {
        return false;
    }
    let Ok(parsed) = Url::parse(trimmed) else {
        return false;
    };
    if !matches!(parsed.scheme(), "http" | "https")
        || !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.query().is_some()
        || parsed.fragment().is_some()
        || !matches!(parsed.path(), "" | "/")
    {
        return false;
    }
    if parsed.origin().ascii_serialization() != trimmed {
        return false;
    }
    matches!(
        parsed.host(),
        Some(Host::Domain("localhost"))
            | Some(Host::Ipv4(Ipv4Addr::LOCALHOST))
            | Some(Host::Ipv6(Ipv6Addr::LOCALHOST))
    )
}

/// Returns `true` when `origin` is one of the standard Tauri v2 WebView origins.
#[must_use]
pub fn is_tauri_origin(origin: &str) -> bool {
    DEFAULT_TAURI_ORIGINS.contains(&origin)
}

/// Origin allowlist policy for the embedded loopback desktop server.
#[derive(Clone, Debug)]
pub struct OriginPolicy {
    allow_loopback: bool,
    allow_tauri_origins: bool,
    explicit_origins: BTreeSet<String>,
}

impl Default for OriginPolicy {
    fn default() -> Self {
        Self {
            allow_loopback: true,
            allow_tauri_origins: true,
            explicit_origins: BTreeSet::new(),
        }
    }
}

impl OriginPolicy {
    /// Create a desktop origin policy with optional explicit origins.
    #[must_use]
    pub fn new(
        allow_loopback: bool,
        allow_tauri_origins: bool,
        explicit_origins: impl IntoIterator<Item = String>,
    ) -> Self {
        let mut normalized = BTreeSet::new();
        for raw in explicit_origins {
            let trimmed = raw.trim();
            if trimmed.is_empty() || matches!(trimmed, "*" | "null") {
                continue;
            }
            let canonical = Url::parse(trimmed)
                .ok()
                .filter(|url| matches!(url.scheme(), "http" | "https"))
                .map_or_else(
                    || trimmed.to_owned(),
                    |url| url.origin().ascii_serialization(),
                );
            normalized.insert(canonical);
        }
        Self {
            allow_loopback,
            allow_tauri_origins,
            explicit_origins: normalized,
        }
    }

    /// Returns `true` if `origin` is permitted to call the local desktop API.
    #[must_use]
    pub fn is_allowed(&self, origin: &str) -> bool {
        if origin.is_empty() || matches!(origin, "*" | "null") {
            return false;
        }
        if self.explicit_origins.contains(origin) {
            return true;
        }
        if self.allow_tauri_origins && is_tauri_origin(origin) {
            return true;
        }
        self.allow_loopback && is_loopback_origin(origin)
    }

    /// Collect concrete trusted origins to register with Molecule's auth cookie CSRF check.
    #[must_use]
    pub fn trusted_auth_origins(&self, bound_port: u16) -> Vec<HeaderValue> {
        let mut origins = BTreeSet::new();
        if self.allow_tauri_origins {
            for origin in DEFAULT_TAURI_ORIGINS {
                origins.insert(origin.to_owned());
            }
        }
        if self.allow_loopback {
            origins.insert(format!("http://127.0.0.1:{bound_port}"));
            origins.insert(format!("http://localhost:{bound_port}"));
            for dev_port in [3000u16, 4173u16, 5173u16] {
                origins.insert(format!("http://127.0.0.1:{dev_port}"));
                origins.insert(format!("http://localhost:{dev_port}"));
            }
        }
        for origin in &self.explicit_origins {
            origins.insert(origin.clone());
        }
        origins
            .into_iter()
            .filter_map(|origin| HeaderValue::from_str(&origin).ok())
            .collect()
    }

    /// Build a Molecule [`Cors`] middleware policy matching this desktop origin policy.
    #[must_use]
    pub fn to_cors(&self) -> Cors {
        let policy = self.clone();
        Cors::with_options(CorsOptions {
            origins: Origins::Predicate(Arc::new(move |origin| {
                Ok(origin.is_some_and(|value| policy.is_allowed(value)))
            })),
            exposed_headers: vec![
                header::AUTHORIZATION,
                HeaderName::from_static("set-authorization"),
            ],
            credentials: true,
            ..CorsOptions::default()
        })
        .expect("predicate CORS policy with credentials is valid")
    }
}

/// Shared middleware state enforcing desktop origin checks.
#[derive(Clone, Debug)]
pub(crate) struct DesktopOriginState {
    pub(crate) origins: OriginPolicy,
}

/// Shared middleware state enforcing optional per-launch desktop session token validation.
#[derive(Clone, Debug)]
pub(crate) struct DesktopTokenState {
    pub(crate) desktop_token: Option<Arc<str>>,
}

/// Outer Axum middleware blocking disallowed `Origin` headers on `/api` and `/api/*` requests
/// (including `OPTIONS` preflights) before routing or CORS processing.
pub(crate) async fn enforce_desktop_origin(
    State(security): State<DesktopOriginState>,
    request: Request,
    next: Next,
) -> Response {
    let path = request.uri().path();
    let is_api_path = path == "/api" || path.starts_with("/api/");
    if is_api_path && let Some(raw_origin) = request.headers().get(header::ORIGIN) {
        let allowed = raw_origin
            .to_str()
            .ok()
            .is_some_and(|origin| security.origins.is_allowed(origin));
        if !allowed {
            return (
                StatusCode::FORBIDDEN,
                Json(json!({
                    "error": "Origin is not allowed by the desktop bridge.",
                    "errorKey": "desktop.error.forbiddenOrigin",
                })),
            )
                .into_response();
        }
    }
    next.run(request).await
}

/// Inner Axum middleware applied to `/api/*` routes (after CORS) that validates the optional
/// per-launch `X-Molecule-Desktop-Token` header on non-preflight requests.
pub(crate) async fn enforce_desktop_token(
    State(security): State<DesktopTokenState>,
    request: Request,
    next: Next,
) -> Response {
    if request.method() != Method::OPTIONS
        && let Some(expected_token) = &security.desktop_token
    {
        let presented = request
            .headers()
            .get(HeaderName::from_static(DESKTOP_TOKEN_HEADER))
            .and_then(|value| value.to_str().ok());
        let valid = presented.is_some_and(|value| verify_desktop_token(expected_token, value));
        if !valid {
            return (
                StatusCode::UNAUTHORIZED,
                Json(json!({
                    "error": "Unauthorized desktop session.",
                    "errorKey": "desktop.error.unauthorizedToken",
                })),
            )
                .into_response();
        }
    }

    next.run(request).await
}
