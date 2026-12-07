//! Credentialed browser access limited to configured origins.

use std::collections::BTreeSet;

use axum::extract::{Request, State};
use axum::http::{HeaderMap, HeaderValue, Method, StatusCode, header};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use url::Url;

/// A strict origin allowlist compatible with Molecule's browser token headers.
#[derive(Clone)]
pub struct Cors {
    origins: BTreeSet<String>,
    development: bool,
}

impl Cors {
    /// Add configured HTTP or native origins to the default native app origins.
    pub fn new(origins: impl IntoIterator<Item = impl AsRef<str>>, development: bool) -> Self {
        let mut allowed = BTreeSet::from([
            "capacitor://localhost".to_owned(),
            "capacitor-electron://-".to_owned(),
        ]);
        for value in origins {
            let value = value.as_ref().trim();
            if value.is_empty() || matches!(value, "*" | "null") {
                continue;
            }
            let canonical = Url::parse(value)
                .ok()
                .filter(|url| matches!(url.scheme(), "http" | "https"))
                .map_or_else(
                    || value.to_owned(),
                    |url| url.origin().ascii_serialization(),
                );
            allowed.insert(canonical);
        }
        Self {
            origins: allowed,
            development,
        }
    }

    /// Read the standard TypeScript CORS environment settings once at startup.
    pub fn from_environment() -> Self {
        let mut origins = ["APP_ORIGIN", "SITE_ORIGIN", "CORS_ORIGIN", "APP_URL"]
            .into_iter()
            .filter_map(|name| std::env::var(name).ok())
            .flat_map(|value| value.split(',').map(str::to_owned).collect::<Vec<_>>())
            .collect::<Vec<_>>();
        if let Ok(scheme) = std::env::var("APP_URL_SCHEME") {
            origins.push(format!("{scheme}://-"));
        }
        let development = std::env::var("NODE_ENV")
            .is_ok_and(|value| matches!(value.as_str(), "test" | "development"));
        Self::new(origins, development)
    }

    fn allows(&self, origin: &str) -> bool {
        if self.origins.contains(origin) {
            return true;
        }
        self.development
            && Url::parse(origin).is_ok_and(|url| {
                matches!(url.scheme(), "http" | "https")
                    && matches!(url.host_str(), Some("localhost" | "127.0.0.1"))
                    && url.origin().ascii_serialization() == origin
            })
    }
}

impl Default for Cors {
    fn default() -> Self {
        Self::new(std::iter::empty::<&str>(), false)
    }
}

pub(crate) async fn apply(State(cors): State<Cors>, request: Request, next: Next) -> Response {
    let origin = request
        .headers()
        .get(header::ORIGIN)
        .filter(|value| value.to_str().is_ok_and(|origin| cors.allows(origin)))
        .cloned();
    let Some(origin) = origin else {
        let mut response = next.run(request).await;
        response
            .headers_mut()
            .append(header::VARY, HeaderValue::from_static("Origin"));
        return response;
    };
    let mut response = if request.method() == Method::OPTIONS {
        let mut response = StatusCode::NO_CONTENT.into_response();
        preflight_headers(request.headers(), response.headers_mut());
        response
    } else {
        let mut response = next.run(request).await;
        response.headers_mut().insert(
            header::ACCESS_CONTROL_EXPOSE_HEADERS,
            HeaderValue::from_static("authorization, set-authorization"),
        );
        response
    };
    let headers = response.headers_mut();
    headers.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, origin);
    headers.insert(
        header::ACCESS_CONTROL_ALLOW_CREDENTIALS,
        HeaderValue::from_static("true"),
    );
    headers.append(header::VARY, HeaderValue::from_static("Origin"));
    response
}

fn preflight_headers(request: &HeaderMap, headers: &mut HeaderMap) {
    headers.insert(
        header::ACCESS_CONTROL_ALLOW_METHODS,
        HeaderValue::from_static("GET,HEAD,PUT,PATCH,POST,DELETE"),
    );
    headers.append(
        header::VARY,
        HeaderValue::from_static("Access-Control-Request-Headers"),
    );
    if let Some(allowed) = request.get(header::ACCESS_CONTROL_REQUEST_HEADERS) {
        headers.insert(header::ACCESS_CONTROL_ALLOW_HEADERS, allowed.clone());
    }
}
