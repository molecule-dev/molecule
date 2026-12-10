//! Credentialed browser access limited to configured origins.

use std::{
    collections::BTreeSet, error::Error, fmt, future::Future, pin::Pin, sync::Arc, time::Duration,
};

use axum::Json;
use axum::extract::{Request, State};
use axum::http::{HeaderMap, HeaderName, HeaderValue, Method, StatusCode, header};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use regex_lite::Regex;
use serde_json::json;
use url::Url;

use crate::{
    bond::{Category, Registry},
    secrets::{Definition, Definitions},
};

pub const CORS: Category<Cors> = Category::new("middleware:cors");
pub const CORS_FACTORY: Category<dyn CorsFactory> = Category::new("middleware:cors:factory");

/// Add CORS configuration metadata to the application's declared secrets.
pub fn register_secrets(definitions: &Definitions) {
    definitions.register_many(
        [
            ("APP_ORIGIN", "Application origin URL"),
            ("SITE_ORIGIN", "Marketing site origin URL"),
            ("APP_URL_SCHEME", "Custom URL scheme for mobile apps"),
        ]
        .map(|(key, description)| {
            let mut definition = Definition::required(key, description);
            definition.required = false;
            definition
        }),
    );
}

type OriginPredicate = dyn Fn(Option<&str>) -> Result<bool, CorsError> + Send + Sync;
type OriginCheck = Pin<Box<dyn Future<Output = Result<bool, CorsError>> + Send>>;
type AsyncOriginPredicate = dyn Fn(Option<String>) -> OriginCheck + Send + Sync;

#[derive(Clone)]
pub enum OriginRule {
    Exact(String),
    Pattern(Regex),
}

#[derive(Clone)]
pub enum Origins {
    Disabled,
    /// Wildcard access for requests without credentials.
    Any,
    /// Reflect every requesting origin without credentials.
    Reflect,
    /// Advertise one explicit origin regardless of the request's origin header.
    Fixed(HeaderValue),
    AllowList(Vec<OriginRule>),
    Predicate(Arc<OriginPredicate>),
    /// Resolve trusted origins from an asynchronous application policy.
    AsyncPredicate(Arc<AsyncOriginPredicate>),
}

pub struct CorsOptions {
    pub origins: Origins,
    pub methods: Vec<Method>,
    /// Missing headers reflect the browser's requested header list.
    pub allowed_headers: Option<Vec<HeaderName>>,
    pub exposed_headers: Vec<HeaderName>,
    pub credentials: bool,
    pub max_age: Option<Duration>,
    pub preflight_continue: bool,
    pub options_success_status: StatusCode,
}

impl Default for CorsOptions {
    fn default() -> Self {
        Self {
            origins: Origins::Any,
            methods: vec![
                Method::GET,
                Method::HEAD,
                Method::PUT,
                Method::PATCH,
                Method::POST,
                Method::DELETE,
            ],
            allowed_headers: None,
            exposed_headers: Vec::new(),
            credentials: false,
            max_age: None,
            preflight_continue: false,
            options_success_status: StatusCode::NO_CONTENT,
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum CorsError {
    MissingFactory,
    UnrestrictedCredentials,
    InvalidFixedOrigin,
    InvalidOptionsStatus,
    OriginCheckFailed,
}

impl fmt::Display for CorsError {
    fn fmt(&self, out: &mut fmt::Formatter<'_>) -> fmt::Result {
        out.write_str(match self {
            Self::MissingFactory => "No CORS factory is bonded.",
            Self::UnrestrictedCredentials => {
                "An unrestricted CORS policy cannot allow credentials."
            }
            Self::InvalidFixedOrigin => "CORS requires a single explicit fixed origin.",
            Self::InvalidOptionsStatus => "CORS preflight status must be successful.",
            Self::OriginCheckFailed => "The trusted CORS origin check failed.",
        })
    }
}

impl Error for CorsError {}

pub trait CorsFactory: Send + Sync {
    fn create(&self, options: CorsOptions) -> Result<Cors, CorsError>;
}

/// Create a validated CORS policy through the application's bonded factory.
pub fn create_cors(registry: &Registry, options: CorsOptions) -> Result<Cors, CorsError> {
    registry
        .get(CORS_FACTORY)
        .ok_or(CorsError::MissingFactory)?
        .create(options)
}

pub struct AxumCors;

impl CorsFactory for AxumCors {
    fn create(&self, options: CorsOptions) -> Result<Cors, CorsError> {
        Cors::with_options(options)
    }
}

/// A CORS policy that emits access headers for the selected origins.
#[derive(Clone)]
pub struct Cors {
    origins: Origins,
    development: bool,
    allow_methods: HeaderValue,
    allowed_headers: Option<HeaderValue>,
    exposed_headers: Option<HeaderValue>,
    credentials: bool,
    max_age: Option<HeaderValue>,
    preflight_continue: bool,
    options_success_status: StatusCode,
}

enum OriginDecision {
    Skip,
    Apply(Option<HeaderValue>),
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
        let mut cors = Self::with_options(CorsOptions {
            origins: Origins::AllowList(allowed.into_iter().map(OriginRule::Exact).collect()),
            exposed_headers: vec![
                header::AUTHORIZATION,
                HeaderName::from_static("set-authorization"),
            ],
            credentials: true,
            ..CorsOptions::default()
        })
        .expect("the default CORS options form a strict allowlist");
        cors.exposed_headers = Some(HeaderValue::from_static("authorization, set-authorization"));
        cors.development = development;
        cors
    }

    /// Build a custom policy independently of the default native and development origins.
    pub fn with_options(options: CorsOptions) -> Result<Self, CorsError> {
        if options.credentials && matches!(&options.origins, Origins::Any | Origins::Reflect) {
            return Err(CorsError::UnrestrictedCredentials);
        }
        if let Origins::Fixed(value) = &options.origins {
            if options.credentials && matches!(value.as_bytes(), b"*" | b"null") {
                return Err(CorsError::UnrestrictedCredentials);
            }
            if !value.to_str().is_ok_and(|value| {
                !value.is_empty()
                    && value != "*"
                    && !value.contains(',')
                    && !value.bytes().any(|byte| byte.is_ascii_whitespace())
            }) {
                return Err(CorsError::InvalidFixedOrigin);
            }
        }
        if !options.options_success_status.is_success() {
            return Err(CorsError::InvalidOptionsStatus);
        }
        let headers = |values: &[HeaderName]| list(values.iter().map(HeaderName::as_str));
        Ok(Self {
            origins: options.origins,
            development: false,
            allow_methods: list(options.methods.iter().map(Method::as_str)),
            allowed_headers: options.allowed_headers.as_deref().map(headers),
            exposed_headers: (!options.exposed_headers.is_empty())
                .then(|| headers(&options.exposed_headers)),
            credentials: options.credentials,
            max_age: options.max_age.map(|age| HeaderValue::from(age.as_secs())),
            preflight_continue: options.preflight_continue,
            options_success_status: options.options_success_status,
        })
    }

    /// Read the standard TypeScript CORS environment settings once at startup.
    pub fn from_environment() -> Self {
        Self::from_configuration(|name| std::env::var(name).ok())
    }

    /// Read Molecule's portable CORS settings from the application's configuration source.
    pub fn from_configuration(setting: impl Fn(&str) -> Option<String>) -> Self {
        let mut origins = ["APP_ORIGIN", "SITE_ORIGIN", "CORS_ORIGIN", "APP_URL"]
            .into_iter()
            .filter_map(&setting)
            .flat_map(|value| value.split(',').map(str::to_owned).collect::<Vec<_>>())
            .collect::<Vec<_>>();
        if let Some(scheme) = setting("APP_URL_SCHEME") {
            origins.push(format!("{scheme}://-"));
        }
        let development = setting("NODE_ENV")
            .is_some_and(|value| matches!(value.as_str(), "test" | "development"));
        Self::new(origins, development)
    }

    async fn origin_decision(
        &self,
        origin: Option<&HeaderValue>,
    ) -> Result<OriginDecision, CorsError> {
        let text = origin.and_then(|header| header.to_str().ok());
        let reflected = || {
            origin
                .filter(|_| {
                    text.is_some() && (!self.credentials || !matches!(text, Some("null" | "*")))
                })
                .cloned()
        };
        let result = match &self.origins {
            Origins::Disabled => return Ok(OriginDecision::Skip),
            Origins::Any => return Ok(OriginDecision::Apply(Some(HeaderValue::from_static("*")))),
            Origins::Fixed(value) => return Ok(OriginDecision::Apply(Some(value.clone()))),
            Origins::Reflect => return Ok(OriginDecision::Apply(reflected())),
            Origins::AllowList(rules) => {
                let matched = text.is_some_and(|origin| {
                    rules.iter().any(|rule| match rule {
                        OriginRule::Exact(value) => origin == value,
                        OriginRule::Pattern(pattern) => pattern.is_match(origin),
                    }) || (self.development && loopback(origin))
                });
                return Ok(OriginDecision::Apply(matched.then(reflected).flatten()));
            }
            Origins::Predicate(predicate) => predicate(text)?,
            Origins::AsyncPredicate(predicate) => predicate(text.map(str::to_owned)).await?,
        };
        Ok(if result {
            OriginDecision::Apply(reflected())
        } else {
            OriginDecision::Skip
        })
    }

    fn preflight_headers(&self, request: &HeaderMap, response: &mut HeaderMap) {
        if !self.allow_methods.is_empty() {
            response.insert(
                header::ACCESS_CONTROL_ALLOW_METHODS,
                self.allow_methods.clone(),
            );
        }
        let allowed = self.allowed_headers.as_ref().or_else(|| {
            vary(response, "Access-Control-Request-Headers");
            request.get(header::ACCESS_CONTROL_REQUEST_HEADERS)
        });
        if let Some(allowed) = allowed.filter(|value| !value.is_empty()) {
            response.insert(header::ACCESS_CONTROL_ALLOW_HEADERS, allowed.clone());
        }
        if let Some(age) = &self.max_age {
            response.insert(header::ACCESS_CONTROL_MAX_AGE, age.clone());
        }
    }
}

impl Default for Cors {
    fn default() -> Self {
        Self::new(std::iter::empty::<&str>(), false)
    }
}

fn loopback(origin: &str) -> bool {
    Url::parse(origin).is_ok_and(|url| {
        matches!(url.scheme(), "http" | "https")
            && matches!(url.host_str(), Some("localhost" | "127.0.0.1"))
            && url.origin().ascii_serialization() == origin
    })
}

fn list<'a>(values: impl Iterator<Item = &'a str>) -> HeaderValue {
    HeaderValue::from_str(&values.collect::<Vec<_>>().join(","))
        .expect("validated header names and HTTP methods")
}

fn vary(headers: &mut HeaderMap, field: &'static str) {
    let covered = headers
        .get_all(header::VARY)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .flat_map(|value| value.split(','))
        .map(str::trim)
        .any(|existing| existing == "*" || existing.eq_ignore_ascii_case(field));
    if !covered {
        headers.append(header::VARY, HeaderValue::from_static(field));
    }
}

/// Apply a CORS policy to an Axum router with `from_fn_with_state`.
pub async fn apply(State(cors): State<Cors>, request: Request, next: Next) -> Response {
    let origin = match cors
        .origin_decision(request.headers().get(header::ORIGIN))
        .await
    {
        Ok(origin) => origin,
        Err(_) => {
            let mut response = (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(json!({"error":"Internal Server Error"})),
            )
                .into_response();
            response.headers_mut().insert(
                header::CONTENT_TYPE,
                HeaderValue::from_static("application/json; charset=utf-8"),
            );
            return response;
        }
    };
    let OriginDecision::Apply(origin) = origin else {
        let mut response = next.run(request).await;
        if matches!(
            cors.origins,
            Origins::Predicate(_) | Origins::AsyncPredicate(_)
        ) {
            // A denied result can share the same URL with an allowed result.
            vary(response.headers_mut(), "Origin");
        }
        return response;
    };
    let preflight = request.method() == Method::OPTIONS;
    let request_headers = preflight.then(|| request.headers().clone());
    let mut response = if preflight && !cors.preflight_continue {
        cors.options_success_status.into_response()
    } else {
        next.run(request).await
    };
    let headers = response.headers_mut();
    if !matches!(cors.origins, Origins::Any) {
        vary(headers, "Origin");
    }
    if let Some(request_headers) = request_headers {
        cors.preflight_headers(&request_headers, headers);
    }
    if let Some(exposed) = cors.exposed_headers {
        headers.insert(header::ACCESS_CONTROL_EXPOSE_HEADERS, exposed);
    }
    if let Some(origin) = origin {
        headers.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, origin);
    }
    if cors.credentials {
        headers.insert(
            header::ACCESS_CONTROL_ALLOW_CREDENTIALS,
            HeaderValue::from_static("true"),
        );
    }
    response
}
